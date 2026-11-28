import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import express from "express";
import { createSessionManager, SessionCapacityError } from "../dist/lib/mcp-session-manager.js";
import { initUpstreamManager } from "../dist/lib/mcp-upstream-manager.js";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-session-churn-test-"));
const upstreamFile = path.join(tmpDir, "upstreams.json");
await fs.writeFile(upstreamFile, JSON.stringify({ version: 1, servers: [] }));
initUpstreamManager(upstreamFile);

function formatMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(2) + " MB";
}

const MAX_SESSIONS = 8;
const CHURN_CYCLES = 100;
const sm = createSessionManager({
  workspaceRoot: tmpDir,
  shellTimeout: 10000,
  workspaceRoots: [tmpDir],
  port: 3998,
  maxSessions: MAX_SESSIONS,
  sessionEvictIdleMs: 10, // evict quickly when churn arrives
  sessionCleanupIntervalMs: 500,
});

const app = express();
app.use(express.json());

app.post("/mcp", async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  const requestId = req.body?.id ?? null;

  try {
    if (req.body?.method === "initialize") {
      await sm.createNew(req, res, req.body);
      return;
    }
    if (sessionId) {
      const session = sm.get(sessionId);
      if (session) {
        await sm.handleExisting(session, req, res, req.body);
        return;
      }
      sm.sendSessionNotFound(res, requestId);
      return;
    }
    sm.sendBadRequest(res, "Missing Mcp-Session-Id", requestId);
  } catch (err) {
    if (err instanceof SessionCapacityError || (err instanceof Error && err.message.includes("MCP_SESSION_LIMIT"))) {
      sm.sendServiceUnavailable(res, "MCP_SESSION_LIMIT", requestId);
      return;
    }
    res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: requestId });
  }
});

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/mcp`;

async function postMcp(body, sessionId) {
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
  try { json = await res.json(); } catch {}
  return { status: res.status, sessionId: res.headers.get("mcp-session-id"), json };
}

console.log(`Starting session reconnect churn test:`);
console.log(`  Target cycles: ${CHURN_CYCLES}`);
console.log(`  Max active sessions: ${MAX_SESSIONS}`);

if (global.gc) global.gc();
const baselineMemory = process.memoryUsage();
console.log(`  Baseline: RSS=${formatMB(baselineMemory.rss)} HeapUsed=${formatMB(baselineMemory.heapUsed)}`);

const startTime = Date.now();
let completedCycles = 0;
let admittedSessions = 0;
let capacityRejections = 0;
let peakSessions = 0;

for (let i = 0; i < CHURN_CYCLES; i++) {
  // Step 1: Initialize session
  const initRes = await postMcp({
    jsonrpc: "2.0",
    id: i * 2 + 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: `churn-client-${i}`, version: "1.0.0" },
    },
  });

  if (initRes.status === 200 && initRes.sessionId) {
    admittedSessions++;
    const sid = initRes.sessionId;

    // Step 2: Call tools/list on the session
    const listRes = await postMcp(
      { jsonrpc: "2.0", id: i * 2 + 2, method: "tools/list", params: {} },
      sid
    );
    assert.equal(listRes.status, 200);

    // Sleep a tiny jitter between cycles to allow LRU aging
    await new Promise((r) => setTimeout(r, 15));
  } else if (initRes.status === 503) {
    capacityRejections++;
  } else {
    throw new Error(`Unexpected status ${initRes.status}`);
  }

  const currentCount = sm.count();
  if (currentCount > peakSessions) peakSessions = currentCount;
  assert.ok(currentCount <= MAX_SESSIONS, `Session count ${currentCount} exceeded MAX_SESSIONS ${MAX_SESSIONS}`);

  completedCycles++;

  if ((i + 1) % 25 === 0) {
    const mem = process.memoryUsage();
    console.log(
      `  Cycle ${i + 1}/${CHURN_CYCLES}: ActiveSessions=${currentCount} RSS=${formatMB(mem.rss)} HeapUsed=${formatMB(mem.heapUsed)}`
    );
  }
}

const durationMs = Date.now() - startTime;

// Run prune to clean up any remaining idle sessions
const pruned = sm.prune(0);
await new Promise((r) => setTimeout(r, 100));
if (global.gc) global.gc();
await new Promise((r) => setTimeout(r, 100));
if (global.gc) global.gc();

const finalMemory = process.memoryUsage();
const heapDiff = finalMemory.heapUsed - baselineMemory.heapUsed;
const rssDiff = finalMemory.rss - baselineMemory.rss;

console.log("\nChurn Test Summary:");
console.log(`  Duration: ${durationMs} ms (${(durationMs / 1000).toFixed(2)}s)`);
console.log(`  Completed cycles: ${completedCycles}`);
console.log(`  Admitted sessions: ${admittedSessions}`);
console.log(`  Capacity rejections: ${capacityRejections}`);
console.log(`  Peak concurrent sessions: ${peakSessions} (limit: ${MAX_SESSIONS})`);
console.log(`  Pruned on completion: ${pruned}`);
console.log(`  Final active sessions: ${sm.count()}`);
console.log(`  Baseline HeapUsed: ${formatMB(baselineMemory.heapUsed)}`);
console.log(`  Final HeapUsed:    ${formatMB(finalMemory.heapUsed)} (diff: ${formatMB(heapDiff)})`);
console.log(`  Baseline RSS:      ${formatMB(baselineMemory.rss)}`);
console.log(`  Final RSS:         ${formatMB(finalMemory.rss)} (diff: ${formatMB(rssDiff)})`);

assert.equal(sm.count(), 0, "All sessions should be pruned at end of test");
assert.ok(peakSessions <= MAX_SESSIONS, `Peak sessions exceeded bound`);
// Heap growth after cycles and cleanup should be strictly bounded (< 35 MB)
assert.ok(heapDiff < 35 * 1024 * 1024, `Heap growth too large: ${formatMB(heapDiff)}`);
// RSS growth after cycles should also be bounded (< 512 MB)
assert.ok(rssDiff < 512 * 1024 * 1024, `RSS growth too large: ${formatMB(rssDiff)}`);

await server.close();
await sm.close();
await fs.rm(tmpDir, { recursive: true, force: true });
console.log("OK  churn and sustained heap/RSS bounded verification passed\n");
