// Client for an external FlareSolverr-style browser solver service.
// The Worker cannot run a headless browser, so Turnstile/Cloudflare challenges
// are delegated to the companion service in `solver/` (or any service exposing
// the same `/v1` command API). Results (cookies / user agent / playlist tokens)
// are cached in memory so isolates do not re-solve on every request.
import type { Env } from "../../env";
import { checkHttpUrl } from "../../http";
import { base64ToBytes } from "./crypto";

export interface SolverContext {
  env: Env;
  allowPrivate: boolean;
}

export interface SolverEndpoint {
  url: string;
  token: string | null;
}

export class SolverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolverError";
  }
}

export interface SolvedDembedToken {
  token: string;
  ttlSec: number;
  segmentKey: string | null;
  cookieHeader: string;
  userAgent: string | null;
  url: string | null;
}

export interface SolvedPage {
  url: string;
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
  text: string;
  cookies: unknown;
  userAgent: string | null;
}

export interface SolverFetchResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  bytes: Uint8Array;
  text: string;
  userAgent: string | null;
  cookies: unknown;
}

export interface SolverFetchParams {
  pageUrl?: string;
  url: string;
  referer?: string;
  headers?: Record<string, string>;
  binary?: boolean;
  /** Where the solver browser anchors a scripted fallback fetch. */
  anchor?: "target" | "referer";
  timeoutMs?: number;
}

const SOLVER_CLEARANCE_TTL_MS = 30 * 60 * 1000;
const SOLVER_REQUIRED_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SOLVER_TIMEOUT_MS = 30_000;
const SOLVER_COOLDOWN_MS = 20_000;

// When the solver tunnel is down, overloaded, or every call times out, stop
// sending new work for a short cooldown so each channel request fails fast
// instead of waiting on its own full timeout.
let solverCooldownUntil = 0;
let solverCooldownReason = "";
let solverRelayUnsupported = false;

function openSolverCooldown(ms: number, reason: string): void {
  const until = Date.now() + ms;
  if (until > solverCooldownUntil) {
    solverCooldownUntil = until;
    solverCooldownReason = reason;
  }
}

function solverCooldownError(): SolverError | null {
  if (Date.now() >= solverCooldownUntil) return null;
  return new SolverError(`solver temporarily unavailable (${solverCooldownReason || "recent failure"})`);
}

/** Resolve the configured solver endpoint. Private hosts need ALLOW_PRIVATE_HOSTS. */
export function solverEndpoint(env: Env, allowPrivate: boolean): SolverEndpoint | null {
  const raw = (env.DADDYLIVE_SOLVER_URL || env.FLARESOLVERR_URL || "").trim();
  if (!raw) return null;
  const check = checkHttpUrl(raw, allowPrivate);
  if (!check.ok || !check.url) return null;
  const url = check.url.toString().replace(/\/+$/, "");
  const token = (env.DADDYLIVE_SOLVER_TOKEN || env.FLARESOLVERR_TOKEN || "").trim() || null;
  return { url, token };
}

export function solverConfigured(env: Env, allowPrivate: boolean): boolean {
  return solverEndpoint(env, allowPrivate) !== null;
}

function commandUrl(endpoint: SolverEndpoint): string {
  const parsed = new URL(endpoint.url);
  if (/\/v1$/i.test(parsed.pathname)) return endpoint.url;
  return `${endpoint.url}/v1`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "solver request failed";
}

function parseSolverJson(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    /* ignore */
  }
  return null;
}

