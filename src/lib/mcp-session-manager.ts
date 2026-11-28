import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  isInitializeRequest,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpServer } from "../server-factory.js";
import { getPolicyGate, newPolicySession, type PolicySession } from "./policy-gateway.js";
import { getUpstreamManager } from "./mcp-upstream-manager.js";
import { refreshProxiedTools, clearProxiedTools } from "./mcp-tool-proxy.js";



function parseBoundedInt(val: string | undefined, defaultVal: number, min: number, max: number): number {
  if (!val) return defaultVal;
  const parsed = parseInt(val, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return defaultVal;
  }
  return parsed;
}

const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes idle TTL
const SESSION_TTL_MS = parseBoundedInt(
  process.env.MCP_SESSION_TTL_MS,
  DEFAULT_SESSION_TTL_MS,
  100,
  86_400_000
);
const SESSION_CLEANUP_INTERVAL_MS = parseBoundedInt(
  process.env.MCP_SESSION_CLEANUP_MS,
  60_000,
  100,
  3_600_000
);
const SESSION_DELETE_GRACE_MS = parseBoundedInt(
  process.env.MCP_SESSION_DELETE_GRACE_MS,
  45_000,
  10,
  300_000
);
const MAX_SESSIONS = parseBoundedInt(
  process.env.MCP_MAX_SESSIONS,
  16,
  1,
  256
);
const SESSION_EVICT_IDLE_MS = parseBoundedInt(
  process.env.MCP_SESSION_EVICT_IDLE_MS,
  15_000,
  0,
  SESSION_TTL_MS
);

export class SessionCapacityError extends Error {
  constructor(message = "MCP_SESSION_LIMIT: active session capacity reached, please retry later") {
    super(message);
    this.name = "SessionCapacityError";
  }
}

const lastTransportErrors: Record<string, string> = {};
const sessionOpChains = new Map<string, Promise<void>>();

/**
 * Gan Mcp-Session-Id vao request truoc khi day cho transport.
 *
 * SDK >=1.29 boc Node transport quanh WebStandardStreamableHTTPServerTransport
 * va dung @hono/node-server de doi IncomingMessage -> fetch Request. Hono dung
 * `incoming.rawHeaders`, KHONG dung `incoming.headers` — nen chi va req.headers
 * la vo tac dung. Phai va ca hai.
 */
function withSessionIdHeader(
  req: Request,
  sessionId: string,
  protocolVersion: string
): Request {
  const headers = {
    ...req.headers,
    "mcp-session-id": sessionId,
    "mcp-protocol-version": protocolVersion,
  };
  const drop = new Set(["mcp-session-id", "mcp-protocol-version"]);
  const raw: string[] = [];
  const existing = req.rawHeaders || [];
  for (let i = 0; i < existing.length; i += 2) {
    if (drop.has(existing[i]?.toLowerCase())) continue;
    raw.push(existing[i], existing[i + 1]);
  }
  raw.push("mcp-session-id", sessionId, "mcp-protocol-version", protocolVersion);
  return Object.assign(req, { headers, rawHeaders: raw });
}

/**
 * ChatGPT (openai-mcp) gui MCP-Protocol-Version moi hon SDK ho tro (vd 2026-07-28)
 * trong request discovery. SDK se tra 400 cho moi request mang version la, lam
 * connector retry vo han. Kep ve version SDK that su ho tro.
 */
function negotiateProtocolVersion(requested: string | undefined): string {
  if (requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return LATEST_PROTOCOL_VERSION;
}

export interface McpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  policy: PolicySession;
  lastAccessedAt: number;
  createdAt: number;
  toolsReady?: Promise<void>;
  inFlightCount: number;
  closed?: boolean;
}

export interface SessionManagerConfig {
  workspaceRoot: string;
  shellTimeout: number;
  workspaceRoots: string[];
  port: number;
  projectMemoryInstructions?: string;
  maxSessions?: number;
  sessionTtlMs?: number;
  sessionCleanupIntervalMs?: number;
  sessionDeleteGraceMs?: number;
  sessionEvictIdleMs?: number;
}

