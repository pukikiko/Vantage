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

  get waiting() {
    return this.queue.length;
  }

  /**
   * Wait for a slot. Queued waiters can time out or cancel (Worker aborted the
   * request) so abandoned requests never pile up and starve new work.
   */
  acquire({ signal, timeoutMs = 10_000 } = {}) {
    if (signal?.aborted) return Promise.reject(new Error("request aborted"));
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new Error("Solver is busy; try again later"));
    return new Promise((resolve, reject) => {
      const entry = { settled: false };
      const cleanup = () => {
        clearTimeout(entry.timer);
        if (entry.onAbort) signal?.removeEventListener("abort", entry.onAbort);
        const index = this.queue.indexOf(entry);
        if (index >= 0) this.queue.splice(index, 1);
      };
      const settle = (fn, value) => {
        if (entry.settled) return;
        entry.settled = true;
        cleanup();
        fn(value);
      };
      entry.grant = () => settle(resolve);
      entry.onAbort = () => settle(reject, new Error("request aborted"));
      if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
      entry.timer = setTimeout(
        () => settle(reject, new Error("Solver is busy; queue wait timed out")),
        Math.max(1_000, timeoutMs),
      );
      this.queue.push(entry);
    });
  }

  release() {
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next.settled) continue;
      next.grant();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

const semaphore = new Semaphore(MAX_CONCURRENCY, MAX_QUEUE);
const MAX_QUEUE_WAIT_MS = 8_000;

/** Acquire a browser slot within the request's total time budget. */
async function acquireSlot(signal, deadlineAt, startedAt) {
  const remaining = deadlineAt - Date.now();
  if (remaining < 1_000) throw new Error("Solver is busy; try again later");
  const waitMs = Math.max(1_000, Math.min(MAX_QUEUE_WAIT_MS, remaining - 1_000));
  await semaphore.acquire({ signal, timeoutMs: waitMs });
  const left = deadlineAt - Date.now();
  if (left < 500) {
    semaphore.release();
    throw new Error("Solver is busy; try again later");
  }
  // Timeout for the browser operation itself, excluding queue wait.
  return Math.max(1_000, deadlineAt - Date.now());
}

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

async function handleCommand(command, body, signal, startedAt) {
  if (command === "request.get") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("url is required");
    const timeoutMs = timeoutFrom(body, 30_000);
    const deadlineAt = startedAt + timeoutMs + 2_000;
    await acquireSlot(signal, deadlineAt, startedAt);
    try {
      const result = await manager.solvePageRequest({
        url,
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        cookies: body.cookies,
        timeoutMs,
        signal,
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
    const deadlineAt = startedAt + timeoutMs + 2_000;
    const opTimeout = await acquireSlot(signal, deadlineAt, startedAt);
    try {
      return await solveDaddylivePlaylistToken(manager, {
        pageUrl,
        targetUrl,
        referer: typeof body.referer === "string" ? body.referer : undefined,
        timeoutMs: opTimeout,
        signal,
      });
    } finally {
      semaphore.release();
    }
  }

  if (command === "daddylive.fetch") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("url is required");
    const timeoutMs = timeoutFrom(body, 20_000);
    const deadlineAt = startedAt + timeoutMs + 2_000;
    const opTimeout = await acquireSlot(signal, deadlineAt, startedAt);
    try {
      const result = await browserFetch(manager, {
        pageUrl: typeof body.pageUrl === "string" ? body.pageUrl : undefined,
        url,
        referer: typeof body.referer === "string" ? body.referer : undefined,
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        binary: body.binary === true,
        anchor: body.anchor === "referer" ? "referer" : "target",
        timeoutMs: opTimeout,
        signal,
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
  const controller = new AbortController();
  let completed = false;
  const abortIfDisconnected = () => {
    if (!completed && !res.writableEnded) controller.abort();
  };
  req.on("aborted", abortIfDisconnected);
  res.on("close", abortIfDisconnected);
  void (async () => {
    const url = new URL(req.url || "/", "http://localhost");
    const method = req.method || "GET";

    if (url.pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        version: VERSION,
        browser: manager.status(),
        queue: { active: semaphore.active, waiting: semaphore.waiting, maxConcurrency: MAX_CONCURRENCY },
      });
      return;
    }

    if (url.pathname !== "/v1" && url.pathname !== "/relay") {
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
    const startedAt = Date.now();
    if (url.pathname === "/relay") {
      // Raw binary relay: respond with the upstream bytes directly so the
      // Worker doesn't have to base64-decode multi-MB segments in JSON.
      const target = typeof body.url === "string" ? body.url.trim() : "";
      if (!target) {
        sendError(res, 400, "url is required");
        return;
      }
      const timeoutMs = timeoutFrom(body, 20_000);
      const deadlineAt = startedAt + timeoutMs + 2_000;
      try {
        const opTimeout = await acquireSlot(controller.signal, deadlineAt, startedAt);
        try {
          const result = await browserFetch(manager, {
            pageUrl: typeof body.pageUrl === "string" ? body.pageUrl : undefined,
            url: target,
            referer: typeof body.referer === "string" ? body.referer : undefined,
            headers: body.headers && typeof body.headers === "object" ? body.headers : {},
            binary: true,
            anchor: body.anchor === "referer" ? "referer" : "target",
            timeoutMs: opTimeout,
            signal: controller.signal,
          });
          if (res.destroyed) return;
          completed = true;
          const contentType =
            result.headers["content-type"] || result.headers["Content-Type"] || "application/octet-stream";
          const payload = Buffer.isBuffer(result.body) ? result.body : Buffer.from(result.body);
          console.log(`[solver] relay ${result.status} ${payload.length}B ok in ${Date.now() - startedAt}ms`);
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
            "content-length": String(payload.length),
            "x-solver-status": String(result.status),
            "x-solver-url": encodeURIComponent(result.url || target),
            "x-solver-content-type": String(contentType),
            "x-solver-user-agent": result.userAgent || "",
            "x-solver-cookies": encodeURIComponent(JSON.stringify(result.cookies || [])),
          });
          res.end(payload);
        } finally {
          semaphore.release();
        }
      } catch (error) {
        completed = true;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[solver] relay failed in ${Date.now() - startedAt}ms: ${message}`);
        if (!res.destroyed) sendError(res, 502, message.slice(0, 500));
      }
      return;
    }
    const command = typeof body.cmd === "string" ? body.cmd : "";
    try {
      const solution = await handleCommand(command, body, controller.signal, startedAt);
      completed = true;
      console.log(`[solver] ${command} ok in ${Date.now() - startedAt}ms`);
      if (!res.destroyed) sendJson(res, 200, { status: "ok", message: "Success", solution });
    } catch (error) {
      completed = true;
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[solver] ${command || "(missing cmd)"} failed in ${Date.now() - startedAt}ms: ${message}`);
      if (!res.destroyed) sendJson(res, 200, { status: "error", message: message.slice(0, 500) });
    }
  })().catch((error) => {
    console.error("[solver] unhandled request error:", error);
    if (!res.destroyed) {
      if (!res.headersSent) sendError(res, 500, "Internal solver error");
      else res.end();
    }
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
