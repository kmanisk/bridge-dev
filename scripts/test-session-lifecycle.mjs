import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { createSessionManager, SessionCapacityError } from "../dist/lib/mcp-session-manager.js";
import { initUpstreamManager } from "../dist/lib/mcp-upstream-manager.js";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-session-lifecycle-test-"));
const upstreamFile = path.join(tmpDir, "upstreams.json");
await fs.writeFile(upstreamFile, JSON.stringify({ version: 1, servers: [] }));
initUpstreamManager(upstreamFile);

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`OK  ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL ${name}: ${err.message || err}`);
    failed++;
  }
}

function createTestServer(sessionManager) {
  const app = express();
  app.use(express.json());

  app.post("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"];
    const requestId = req.body?.id ?? null;

    try {
      if (req.body?.method === "initialize") {
        await sessionManager.createNew(req, res, req.body);
        return;
      }
      if (sessionId) {
        const session = sessionManager.get(sessionId);
        if (session) {
          await sessionManager.handleExisting(session, req, res, req.body);
          return;
        }
        const recovered = await sessionManager.tryRecoverStale(sessionId, req, res, req.body);
        if (recovered) return;
        sessionManager.sendSessionNotFound(res, requestId);
        return;
      }
      sessionManager.sendBadRequest(res, "Missing Mcp-Session-Id", requestId);
    } catch (err) {
      if (err instanceof SessionCapacityError || (err instanceof Error && err.message.includes("MCP_SESSION_LIMIT"))) {
        sessionManager.sendServiceUnavailable(
          res,
          "MCP_SESSION_LIMIT: active session capacity reached, please retry later",
          requestId
        );
        return;
      }
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: requestId });
    }
  });

  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((cb) => server.close(cb)),
      });
    });
  });
}

async function postMcp(url, body, sessionId) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {}
  return {
    status: res.status,
    sessionId: res.headers.get("mcp-session-id"),
    headers: res.headers,
    json,
  };
}

const initPayload = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test-lifecycle", version: "1.0.0" },
  },
};

await test("session manager initialization and initial state", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999,
  });
  assert.equal(sm.count(), 0);
  assert.equal(sm.prune(0), 0);
  assert.equal(sm.get("non-existent"), undefined);
  await sm.close();
});

await test("hard capacity limit rejects admission with HTTP 503 when pool saturated and non-idle", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999,
    maxSessions: 2,
    sessionEvictIdleMs: 100000, // not idle for eviction
  });
  const server = await createTestServer(sm);

  try {
    const r1 = await postMcp(server.url, initPayload);
    assert.equal(r1.status, 200);
    assert.ok(r1.sessionId);

    const r2 = await postMcp(server.url, initPayload);
    assert.equal(r2.status, 200);
    assert.ok(r2.sessionId);

    assert.equal(sm.count(), 2);

    // Third admission should be rejected with HTTP 503
    const r3 = await postMcp(server.url, initPayload);
    assert.equal(r3.status, 503);
    assert.match(JSON.stringify(r3.json), /MCP_SESSION_LIMIT/);
    assert.equal(sm.count(), 2);
  } finally {
    await server.close();
    await sm.close();
  }
});

await test("LRU eviction admits new session when eligible idle session exists", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999,
    maxSessions: 2,
    sessionEvictIdleMs: 50, // 50ms idle threshold
  });
  const server = await createTestServer(sm);

  try {
    const r1 = await postMcp(server.url, initPayload);
    assert.equal(r1.status, 200);
    const sid1 = r1.sessionId;

    await new Promise((r) => setTimeout(r, 20));
    const r2 = await postMcp(server.url, initPayload);
    assert.equal(r2.status, 200);
    assert.equal(sm.count(), 2);

    // Wait 60ms so sid1 is idle > 50ms
    await new Promise((r) => setTimeout(r, 60));

    // Third admission should succeed by evicting sid1
    const r3 = await postMcp(server.url, initPayload);
    assert.equal(r3.status, 200);
    assert.equal(sm.count(), 2);

    // sid1 should no longer exist
    assert.equal(sm.get(sid1), undefined);
  } finally {
    await server.close();
    await sm.close();
  }
});

await test("in-flight request protection prevents eviction and pruning", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999,
    maxSessions: 2,
    sessionEvictIdleMs: 0,
  });
  const server = await createTestServer(sm);

  try {
    const r1 = await postMcp(server.url, initPayload);
    assert.equal(r1.status, 200);
    const sid1 = r1.sessionId;

    const s1 = sm.get(sid1);
    assert.ok(s1);

    // Mark s1 as having an in-flight request
    s1.inFlightCount = 1;

    // Prune with maxIdleMs=0: s1 must NOT be pruned because inFlightCount > 0
    const pruned = sm.prune(0);
    assert.equal(pruned, 0);
    assert.equal(sm.count(), 1);

    // Reset inFlightCount and ensure session age is > 0
    s1.inFlightCount = 0;
    s1.lastAccessedAt = Date.now() - 1000;

    // Now prune should clean it up
    const pruned2 = sm.prune(0);
    assert.equal(pruned2, 1);
    assert.equal(sm.count(), 0);
  } finally {
    await server.close();
    await sm.close();
  }
});

await test("failed stale session recovery cleans up all pending transports and servers", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999, // port with no listener
  });
  const server = await createTestServer(sm);

  try {
    const toolCallBody = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "test_tool", arguments: {} },
    };

    const res = await postMcp(server.url, toolCallBody, "stale-uuid-9999");
    assert.equal(res.status, 404);
    assert.equal(sm.count(), 0);
  } finally {
    await server.close();
    await sm.close();
  }
});

await test("concurrent admissions stay strictly within hard capacity without races", async () => {
  const sm = createSessionManager({
    workspaceRoot: tmpDir,
    shellTimeout: 10000,
    workspaceRoots: [tmpDir],
    port: 3999,
    maxSessions: 3,
    sessionEvictIdleMs: 100000,
  });
  const server = await createTestServer(sm);

  try {
    // Launch 10 concurrent initialization requests
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => postMcp(server.url, initPayload))
    );

    const ok200 = responses.filter((r) => r.status === 200);
    const err503 = responses.filter((r) => r.status === 503);

    assert.equal(ok200.length, 3, "Exactly 3 sessions should be admitted");
    assert.equal(err503.length, 7, "Remaining 7 should be rejected with 503");
    assert.equal(sm.count(), 3, "Active session count must exactly equal MAX_SESSIONS");
  } finally {
    await server.close();
    await sm.close();
  }
});

await fs.rm(tmpDir, { recursive: true, force: true });

console.log(`\nLifecycle tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