export interface SessionManager {
  get(sessionId: string): McpSession | undefined;
  touch(sessionId: string): void;
  count(): number;
  prune(maxIdleMs?: number): number;
  createNew(req: Request, res: Response, body: unknown): Promise<void>;
  handleExisting(session: McpSession, req: Request, res: Response, body?: unknown): Promise<void>;
  tryRecoverStale(
    staleSessionId: string,
    req: Request,
    res: Response,
    body: unknown
  ): Promise<boolean>;
  sendSessionNotFound(res: Response, requestId?: string | number | null): void;
  sendBadRequest(res: Response, message: string, requestId?: string | number | null): void;
  sendServiceUnavailable(res: Response, message: string, requestId?: string | number | null): void;
  startCleanup(): void;
  stopCleanup(): void;
  close(): Promise<void>;
}

function extractRequestId(body: unknown): string | number | null {
  if (typeof body !== "object" || body === null) return null;
  if (!("id" in body)) return null;
  const id = (body as { id?: unknown }).id;
  if (typeof id === "string" || typeof id === "number") return id;
  return null;
}

async function loopbackMcpPost(
  port: number,
  path: string,
  body: unknown,
  sessionId?: string,
  protocolVersion?: string
): Promise<{ ok: boolean; status: number; sessionId?: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(process.env.MCP_TOKEN?{Authorization:"Bearer "+process.env.MCP_TOKEN}:{}),
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;

  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });

    return {
      ok: response.ok,
      status: response.status,
      sessionId: response.headers.get("mcp-session-id") ?? undefined,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      sessionId: undefined,
    };
  }
}

export function consumeSessionTransportError(sessionId?: string): string | undefined {
  if (!sessionId || !lastTransportErrors[sessionId]) return undefined;
  const message = lastTransportErrors[sessionId];
  delete lastTransportErrors[sessionId];
  return message;
}

async function enqueueSessionOp(sessionId: string, op: () => Promise<void>): Promise<void> {
  const prev = sessionOpChains.get(sessionId) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(op);
  sessionOpChains.set(sessionId, run);
  try {
    await run;
  } finally {
    if (sessionOpChains.get(sessionId) === run) {
      sessionOpChains.delete(sessionId);
    }
  }
}

