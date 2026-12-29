// Vantage DaddyLive solver service — a small FlareSolverr-style HTTP API around
// a stealth headless Chromium. It solves Cloudflare Turnstile challenges and
// relays dembed playlist/segment fetches through the cleared browser session.
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { BrowserManager, VERSION } from "./browser.mjs";
import { browserFetch, solveDaddylivePlaylistToken } from "./daddylive.mjs";

const PORT = Number(process.env.PORT || 8191);
const HOST = process.env.HOST || "0.0.0.0";
const AUTH_TOKEN = (process.env.SOLVER_TOKEN || "").trim();
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CONCURRENCY = Math.max(1, Number(process.env.SOLVER_MAX_CONCURRENCY) || 2);
const MAX_QUEUE = Math.max(MAX_CONCURRENCY, Number(process.env.SOLVER_MAX_QUEUE) || 64);
const SESSION_TTL_MS = Math.max(60_000, Number(process.env.SOLVER_SESSION_TTL_MS) || 20 * 60 * 1000);
const HEADLESS = process.env.SOLVER_HEADLESS !== "0";
const NO_SANDBOX = process.env.SOLVER_NO_SANDBOX !== "0";

const manager = new BrowserManager({
  headless: HEADLESS,
  executablePath: process.env.SOLVER_EXECUTABLE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  sessionTtlMs: SESSION_TTL_MS,
  noSandbox: NO_SANDBOX,
});

class Semaphore {
  constructor(limit, maxQueue) {
    this.limit = limit;
    this.maxQueue = maxQueue;
    this.active = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    if (this.queue.length >= this.maxQueue) throw new Error("Solver is busy; try again later");
    await new Promise((resolve) => this.queue.push(resolve));
  }

  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }
}

const semaphore = new Semaphore(MAX_CONCURRENCY, MAX_QUEUE);

function sendJson(res, status, value) {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.byteLength),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendError(res, status, message) {
  sendJson(res, status, { status: "error", message });
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error("Request body too large");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function isAuthorized(req) {
  if (!AUTH_TOKEN) return true;
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const expected = `Bearer ${AUTH_TOKEN}`;
  const left = Buffer.from(header, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function timeoutFrom(body, fallback = 30_000) {
  const raw = body.timeoutMs ?? body.maxTimeout ?? fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.round(value), 2_000), 90_000);
}

async function handleCommand(command, body) {
  if (command === "request.get") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("url is required");
    const timeoutMs = timeoutFrom(body, 30_000);
    await semaphore.acquire();
    try {
      const result = await manager.solvePageRequest({
        url,
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        cookies: body.cookies,
        timeoutMs,
      });
      const responseEncoding =
        body.responseEncoding === "base64" || body.binary === true ? "base64" : "text";
      const solution = {
        url: result.url,
        status: result.status,
        headers: result.headers,
        cookies: result.cookies,
        userAgent: result.userAgent,
      };
      if (responseEncoding === "base64") solution.responseBase64 = result.bytes.toString("base64");
      else solution.response = result.bytes.toString("utf8");
      return solution;
    } finally {
      semaphore.release();
    }
  }

  if (command === "daddylive.playlistToken") {
    const pageUrl = typeof body.pageUrl === "string" ? body.pageUrl.trim() : "";
    const targetUrl = typeof body.targetUrl === "string" ? body.targetUrl.trim() : "";
    if (!pageUrl || !targetUrl) throw new Error("pageUrl and targetUrl are required");
    const timeoutMs = timeoutFrom(body, 35_000);
    await semaphore.acquire();
    try {
      return await solveDaddylivePlaylistToken(manager, {
        pageUrl,
        targetUrl,
        referer: typeof body.referer === "string" ? body.referer : undefined,
        timeoutMs,
      });
    } finally {
      semaphore.release();
    }
  }

  if (command === "daddylive.fetch") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("url is required");
    const timeoutMs = timeoutFrom(body, 20_000);
    await semaphore.acquire();
    try {
      const result = await browserFetch(manager, {
        pageUrl: typeof body.pageUrl === "string" ? body.pageUrl : undefined,
        url,
        referer: typeof body.referer === "string" ? body.referer : undefined,
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        binary: body.binary === true,
        anchor: body.anchor === "referer" ? "referer" : "target",
        timeoutMs,
      });
      return {
        url: result.url,
        status: result.status,
        headers: result.headers,
        bodyBase64: result.body.toString("base64"),
        encoding: "base64",
        userAgent: result.userAgent,
        cookies: result.cookies || [],
      };
    } finally {
      semaphore.release();
    }
  }

  throw new Error(`Unknown command: ${String(command)}`);
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url || "/", "http://localhost");
    const method = req.method || "GET";

    if (url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", version: VERSION, browser: manager.status() });
      return;
    }

    if (url.pathname !== "/v1") {
      sendError(res, 404, "Not found");
      return;
    }
    if (method !== "POST") {
      sendError(res, 405, "Method not allowed");
      return;
    }
    if (!isAuthorized(req)) {
      sendError(res, 401, "Unauthorized");
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendError(res, 400, error instanceof Error ? error.message : "Invalid request body");
      return;
    }
    const command = typeof body.cmd === "string" ? body.cmd : "";
    const startedAt = Date.now();
    try {
      const solution = await handleCommand(command, body);
      console.log(`[solver] ${command} ok in ${Date.now() - startedAt}ms`);
      sendJson(res, 200, { status: "ok", message: "Success", solution });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[solver] ${command || "(missing cmd)"} failed in ${Date.now() - startedAt}ms: ${message}`);
      sendJson(res, 200, { status: "error", message: message.slice(0, 500) });
    }
  })().catch((error) => {
    console.error("[solver] unhandled request error:", error);
    if (!res.headersSent) sendError(res, 500, "Internal solver error");
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log(`[solver] DaddyLive solver v${VERSION} listening on http://${HOST}:${PORT}`);
  console.log(
    `[solver] headless=${HEADLESS} concurrency=${MAX_CONCURRENCY} sessionTtlMs=${SESSION_TTL_MS} auth=${AUTH_TOKEN ? "bearer" : "disabled"}`,
  );
  if (!AUTH_TOKEN) {
    console.warn("[solver] SOLVER_TOKEN is not set — set it and configure DADDYLIVE_SOLVER_TOKEN on the Worker");
  }
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[solver] ${signal} received, shutting down`);
  server.close();
  await manager.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
