// URL preparation helpers for DaddyLive playlists: dembed playlist tokens,
// cache busting and token swapping. When the direct token endpoint is blocked
// (Cloudflare Turnstile), the optional browser solver is used as a fallback.
import { PluginUpstreamError } from "../kit";
import { USER_AGENT } from "./config";
import type { DaddyliveRuntime } from "./runtime";
import { rememberClearance, resetSolverCache, solveDembedToken, solverEndpoint } from "./solver";
import type { LiveSession } from "./session";

export interface DembedTokenAccess {
  token: string;
  ttlSec: number;
  segmentKey: string | null;
  cookie: string;
  userAgent: string | null;
  source: "direct" | "solver";
}

export interface DembedAccessResult {
  access: DembedTokenAccess | null;
  error: string | null;
}

interface TokenEntry {
  access: DembedTokenAccess;
  renewAt: number;
  expiresAt: number;
}

const tokens = new Map<string, TokenEntry>();
const inflight = new Map<string, Promise<DembedAccessResult>>();
const directBlockedUntil = new Map<string, number>();
const failureUntil = new Map<string, number>();
const failureMessage = new Map<string, string>();

const DIRECT_BLOCK_MS = 5 * 60 * 1000;
const NO_SOLVER_FAILURE_MS = 5 * 60 * 1000;
const SOLVER_FAILURE_MS = 30 * 1000;

/** Clear in-memory dembed token/solver caches (used by tests). */
export function resetDaddyliveTokenCache(): void {
  tokens.clear();
  inflight.clear();
  directBlockedUntil.clear();
  failureUntil.clear();
  failureMessage.clear();
  resetSolverCache();
}