export function createSessionManager(config: SessionManagerConfig): SessionManager {
  const maxSessions = config.maxSessions ?? parseBoundedInt(
    process.env.MCP_MAX_SESSIONS,
    16,
    1,
    256
  );
  const sessionTtlMs = config.sessionTtlMs ?? parseBoundedInt(
    process.env.MCP_SESSION_TTL_MS,
    DEFAULT_SESSION_TTL_MS,
    100,
    86_400_000
  );
  const sessionCleanupIntervalMs = config.sessionCleanupIntervalMs ?? parseBoundedInt(
    process.env.MCP_SESSION_CLEANUP_MS,
    60_000,
    100,
    3_600_000
  );
  const sessionDeleteGraceMs = config.sessionDeleteGraceMs ?? parseBoundedInt(
    process.env.MCP_SESSION_DELETE_GRACE_MS,
    45_000,
    10,
    300_000
  );
  const sessionEvictIdleMs = config.sessionEvictIdleMs ?? parseBoundedInt(
    process.env.MCP_SESSION_EVICT_IDLE_MS,
    15_000,
    0,
    sessionTtlMs
  );

  const sessions: Record<string, McpSession> = {};
  const pendingRecoveries: Record<string, McpSession> = {};
  const activeRecoveries = new Map<string, Promise<boolean>>();
  const deleteGraceTimers: Record<string, ReturnType<typeof setTimeout>> = {};
  let initializingCount = 0;
  let isClosing = false;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  function touch(sessionId: string): void {
    const session = sessions[sessionId];
    if (session && !session.policy.revoked && !session.closed) {
      session.lastAccessedAt = Date.now();
      session.policy.expiresAt = session.lastAccessedAt + sessionTtlMs;
    }
  }

  function cancelDeleteGrace(sessionId: string): void {
    const timer = deleteGraceTimers[sessionId];
    if (!timer) return;
    clearTimeout(timer);
    delete deleteGraceTimers[sessionId];
  }

  function scheduleDeleteGrace(sessionId: string): void {
    cancelDeleteGrace(sessionId);
    console.log(
      `[MCP] Session DELETE — giữ ${sessionDeleteGraceMs / 1000}s để tool call đang chạy: ${sessionId}`
    );
    deleteGraceTimers[sessionId] = setTimeout(() => {
      delete deleteGraceTimers[sessionId];
      const session = sessions[sessionId];
      if (session && session.inFlightCount > 0) {
        scheduleDeleteGrace(sessionId);
        return;
      }
      removeSession(sessionId, "client DELETE (grace expired)");
    }, sessionDeleteGraceMs);
    deleteGraceTimers[sessionId].unref?.();
  }

  function disposeSession(session: McpSession | undefined, reason: string): void {
    if (!session || session.closed) return;
    session.closed = true;
    if (!session.policy.revoked) {
      void getPolicyGate().invalidateContext(session.policy, reason, true).catch(() => undefined);
    }
    try {
      clearProxiedTools(session.server);
    } catch {}
    getUpstreamManager().unregisterMcpServer(session.server);
    try {
      const s = session.server as any;
      if (s._registeredTools) s._registeredTools = {};
      if (s._registeredResources) s._registeredResources = {};
      if (s._registeredPrompts) s._registeredPrompts = {};
      if (s._registeredResourceTemplates) s._registeredResourceTemplates = {};
      if (s.server?._requestHandlers) s.server._requestHandlers.clear?.();
      if (s.server?._notificationHandlers) s.server._notificationHandlers.clear?.();
      if (s.server?._responseHandlers) s.server._responseHandlers.clear?.();
      if (s.server?._progressHandlers) s.server._progressHandlers.clear?.();
      session.transport.onclose = undefined as any;
      session.transport.onerror = undefined as any;
    } catch {}
    void session.transport.close().catch(() => undefined);
    void session.server.close().catch(() => undefined);
  }

  function removeSession(sessionId: string, reason: string): void {
    cancelDeleteGrace(sessionId);
    const session = sessions[sessionId];
    if (session) {
      disposeSession(session, reason);
      delete sessions[sessionId];
    }
    delete lastTransportErrors[sessionId];
    sessionOpChains.delete(sessionId);
    console.log(`[MCP] Session removed (${reason}): ${sessionId}`);
  }

  function clearPendingRecovery(sessionId: string, reason = "recovery discarded"): void {
    const pending = pendingRecoveries[sessionId];
    if (pending) {
      delete pendingRecoveries[sessionId];
      if (!sessions[sessionId]) {
        disposeSession(pending, reason);
      }
    }
  }

  async function buildSession(preferredSessionId?: string): Promise<McpSession> {
    if (isClosing) {
      throw new SessionCapacityError("MCP_GATEWAY_CLOSING: server is shutting down");
    }
    const activeKeys = Object.keys(sessions);
    const pendingCount = Object.keys(pendingRecoveries).length;
    let totalOccupied = activeKeys.length + pendingCount + initializingCount;

    if (totalOccupied >= maxSessions) {
      let oldestSid: string | null = null;
      let oldestAccess = Infinity;
      const now = Date.now();

      // Priority 1: session in deleteGraceTimers with no in-flight work
      for (const sid of Object.keys(deleteGraceTimers)) {
        const s = sessions[sid];
        if (s && s.inFlightCount === 0 && !s.closed) {
          oldestSid = sid;
          break;
        }
      }

      // Priority 2: least recently used session meeting idle threshold
      if (!oldestSid) {
        for (const sid of activeKeys) {
          const s = sessions[sid];
          if (s && s.inFlightCount === 0 && !s.closed && s.lastAccessedAt < oldestAccess) {
            if (now - s.lastAccessedAt >= sessionEvictIdleMs) {
              oldestAccess = s.lastAccessedAt;
              oldestSid = sid;
            }
          }
        }
      }

      if (oldestSid) {
        removeSession(oldestSid, "evicted (session pool limit)");
        totalOccupied--;
      }
    }

    if (totalOccupied >= maxSessions) {
      throw new SessionCapacityError(
        `MCP_SESSION_LIMIT: active session capacity reached (${maxSessions}), please retry later`
      );
    }

    initializingCount++;
    const hookInstructions = "Unattended SessionStart executable hooks are disabled by the policy gateway.";
    const policySession = newPolicySession();
    policySession.expiresAt = Date.now() + sessionTtlMs;

    let mcpServer: McpServer | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    let toolsReady: Promise<void> | undefined;

    try {
      mcpServer = createMcpServer(
        config.workspaceRoot,
        config.shellTimeout,
        config.workspaceRoots,
        true,
        getUpstreamManager(),
        [config.projectMemoryInstructions, hookInstructions].filter(Boolean).join("\n\n"),
        policySession
      );

      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: preferredSessionId
          ? () => preferredSessionId
          : () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (sid) => {
          policySession.transportSessionId = sid;
          if (isClosing) {
            disposeSession(
              { transport: transport!, server: mcpServer!, policy: policySession, lastAccessedAt: Date.now(), createdAt: Date.now(), inFlightCount: 0 },
              "gateway shutdown"
            );
            return;
          }
          const existing = sessions[sid];
          sessions[sid] = {
            transport: transport!,
            server: mcpServer!,
            policy: policySession,
            lastAccessedAt: Date.now(),
            createdAt: existing?.createdAt ?? Date.now(),
            toolsReady,
            inFlightCount: existing?.inFlightCount ?? 0,
          };
          delete pendingRecoveries[sid];
          console.log(`[MCP] Session initialized: ${sid}`);
        },
        onsessionclosed: async (sid) => {
          if (sid && sessions[sid]?.policy === policySession) {
            await getPolicyGate().invalidateContext(policySession, "client_delete", true);
            scheduleDeleteGrace(sid);
          }
        },
      });

      transport.onerror = (error) => {
        const sid = transport?.sessionId;
        const message = error.message || String(error);
        if (sid) lastTransportErrors[sid] = message;
      };

      transport.onclose = () => {
        const sid = transport?.sessionId;
        if (!sid || !sessions[sid]) return;
        console.log(`[MCP] Transport closed for ${sid} (session kept for recovery)`);
      };

      await mcpServer.connect(transport);

      toolsReady = refreshProxiedTools(mcpServer, getUpstreamManager())
        .then(() => mcpServer!.sendToolListChanged())
        .catch((error) => console.warn("[MCP] Upstream tool refresh failed:", error));

      const sid = transport.sessionId ?? preferredSessionId ?? randomUUID();
      return (
        sessions[sid] ?? {
          transport,
          server: mcpServer,
          policy: policySession,
          lastAccessedAt: Date.now(),
          createdAt: Date.now(),
          toolsReady,
          inFlightCount: 0,
        }
      );
    } catch (err) {
      if (mcpServer) {
        try { clearProxiedTools(mcpServer); } catch {}
        getUpstreamManager().unregisterMcpServer(mcpServer);
        void mcpServer.close().catch(() => undefined);
      }
      if (transport) {
        void transport.close().catch(() => undefined);
      }
      if (!policySession.revoked) {
        void getPolicyGate().invalidateContext(policySession, "init_failed", true).catch(() => undefined);
      }
      throw err;
    } finally {
      initializingCount = Math.max(0, initializingCount - 1);
    }
  }

  async function warmUpRecoveredSession(
    staleSessionId: string,
    mcpPath: string,
    protocolVersion: string
  ): Promise<boolean> {
    const initResult = await loopbackMcpPost(
      config.port,
      mcpPath,
      {
        jsonrpc: "2.0",
        id: "__session_recovery_init__",
        method: "initialize",
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "bridge-dev-session-recovery", version: "2.0.0" },
        },
      },
      staleSessionId
    );

    if (!initResult.ok) {
      console.log(
        `[MCP] Recovery initialize failed: HTTP ${initResult.status} for ${staleSessionId}`
      );
      return false;
    }

    const notifyResult = await loopbackMcpPost(
      config.port,
      mcpPath,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      staleSessionId,
      protocolVersion
    );

    if (!notifyResult.ok && notifyResult.status !== 202) {
      console.log(
        `[MCP] Recovery initialized notification failed: HTTP ${notifyResult.status}`
      );
      return false;
    }

    return Boolean(sessions[staleSessionId]);
  }

  return {
    get(sessionId: string) {
      const session = sessions[sessionId];
      if (session) {
        if (session.inFlightCount === 0 && Date.now() - session.lastAccessedAt > sessionTtlMs) {
          removeSession(sessionId, "TTL expired");
          return undefined;
        }
        return session;
      }
      return undefined;
    },

    touch,

    count() {
      return Object.keys(sessions).length;
    },

    prune(maxIdleMs = 60_000): number {
      const validMaxIdle = Number.isFinite(maxIdleMs) && maxIdleMs >= 0 ? maxIdleMs : 60_000;
      const now = Date.now();
      let pruned = 0;
      for (const [sid, session] of Object.entries(sessions)) {
        if (session.inFlightCount === 0 && now - session.lastAccessedAt > validMaxIdle) {
          removeSession(sid, "manual prune");
          pruned++;
        }
      }
      return pruned;
    },

    sendSessionNotFound(res: Response, requestId: string | number | null = null) {
      const message =
        "Session not found. Server restarted or connector session expired — refresh connector and open a new chat.";
      res.locals.mcpError = message;
      res.status(404).json({
        jsonrpc: "2.0",
        error: { code: -32001, message },
        id: requestId,
      });
    },

    sendBadRequest(res: Response, message: string, requestId: string | number | null = null) {
      res.locals.mcpError = message;
      res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message },
        id: requestId,
      });
    },

    sendServiceUnavailable(res: Response, message: string, requestId: string | number | null = null) {
      res.locals.mcpError = message;
      res.status(503).json({
        jsonrpc: "2.0",
        error: { code: -32000, message },
        id: requestId,
      });
    },

    async createNew(req: Request, res: Response, body: unknown): Promise<void> {
      const headerSessionId = req.headers["mcp-session-id"] as string | undefined;
      let session: McpSession;

      if (headerSessionId && pendingRecoveries[headerSessionId]) {
        session = pendingRecoveries[headerSessionId];
        delete pendingRecoveries[headerSessionId];
        console.log(`[MCP] Using pending recovery transport for ${headerSessionId}`);
      } else {
        session = await buildSession();
      }

      const sid = headerSessionId || session.transport.sessionId;
      const run = async () => {
        session.inFlightCount++;
        try {
          if (body && typeof body === "object" && "method" in body && body.method === "tools/list") {
            await session.toolsReady;
          }
          await session.transport.handleRequest(req, res, body);
        } finally {
          session.inFlightCount = Math.max(0, session.inFlightCount - 1);
          const activeSid = session.transport.sessionId;
          if (activeSid) touch(activeSid);
        }
      };

      if (sid) {
        await enqueueSessionOp(sid, run);
      } else {
        await run();
      }
    },

    async handleExisting(
      session: McpSession,
      req: Request,
      res: Response,
      body?: unknown
    ): Promise<void> {
      const sid =
        session.transport.sessionId || (req.headers["mcp-session-id"] as string | undefined);
      if (sid) touch(sid);
      const run = async () => {
        const isRpc = req.method !== "GET";
        if (isRpc) session.inFlightCount++;
        try {
          if (body && typeof body === "object" && "method" in body && body.method === "tools/list") {
            await session.toolsReady;
          }
          await session.transport.handleRequest(req, res, body);
        } finally {
          if (isRpc) session.inFlightCount = Math.max(0, session.inFlightCount - 1);
          if (sid) touch(sid);
        }
      };
      // GET mo SSE stream song lau: handleRequest chi resolve khi stream dong.
      // Neu day vao hang doi tuan tu, no giu khoa vinh vien va MOI POST sau do
      // (tools/list, tools/call) se treo — deadlock. Chi tuan tu hoa POST/DELETE.
      if (sid && req.method !== "GET") {
        await enqueueSessionOp(sid, run);
      } else {
        await run();
      }
    },

    async tryRecoverStale(
      staleSessionId: string,
      req: Request,
      res: Response,
      body: unknown
    ): Promise<boolean> {
      if (isInitializeRequest(body)) {
        return false;
      }

      const active = activeRecoveries.get(staleSessionId);
      if (active) {
        return active;
      }

      const recoveryPromise = (async () => {
        console.log(`[MCP] Attempting session recovery for stale ID: ${staleSessionId}`);

        const protocolVersion = negotiateProtocolVersion(
          req.headers["mcp-protocol-version"] as string | undefined
        );
        const mcpPath = req.path || "/mcp";

        let pending: McpSession;
        try {
          pending = await buildSession(staleSessionId);
        } catch (err) {
          if (err instanceof SessionCapacityError || (err instanceof Error && err.message.includes("MCP_SESSION_LIMIT"))) {
            throw err;
          }
          console.warn(`[MCP] Session recovery skipped for ${staleSessionId}:`, err);
          return false;
        }
        pendingRecoveries[staleSessionId] = pending;

        try {
          const warmed = await warmUpRecoveredSession(staleSessionId, mcpPath, protocolVersion);
          if (!warmed) {
            clearPendingRecovery(staleSessionId, "recovery warm-up failed");
            removeSession(staleSessionId, "recovery failed");
            return false;
          }

          const recovered = sessions[staleSessionId];
          if (!recovered) {
            clearPendingRecovery(staleSessionId, "recovery missing session");
            return false;
          }

          touch(staleSessionId);
          console.log(`[MCP] Session recovered: ${staleSessionId}`);

          const patchedReq = withSessionIdHeader(req, staleSessionId, protocolVersion);
          await enqueueSessionOp(staleSessionId, async () => {
            recovered.inFlightCount++;
            try {
              if (body && typeof body === "object" && "method" in body && body.method === "tools/list") {
                await recovered.toolsReady;
              }
              await recovered.transport.handleRequest(patchedReq, res, body);
            } finally {
              recovered.inFlightCount = Math.max(0, recovered.inFlightCount - 1);
              touch(staleSessionId);
            }
          });
          return true;
        } catch (err) {
          clearPendingRecovery(staleSessionId, "recovery exception");
          removeSession(staleSessionId, "recovery exception");
          console.warn(`[MCP] Session recovery exception for ${staleSessionId}:`, err);
          return false;
        }
      })();

      activeRecoveries.set(staleSessionId, recoveryPromise);
      try {
        return await recoveryPromise;
      } finally {
        activeRecoveries.delete(staleSessionId);
      }
    },

    startCleanup() {
      if (cleanupTimer) return;
      cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [sid, session] of Object.entries(sessions)) {
          if (session.inFlightCount > 0) continue;
          if (now - session.lastAccessedAt > sessionTtlMs) {
            removeSession(sid, "TTL expired");
          }
        }
        for (const [sid, pending] of Object.entries(pendingRecoveries)) {
          if (!sessions[sid] && now - pending.createdAt > sessionTtlMs) {
            clearPendingRecovery(sid, "recovery TTL expired");
          }
        }
      }, sessionCleanupIntervalMs);
      cleanupTimer.unref?.();
    },

    async close() {
      isClosing = true;
      this.stopCleanup();
      for (const sid of Object.keys(pendingRecoveries)) {
        clearPendingRecovery(sid, "gateway shutdown");
      }
      for (const sid of Object.keys(sessions)) {
        cancelDeleteGrace(sid);
        removeSession(sid, "gateway shutdown");
      }
    },
    stopCleanup() {
      if (!cleanupTimer) return;
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    },
  };
}

export function isStaleSessionRequest(
  sessionId: string | undefined,
  body: unknown,
  getSession: (id: string) => McpSession | undefined
): boolean {
  return Boolean(sessionId && !getSession(sessionId) && !isInitializeRequest(body));
}

export { extractRequestId, isInitializeRequest };