async function callSolver(
  context: SolverContext,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const endpoint = solverEndpoint(context.env, context.allowPrivate);
  if (!endpoint) throw new SolverError("No solver URL configured (set DADDYLIVE_SOLVER_URL)");
  const cooldown = solverCooldownError();
  if (cooldown) throw cooldown;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, timeoutMs));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "vantage-iptv-proxy/1.0 (daddylive-solver)",
  };
  if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`;
  let response: Response;
  try {
    response = await fetch(commandUrl(endpoint), {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      const message = `solver timed out after ${Math.round(timeoutMs / 1000)}s`;
      openSolverCooldown(SOLVER_COOLDOWN_MS, message);
      throw new SolverError(message);
    }
    const message = `solver unreachable: ${errorMessage(error)}`;
    openSolverCooldown(SOLVER_COOLDOWN_MS, message);
    throw new SolverError(message);
  } finally {
    clearTimeout(timer);
  }

  const raw = await response.text().catch(() => "");
  const parsed = parseSolverJson(raw);
  if (!response.ok) {
    const detail = typeof parsed?.message === "string" ? parsed.message : raw.slice(0, 160);
    openSolverCooldown(SOLVER_COOLDOWN_MS, `solver HTTP ${response.status}`);
    throw new SolverError(`solver HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  if (!parsed) {
    openSolverCooldown(SOLVER_COOLDOWN_MS, "solver returned an invalid response");
    throw new SolverError("solver returned an invalid JSON response");
  }
  if (parsed.status !== "ok") {
    const detail = typeof parsed.message === "string" && parsed.message ? parsed.message : "solver reported an error";
    // "Solver is busy" is already bounded by the solver's queue-wait timeout;
    // don't trip the isolate-wide circuit for a transient scheduling hiccup.
    throw new SolverError(detail.slice(0, 300));
  }
  const solution = parsed.solution;
  if (!solution || typeof solution !== "object" || Array.isArray(solution)) {
    throw new SolverError("solver response did not include a solution");
  }
  return solution as Record<string, unknown>;
}

export function normalizeSolverHeaders(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      if (Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string") {
        out[item[0].toLowerCase()] = item[1];
      }
    }
    return out;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === "string") out[key.toLowerCase()] = item;
    }
  }
  return out;
}

function cookieDomainMatches(domain: string, host: string): boolean {
  const normalized = domain.trim().replace(/^\./, "").toLowerCase();
  if (!normalized) return true;
  return host === normalized || host.endsWith(`.${normalized}`);
}

/**
 * Turn solver cookies (array of Playwright/FlareSolverr cookie objects, or a
 * raw Cookie header) into a Cookie request header usable for `targetUrl`.
 */
export function cookieHeaderFromSolver(cookies: unknown, targetUrl: string): string {
  if (typeof cookies === "string") return cookies.trim();
  if (!Array.isArray(cookies)) return "";
  let host = "";
  let path = "/";
  try {
    const parsed = new URL(targetUrl);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname || "/";
  } catch {
    /* keep defaults */
  }
  const now = Date.now() / 1000;
  const pairs: string[] = [];
  const seen = new Set<string>();
  for (const raw of cookies) {
    if (!raw || typeof raw !== "object") continue;
    const cookie = raw as Record<string, unknown>;
    const name = cookie.name;
    const value = cookie.value;
    if (typeof name !== "string" || typeof value !== "string") continue;
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (typeof cookie.domain === "string" && host && !cookieDomainMatches(cookie.domain, host)) continue;
    const cookiePath = typeof cookie.path === "string" && cookie.path ? cookie.path : "/";
    if (host && cookiePath !== "/" && !path.startsWith(cookiePath)) continue;
    if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires <= now) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    pairs.push(`${name}=${value}`);
  }
  return pairs.join("; ");
}

// ---------------------------------------------------------------------------
// Clearance cache + per-edge "must relay through solver" hint
// ---------------------------------------------------------------------------

interface ClearanceEntry {
  cookie: string;
  userAgent: string | null;
  expiresAt: number;
}

const clearances = new Map<string, ClearanceEntry>();
const solverRequiredEdges = new Map<string, number>();

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function rememberClearance(
  targetUrl: string,
  cookies: unknown,
  userAgent: string | null,
  ttlMs = SOLVER_CLEARANCE_TTL_MS,
): void {
  const origin = originOf(targetUrl);
  if (!origin) return;
  const cookie = cookieHeaderFromSolver(cookies, targetUrl);
  if (!cookie && !userAgent) return;
  clearances.set(origin, { cookie, userAgent, expiresAt: Date.now() + ttlMs });
}

