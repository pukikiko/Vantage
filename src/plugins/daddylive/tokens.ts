// URL preparation helpers for DaddyLive playlists: dembed playlist tokens,
// cache busting and token swapping.
import { USER_AGENT } from "./config";
import type { DaddyliveRuntime } from "./runtime";
import type { LiveSession } from "./session";

interface TokenEntry {
  value: string;
  renewAt: number;
  expiresAt: number;
  inflight: Promise<string | null> | null;
}

const tokens = new Map<string, TokenEntry>();
const blockedUntil = new Map<string, number>();

/** Clear in-memory dembed token caches (used by tests). */
export function resetDaddyliveTokenCache(): void {
  tokens.clear();
  blockedUntil.clear();
}

function keyOf(edge: string, slug: string): string {
  return `${edge}|${slug}`;
}

function trackInflight(entry: TokenEntry, promise: Promise<string | null>): Promise<string | null> {
  entry.inflight = promise;
  promise
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (entry.inflight === promise) entry.inflight = null;
    });
  return promise;
}

async function mint(runtime: DaddyliveRuntime, edge: string, slug: string, referer: string): Promise<string | null> {
  const key = keyOf(edge, slug);
  const blocked = blockedUntil.get(key);
  if (blocked && Date.now() < blocked) return null;

  let origin: string;
  try {
    origin = new URL(referer).origin;
  } catch {
    return null;
  }

  try {
    const data = await runtime.net.getJson<{ token?: string; ttl?: number }>(
      `${edge}/api/playlist-token?slug=${encodeURIComponent(slug)}`,
      { "User-Agent": USER_AGENT, Origin: origin, Referer: referer },
      4_000,
    );
    if (!data.token) {
      blockedUntil.set(key, Date.now() + 5 * 60 * 1000);
      return null;
    }
    blockedUntil.delete(key);
    const ttl = Math.max(20, Number(data.ttl) || 120);
    const now = Date.now();
    tokens.set(key, {
      value: data.token,
      renewAt: now + ttl * 500,
      expiresAt: now + ttl * 1000 - 2000,
      inflight: null,
    });
    return data.token;
  } catch {
    blockedUntil.set(key, Date.now() + 5 * 60 * 1000);
    return null;
  }
}

/**
 * Cached playlist token for a dembed edge: serve until expiry, renew in the
 * background from halfway through the TTL. Null when minting fails (Turnstile
 * or upstream error).
 */
export async function dembedPlaylistToken(
  runtime: DaddyliveRuntime,
  edge: string,
  slug: string,
  referer: string,
): Promise<string | null> {
  const key = keyOf(edge, slug);
  const cur = tokens.get(key);
  const now = Date.now();
  if (cur && now < cur.expiresAt) {
    if (now >= cur.renewAt && !cur.inflight) {
      trackInflight(cur, mint(runtime, edge, slug, referer).catch(() => null));
    }
    return cur.value;
  }
  if (cur?.inflight) return cur.inflight;
  const promise = mint(runtime, edge, slug, referer).catch(() => null);
  if (cur) trackInflight(cur, promise);
  return promise;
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
