import {requestLimit} from "../lib/http-limits.js";
import {operationsRouter} from "./operations.js";
import {extensionRouter} from "./extensions.js";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import type { Server } from "http";
import type { McpUpstreamManager } from "../lib/mcp-upstream-manager.js";
import { createAdminRouter } from "./routes.js";
import { adminAuth, localhostOnly } from "./localhost-guard.js";
import { pairAdminSession, endAdminSession, validAdminSession } from "./local-session.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface AdminServerOptions {
  host?: string;
  port: number;
  mcpPort: number;
  pid: number;
  manager: McpUpstreamManager;
  sessionCount: () => number;
  pruneSessions?: (maxIdleMs?: number) => number;
  instructionSummary?: () => Record<string, unknown>;
  instructionsPreview?: () => string;
  shutdown?:()=>Promise<void>;
}

export function startAdminServer(options: AdminServerOptions): Server {
  const host = options.host ?? "127.0.0.1";
  const app = express();
  const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
  app.use(requestLimit(32));
  app.use(express.json({ limit: "2mb" }));
  app.use(localhostOnly);
  app.use((_req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: https://github.com https://avatars.githubusercontent.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");next();});

  // OAuth callbacks must not require ADMIN_TOKEN: OAuth providers redirect the browser here.
  // The route is still loopback-only and protected by the per-flow OAuth state value.
  app.get("/oauth/callback/:id", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : undefined;
    const state = typeof req.query.state === "string" ? req.query.state : undefined;
    const error = typeof req.query.error === "string" ? req.query.error : undefined;
    const errorDescription = typeof req.query.error_description === "string" ? req.query.error_description : undefined;
    if (error) {
      res.status(400).send(`<h2>OAuth failed</h2><p>${escapeHtml(errorDescription || error)}</p><p>You can close this tab.</p>`);
      return;
    }
    if (!code) {
      res.status(400).send("<h2>OAuth failed</h2><p>Missing authorization code.</p>");
      return;
    }
    try {
      const status = await options.manager.finishOAuth(req.params.id, code, state);
      res.send(`<h2>OAuth connected</h2><p>${escapeHtml(req.params.id)}: ${status.tool_count} tools available.</p><p>You can close this tab.</p>`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400).send(`<h2>OAuth failed</h2><pre>${escapeHtml(message)}</pre><p>You can close this tab.</p>`);
    }
  });

  const uiDir = path.resolve(__dirname, "../../public/ui");
  app.use("/ui", express.static(uiDir));
  app.get("/", (_req, res) => res.redirect("/ui/"));
  // Local operator pairing requires a signed, one-time CLI code.
  // Never return ADMIN_TOKEN from an unauthenticated loopback endpoint.
  app.get("/api/auth/session", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, authenticated: validAdminSession(req) });
  });
  app.post("/api/auth/pair", pairAdminSession);
  app.use(adminAuth);
  app.post("/api/auth/logout", endAdminSession);
  app.use((_req,res,next)=>{res.setHeader("Cache-Control","no-store");res.setHeader("Referrer-Policy","no-referrer");next();});
  app.use(operationsRouter(options.manager));
  app.use(extensionRouter(options.manager));
  app.post("/api/lifecycle/stop",(_req,res)=>{res.setHeader("Connection","close");res.json({ok:true});setTimeout(()=>{void options.shutdown?.();},50);});

  app.use(createAdminRouter(options.manager, {
    mcpPort: options.mcpPort,
    pid: options.pid,
    sessionCount: options.sessionCount,
    pruneSessions: options.pruneSessions,
    instructionSummary: options.instructionSummary,
    instructionsPreview: options.instructionsPreview,
  }));

  const listener=app.listen(options.port, host, () => {
    console.log(`  Admin UI:  http://${host}:${options.port}/ui`);
    console.log(`  Admin API: http://${host}:${options.port}/health`);
  });
  listener.requestTimeout=30000;listener.headersTimeout=15000;listener.keepAliveTimeout=5000;
  return listener;
}