export function clearanceFor(targetUrl: string): { cookie: string; userAgent: string | null } | null {
  const origin = originOf(targetUrl);
  if (!origin) return null;
  const entry = clearances.get(origin);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    clearances.delete(origin);
    return null;
  }
  return { cookie: entry.cookie, userAgent: entry.userAgent };
}

/** Remember that an edge rejects direct Worker fetches and should be relayed through the solver. */
export function markSolverFetchRequired(edgeUrl: string, ttlMs = SOLVER_REQUIRED_TTL_MS): void {
  const origin = originOf(edgeUrl);
  if (!origin) return;
  solverRequiredEdges.set(origin, Date.now() + ttlMs);
}

export function isSolverFetchRequired(edgeUrl: string): boolean {
  const origin = originOf(edgeUrl);
  if (!origin) return false;
  const until = solverRequiredEdges.get(origin);
  if (!until) return false;
  if (until <= Date.now()) {
    solverRequiredEdges.delete(origin);
    return false;
  }
  return true;
}

export function resetSolverCache(): void {
  clearances.clear();
  solverRequiredEdges.clear();
  solverCooldownUntil = 0;
  solverCooldownReason = "";
  solverRelayUnsupported = false;
}

// ---------------------------------------------------------------------------
// Challenge detection
// ---------------------------------------------------------------------------

type HeaderSource = Headers | Record<string, string | null | undefined> | null | undefined;

function headerValue(headers: HeaderSource, name: string): string {
  if (!headers) return "";
  if (headers instanceof Headers) return headers.get(name) ?? "";
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === "string") return value;
  }
  return "";
}

const CHALLENGE_BODY_RE =
  /just a moment|checking your browser|enable javascript and cookies|cf-chl|challenge-platform|cf-turnstile|turnstile|attention required|verify you are human|challenge-error-text|cf-browser-verification/i;

/** True when a response looks like a Cloudflare interstitial/Turnstile challenge. */
export function isCloudflareChallenge(status: number, headers: HeaderSource, body: string): boolean {
  if (headerValue(headers, "cf-mitigated").toLowerCase().includes("challenge")) return true;
  if (status !== 403 && status !== 429 && status !== 503) return false;
  return CHALLENGE_BODY_RE.test((body ?? "").slice(0, 8000));
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Solve a generic page/URL challenge via the solver's FlareSolverr-style `request.get`. */
export async function solvePageRequest(
  context: SolverContext,
  params: { url: string; headers?: Record<string, string>; cookies?: string; timeoutMs?: number; binary?: boolean },
): Promise<SolvedPage> {
  const timeoutMs = Math.min(Math.max(params.timeoutMs ?? DEFAULT_SOLVER_TIMEOUT_MS, 2_000), 90_000);
  const payload: Record<string, unknown> = {
    cmd: "request.get",
    url: params.url,
    maxTimeout: timeoutMs,
    timeoutMs,
    headers: params.headers ?? {},
    responseEncoding: "base64",
  };
  if (params.cookies) payload.cookies = params.cookies;
  const solution = await callSolver(context, payload, timeoutMs + 5_000);
  const headers = normalizeSolverHeaders(solution.headers);
  const encoded = typeof solution.responseBase64 === "string" ? solution.responseBase64 : "";
  const bytes = encoded
    ? base64ToBytes(encoded)
    : new TextEncoder().encode(typeof solution.response === "string" ? solution.response : "");
  return {
    url: typeof solution.url === "string" && solution.url ? solution.url : params.url,
    status: Number(solution.status) || 0,
    headers,
    bytes,
    text: new TextDecoder("utf-8").decode(bytes),
    cookies: solution.cookies,
    userAgent: typeof solution.userAgent === "string" && solution.userAgent ? solution.userAgent : null,
  };
}

/**
 * Ask the solver to open the DaddyLive player page (which embeds dembed in an
 * iframe, as the site expects) and capture the page's playlist token response.
 */
export async function solveDembedToken(
  context: SolverContext,
  params: { pageUrl: string; edge: string; slug: string; referer?: string; timeoutMs?: number },
): Promise<SolvedDembedToken> {
  const targetUrl = `${params.edge.replace(/\/+$/, "")}/api/playlist-token?slug=${encodeURIComponent(params.slug)}`;
  const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 35_000, 2_000), 90_000);
  const solution = await callSolver(
    context,
    {
      cmd: "daddylive.playlistToken",
      pageUrl: params.pageUrl,
      targetUrl,
      referer: params.referer || params.pageUrl,
      timeoutMs,
    },
    timeoutMs + 5_000,
  );
  const token = typeof solution.token === "string" ? solution.token.trim() : "";
  if (!token) throw new SolverError("solver returned no playlist token");
  const ttlSec = Math.max(20, Number(solution.ttl) || 120);
  const rawKey =
    typeof solution.k === "string" ? solution.k : typeof solution.segmentKey === "string" ? solution.segmentKey : "";
  const userAgent = typeof solution.userAgent === "string" && solution.userAgent ? solution.userAgent : null;
  let cookieHeader = cookieHeaderFromSolver(solution.cookies, targetUrl);
  if (!cookieHeader && typeof solution.cookie === "string") cookieHeader = solution.cookie;
  return {
    token,
    ttlSec,
    segmentKey: rawKey.trim() || null,
    cookieHeader,
    userAgent,
    url: typeof solution.url === "string" && solution.url ? solution.url : null,
  };
}