function keyOf(edge: string, slug: string): string {
  return `${edge}|${slug}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "solver request failed";
}

function directFailureReason(error: unknown): string {
  if (error instanceof PluginUpstreamError) {
    if (error.status != null) return `HTTP ${error.status}`;
    return error.message.slice(0, 160);
  }
  if (error instanceof Error && error.message) return error.message.slice(0, 160);
  return "direct token request failed";
}

function storeSuccess(key: string, access: DembedTokenAccess): void {
  const now = Date.now();
  tokens.set(key, {
    access,
    renewAt: now + access.ttlSec * 500,
    expiresAt: now + access.ttlSec * 1000 - 2000,
  });
  failureUntil.delete(key);
  failureMessage.delete(key);
}

function rememberFailure(key: string, message: string, ttlMs: number): DembedAccessResult {
  failureUntil.set(key, Date.now() + ttlMs);
  failureMessage.set(key, message);
  return { access: null, error: message };
}

async function mintDirect(
  runtime: DaddyliveRuntime,
  edge: string,
  slug: string,
  referer: string,
): Promise<{ access: DembedTokenAccess } | { error: string }> {
  let origin: string;
  try {
    origin = new URL(referer).origin;
  } catch {
    return { error: "invalid embed referer" };
  }
  try {
    const result = await runtime.ctx.fetch(`${edge}/api/playlist-token?slug=${encodeURIComponent(slug)}`, {
      headers: { "user-agent": USER_AGENT, origin, referer },
      timeoutMs: 4_000,
    });
    const text = result.response.text();
    let data: { token?: unknown; ttl?: unknown; k?: unknown };
    try {
      data = JSON.parse(text) as typeof data;
    } catch {
      return { error: "dembed token endpoint returned invalid JSON" };
    }
    if (typeof data.token !== "string" || !data.token.trim()) {
      return { error: "dembed token response had no token" };
    }
    const ttlSec = Math.max(20, Number(data.ttl) || 120);
    return {
      access: {
        token: data.token.trim(),
        ttlSec,
        segmentKey: typeof data.k === "string" && data.k.trim() ? data.k.trim() : null,
        cookie: "",
        userAgent: null,
        source: "direct",
      },
    };
  } catch (error) {
    return { error: directFailureReason(error) };
  }
}

async function mint(
  runtime: DaddyliveRuntime,
  key: string,
  edge: string,
  slug: string,
  referer: string,
  pageUrl?: string,
): Promise<DembedAccessResult> {
  const blockedUntil = failureUntil.get(key);
  if (blockedUntil && Date.now() < blockedUntil) {
    return {
      access: null,
      error: failureMessage.get(key) ?? "dembed token required (Turnstile verification required)",
    };
  }

  const directBlocked = directBlockedUntil.get(key);
  if (!directBlocked || Date.now() >= directBlocked) {
    const direct = await mintDirect(runtime, edge, slug, referer);
    if ("access" in direct) {
      storeSuccess(key, direct.access);
      return { access: direct.access, error: null };
    }
    directBlockedUntil.set(key, Date.now() + DIRECT_BLOCK_MS);
  }

  if (!solverEndpoint(runtime.ctx.env, runtime.ctx.allowPrivate)) {
    return rememberFailure(key, "dembed token required (Turnstile verification required)", NO_SOLVER_FAILURE_MS);
  }

  try {
    const solved = await solveDembedToken(runtime.ctx, {
      pageUrl: pageUrl || referer,
      edge,
      slug,
      referer,
    });
    const access: DembedTokenAccess = {
      token: solved.token,
      ttlSec: solved.ttlSec,
      segmentKey: solved.segmentKey,
      cookie: solved.cookieHeader,
      userAgent: solved.userAgent,
      source: "solver",
    };
    if (solved.cookieHeader || solved.userAgent) {
      rememberClearance(edge, solved.cookieHeader, solved.userAgent);
    }
    storeSuccess(key, access);
    return { access, error: null };
  } catch (error) {
    const message = `dembed token solver failed (${errorMessage(error)})`.slice(0, 300);
    console.warn(`DaddyLive token solver failed for ${slug}: ${message}`);
    return rememberFailure(key, message, SOLVER_FAILURE_MS);
  }
}

function runMint(
  runtime: DaddyliveRuntime,
  key: string,
  edge: string,
  slug: string,
  referer: string,
  pageUrl?: string,
): Promise<DembedAccessResult> {
  const pending = inflight.get(key);
  if (pending) return pending;
  let promise: Promise<DembedAccessResult>;
  promise = mint(runtime, key, edge, slug, referer, pageUrl).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

/**
 * Cached token + metadata for a dembed edge: serve until expiry, renew in the
 * background from halfway through the TTL. Falls back to the browser solver
 * when the direct mint is gated by Turnstile.
 */
export async function dembedPlaylistAccess(
  runtime: DaddyliveRuntime,
  edge: string,
  slug: string,
  referer: string,
  pageUrl?: string,
): Promise<DembedAccessResult> {
  const key = keyOf(edge, slug);
  const now = Date.now();
  const cur = tokens.get(key);
  if (cur && now < cur.expiresAt) {
    if (now >= cur.renewAt && !inflight.has(key)) {
      void runMint(runtime, key, edge, slug, referer, pageUrl).catch(() => undefined);
    }
    return { access: cur.access, error: null };
  }
  return await runMint(runtime, key, edge, slug, referer, pageUrl);
}

/** Cached playlist token string, or null when minting fails. */
export async function dembedPlaylistToken(
  runtime: DaddyliveRuntime,
  edge: string,
  slug: string,
  referer: string,
): Promise<string | null> {
  const result = await dembedPlaylistAccess(runtime, edge, slug, referer);
  return result.access?.token ?? null;
}

export function invalidateDembedToken(edge: string, slug: string): void {
  tokens.delete(keyOf(edge, slug));
}

/** Rebuild a playlist URL with a fresh cache-buster and minted token (`t=`). */
export function withDembedParams(target: string, token: string | null): string {
  const url = new URL(target);
  url.searchParams.delete("t");
  url.searchParams.delete("_");
  if (token) url.searchParams.set("t", token);
  url.searchParams.set("_", String(Date.now()));
  return url.href;
}

export function bustPlaylistUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("_", String(Date.now()));
  return parsed.href;
}

export function swapToken(session: LiveSession, url: string): string {
  const token = session.meta.token;
  if (!token || !/[?&]token=/.test(url)) return url;
  return url.replace(/([?&]token=)[^&]+/, `$1${token}`);
}

export function dembedOf(session: LiveSession): { edge: string; slug: string } | null {
  if (session.meta.family !== "dembed" || !session.meta.edge || !session.meta.slug) return null;
  return { edge: session.meta.edge, slug: session.meta.slug };
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}