function decodeHeaderValue(value: string | null): string {
  if (!value) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Relay a binary fetch through the solver's raw `/relay` endpoint. Avoids
 * base64-encoding and JSON-wrapping multi-MB media inside the Worker runtime,
 * which is a major CPU cost on constrained Worker plans.
 * Returns null when the solver deployment doesn't implement `/relay`.
 */
async function solverRelayFetch(
  context: SolverContext,
  params: SolverFetchParams,
): Promise<SolverFetchResult | null> {
  const endpoint = solverEndpoint(context.env, context.allowPrivate);
  if (!endpoint) throw new SolverError("No solver URL configured (set DADDYLIVE_SOLVER_URL)");
  const cooldown = solverCooldownError();
  if (cooldown) throw cooldown;
  const opTimeoutMs = Math.min(Math.max(params.timeoutMs ?? 20_000, 2_000), 60_000);
  const timeoutMs = opTimeoutMs + 5_000;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "*/*",
    "user-agent": "vantage-iptv-proxy/1.0 (daddylive-solver)",
  };
  if (endpoint.token) headers.authorization = `Bearer ${endpoint.token}`;
  const baseUrl = endpoint.url.replace(/\/v1$/i, "").replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/relay`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        pageUrl: params.pageUrl,
        url: params.url,
        referer: params.referer,
        headers: params.headers ?? {},
        anchor: params.anchor ?? "target",
        timeoutMs: opTimeoutMs,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      const message = `solver timed out after ${Math.round(timeoutMs / 1000)}s`;
      openSolverCooldown(SOLVER_COOLDOWN_MS, message);
      throw new SolverError(message);
    }
    const message = `solver unreachable: ${errorMessage(error)}`;
    openSolverCooldown(SOLVER_COOLDOWN_MS, message);
    throw new SolverError(message);
  }
  if (response.status === 404 || response.status === 405) {
    clearTimeout(timer);
    await response.body?.cancel().catch(() => undefined);
    solverRelayUnsupported = true;
    return null;
  }
  if (!response.ok) {
    clearTimeout(timer);
    const detail = (await response.text().catch(() => "")).slice(0, 160);
    // HTTP 502 is the solver's own per-command failure (for example the target
    // origin timed out in the browser); it doesn't mean the solver service is
    // down, so don't trip the isolate-wide cooldown for every other stream.
    if (response.status !== 502) {
      openSolverCooldown(SOLVER_COOLDOWN_MS, `solver HTTP ${response.status}`);
    }
    throw new SolverError(`solver HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }
  try {
    const bytes = new Uint8Array(await response.arrayBuffer());
    const status = Number(response.headers.get("x-solver-status"));
    if (!Number.isFinite(status) || status < 100) throw new SolverError("solver relay response was missing a status");
    const finalUrl = decodeHeaderValue(response.headers.get("x-solver-url")) || params.url;
    const userAgent = response.headers.get("x-solver-user-agent") || null;
    const contentType = response.headers.get("x-solver-content-type") || "application/octet-stream";
    let cookies: unknown = [];
    const rawCookies = response.headers.get("x-solver-cookies");
    if (rawCookies) {
      try {
        cookies = JSON.parse(decodeHeaderValue(rawCookies));
      } catch {
        cookies = [];
      }
    }
    if (status >= 200 && status < 300) rememberClearance(finalUrl, cookies, userAgent);
    const result: SolverFetchResult = {
      url: finalUrl,
      status,
      headers: { "content-type": contentType },
      bytes,
      text: "",
      userAgent,
      cookies,
    };
    Object.defineProperty(result, "text", {
      enumerable: true,
      get() {
        return new TextDecoder("utf-8").decode(bytes);
      },
    });
    return result;
  } catch (error) {
    if (error instanceof SolverError) throw error;
    openSolverCooldown(SOLVER_COOLDOWN_MS, "solver relay read failed");
    throw new SolverError(`solver relay failed: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch a URL (manifest or media) through the solver's browser session. */
export async function solverFetch(context: SolverContext, params: SolverFetchParams): Promise<SolverFetchResult> {
  if (params.binary && !solverRelayUnsupported) {
    const relayed = await solverRelayFetch(context, params);
    if (relayed) return relayed;
  }
  const timeoutMs = Math.min(Math.max(params.timeoutMs ?? 20_000, 2_000), 60_000);
  const solution = await callSolver(
    context,
    {
      cmd: "daddylive.fetch",
      pageUrl: params.pageUrl,
      url: params.url,
      referer: params.referer,
      headers: params.headers ?? {},
      binary: !!params.binary,
      anchor: params.anchor ?? "target",
      timeoutMs,
    },
    timeoutMs + 5_000,
  );
  const status = Number(solution.status);
  if (!Number.isFinite(status) || status < 100) throw new SolverError("solver fetch response was missing a status");
  const bodyBase64 =
    typeof solution.bodyBase64 === "string"
      ? solution.bodyBase64
      : typeof solution.body === "string" && solution.encoding === "base64"
        ? solution.body
        : "";
  let bytes: Uint8Array;
  if (bodyBase64) {
    bytes = base64ToBytes(bodyBase64);
  } else if (typeof solution.body === "string") {
    bytes = new TextEncoder().encode(solution.body);
  } else if (typeof solution.text === "string") {
    bytes = new TextEncoder().encode(solution.text);
  } else {
    bytes = new Uint8Array(0);
  }
  const headers = normalizeSolverHeaders(solution.headers);
  const finalUrl = typeof solution.url === "string" && solution.url ? solution.url : params.url;
  const userAgent = typeof solution.userAgent === "string" && solution.userAgent ? solution.userAgent : null;
  if (status >= 200 && status < 300) {
    rememberClearance(finalUrl, solution.cookies, userAgent);
  }
  const result: SolverFetchResult = {
    url: finalUrl,
    status,
    headers,
    bytes,
    // Decode lazily: binary segments can be megabytes and most callers never
    // need a UTF-8 string view of them.
    text: "",
    userAgent,
    cookies: solution.cookies,
  };
  Object.defineProperty(result, "text", {
    enumerable: true,
    get() {
      return new TextDecoder("utf-8").decode(bytes);
    },
  });
  return result;
}
