// Live session resolution and storage for the DaddyLive plugin. Sessions are
// cached in memory (L1) and in D1 `settings` (L2) so isolates share them;
// expired or rejected sessions refresh from the cached embed or the player
// page again, mirroring daddylive-stream-resolver's live session behaviour.
import type { Env } from "../../env";
import {
  buildWikiPhpUrl,
  extractBloggerZdecUrl,
  extractEmbedUrl,
  extractInnerFrameUrl,
  extractWikiSportLiveId,
  htmlMayContainPlayable,
  isBloggerPlayerPage,
  isWikiSportPage,
  resolveFromHtml,
  type ResolvedStream,
} from "./decrypt";
import { htmlHeaders } from "./config";
import { directPostJson } from "./net";
import type { DaddyliveRuntime } from "./runtime";
import { needsRefresh, PLAYER_IDS, streamReferer, type PlayerServer } from "./servers";

export interface LiveSession {
  channelId: number;
  /** The plugin channel's preferred player (session storage key). */
  preferred: PlayerServer;
  /** The player that actually produced the playable URL. */
  server: PlayerServer;
  playableUrl: string;
  referer: string;
  embedUrl: string;
  mimeType: "application/x-mpegURL" | "video/webm";
  meta: Record<string, string>;
  updatedAt: number;
}

const SESSION_KEY_PREFIX = "plugin:daddylive:session:";
const REFRESH_LEAD_SEC = 45;
const SESSION_MAX_STALE_MS = 12 * 60 * 60 * 1000;

const sessionMemory = new Map<string, LiveSession>();
// Coalesce refreshes only within the same Worker request. Sharing an in-flight
// promise across requests can reference I/O from a request that has ended.
interface PendingSession {
  owner: Request;
  promise: Promise<LiveSession>;
}
const sessionInflight = new Map<string, PendingSession>();

/** Clear in-memory session caches (used by tests; D1 rows are separate). */
export function resetDaddyliveSessionCache(): void {
  sessionMemory.clear();
  sessionInflight.clear();
}

export function sessionKey(channelId: number, preferred: PlayerServer): string {
  return `${channelId}:${preferred}`;
}

function isFresh(session: LiveSession, now = Date.now()): boolean {
  if (needsRefresh(session.meta, REFRESH_LEAD_SEC, Math.floor(now / 1000))) return false;
  if (!session.meta.expiresAt && now - session.updatedAt > SESSION_MAX_STALE_MS) return false;
  return true;
}

function parseStoredSession(raw: string | null | undefined): LiveSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<LiveSession> | null;
    if (!value || typeof value !== "object") return null;
    if (typeof value.channelId !== "number" || !Number.isFinite(value.channelId)) return null;
    if (!(PLAYER_IDS as string[]).includes(value.preferred as string)) return null;
    if (!(PLAYER_IDS as string[]).includes(value.server as string)) return null;
    if (typeof value.playableUrl !== "string" || !value.playableUrl) return null;
    if (value.mimeType !== "application/x-mpegURL" && value.mimeType !== "video/webm") return null;
    if (typeof value.updatedAt !== "number") return null;
    const meta: Record<string, string> = {};
    if (value.meta && typeof value.meta === "object") {
      for (const [key, item] of Object.entries(value.meta)) {
        if (typeof item === "string") meta[key] = item;
      }
    }
    return {
      channelId: value.channelId,
      preferred: value.preferred as PlayerServer,
      server: value.server as PlayerServer,
      playableUrl: value.playableUrl,
      referer: typeof value.referer === "string" ? value.referer : "",
      embedUrl: typeof value.embedUrl === "string" ? value.embedUrl : "",
      mimeType: value.mimeType,
      meta,
      updatedAt: value.updatedAt,
    };
  } catch {
    return null;
  }
}

async function loadStoredSession(env: Env, key: string): Promise<LiveSession | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(SESSION_KEY_PREFIX + key)
      .first<{ value: string }>();
    return parseStoredSession(row?.value);
  } catch {
    return null;
  }
}

async function persistSession(env: Env, session: LiveSession): Promise<void> {
  const key = sessionKey(session.channelId, session.preferred);
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
      .bind(SESSION_KEY_PREFIX + key, JSON.stringify(session))
      .run();
  } catch (error) {
    console.warn("DaddyLive session persist failed:", error instanceof Error ? error.message : error);
  }
}

async function storeSession(runtime: DaddyliveRuntime, session: LiveSession): Promise<LiveSession> {
  sessionMemory.set(sessionKey(session.channelId, session.preferred), session);
  await persistSession(runtime.ctx.env, session);
  return session;
}

/** Return a stored session if still fresh, without touching the network. */
export async function peekFreshSession(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
): Promise<LiveSession | null> {
  const key = sessionKey(channelId, preferred);
  let session = sessionMemory.get(key) ?? null;
  if (!session) {
    session = await loadStoredSession(runtime.ctx.env, key);
    if (session) {
      if (session.channelId !== channelId || session.preferred !== preferred) return null;
      sessionMemory.set(key, session);
    }
  }
  if (!session) return null;
  return isFresh(session) ? session : null;
}

function coalesceSession(
  runtime: DaddyliveRuntime,
  key: string,
  work: () => Promise<LiveSession>,
): Promise<LiveSession> {
  const owner = runtime.ctx.request;
  const pending = sessionInflight.get(key);
  if (pending && pending.owner === owner) return pending.promise;
  const job = work().finally(() => {
    if (sessionInflight.get(key)?.promise === job) sessionInflight.delete(key);
  });
  sessionInflight.set(key, { owner, promise: job });
  return job;
}

// ---------------------------------------------------------------------------
// Page loading and HTML chain walking
// ---------------------------------------------------------------------------

function watchUrl(runtime: DaddyliveRuntime, channelId: number): string {
  return `${runtime.config.baseUrl}/watch.php?id=${channelId}`;
}

function playerPageUrl(runtime: DaddyliveRuntime, server: PlayerServer, channelId: number): string {
  return `${runtime.config.baseUrl}/${server}/stream-${channelId}.php`;
}

async function nextScriptedUrl(runtime: DaddyliveRuntime, html: string, pageUrl: string): Promise<string | null> {
  if (isWikiSportPage(pageUrl)) {
    const liveId = extractWikiSportLiveId(html);
    if (liveId) return buildWikiPhpUrl(liveId);
  }
  if (isBloggerPlayerPage(pageUrl)) {
    const target = extractBloggerZdecUrl(html);
    if (target) return target;
  }
  return null;
}

async function fetchEmbedHtmlChain(
  runtime: DaddyliveRuntime,
  embedUrl: string,
  html: string,
): Promise<{ html: string; referer: string }> {
  let current = html;
  let referer = embedUrl;
  for (let depth = 0; depth < 6; depth++) {
    if (htmlMayContainPlayable(current)) return { html: current, referer };
    const frame = extractInnerFrameUrl(current, referer);
    if (frame) {
      const page = await runtime.net.getText(frame, htmlHeaders(referer));
      current = page.text;
      referer = frame;
      continue;
    }
    const scripted = await nextScriptedUrl(runtime, current, referer);
    if (!scripted || scripted === referer) break;
    const page = await runtime.net.getText(scripted, htmlHeaders(referer));
    current = page.text;
    referer = page.url || scripted;
  }
  return { html: current, referer };
}

async function loadPlayableHtml(
  runtime: DaddyliveRuntime,
  channelId: number,
  server: PlayerServer,
  knownEmbedUrl?: string,
): Promise<{ html: string; embedUrl: string; playerUrl: string }> {
  const pageUrl = playerPageUrl(runtime, server, channelId);
  let embedUrl = knownEmbedUrl;
  if (!embedUrl) {
    const page = await runtime.net.getText(pageUrl, htmlHeaders(watchUrl(runtime, channelId)));
    embedUrl = extractEmbedUrl(page.text) ?? undefined;
    if (!embedUrl) throw new Error(`no embed iframe on ${server} page`);
  }
  const embedPage = await runtime.net.getText(embedUrl, htmlHeaders(pageUrl));
  const { html, referer } = await fetchEmbedHtmlChain(runtime, embedUrl, embedPage.text);
  return { html, embedUrl: referer, playerUrl: pageUrl };
}

export async function resolveLive(
  runtime: DaddyliveRuntime,
  channelId: number,
  server: PlayerServer,
): Promise<ResolvedStream> {
  const { html, embedUrl, playerUrl } = await loadPlayableHtml(runtime, channelId, server);
  return await resolveFromHtml(html, { channelId, server, embedUrl, playerUrl }, runtime.net);
}

export async function resolveFromCachedEmbed(
  runtime: DaddyliveRuntime,
  channelId: number,
  server: PlayerServer,
  embedUrl: string,
): Promise<ResolvedStream> {
  const loaded = await loadPlayableHtml(runtime, channelId, server, embedUrl);
  return await resolveFromHtml(
    loaded.html,
    { channelId, server, embedUrl: loaded.embedUrl, playerUrl: loaded.playerUrl },
    runtime.net,
  );
}

// ---------------------------------------------------------------------------
// Session construction / refresh
// ---------------------------------------------------------------------------

function pathMeta(playableUrl: string, embedUrl: string): Record<string, string> {
  const meta: Record<string, string> = {};
  const embedId = embedUrl.match(/\/e\/([a-z0-9]+)/i)?.[1];
  if (embedId) meta.embedId = embedId;
  try {
    const url = new URL(playableUrl);
    const hlsId = url.pathname.match(/\/hls\/([a-z0-9]+)\.m3u8/i)?.[1];
    if (hlsId) meta.hlsId = hlsId;
    const premiumId = url.pathname.match(/\/premium(\d+)\//i)?.[1];
    if (premiumId) meta.premiumId = premiumId;
    const expires = url.searchParams.get("e");
    if (expires) meta.expiresAt = expires;
  } catch {
    return meta;
  }
  return meta;
}

function fromResolved(resolved: ResolvedStream, preferred: PlayerServer): LiveSession {
  const token = resolved.playableUrl.match(/[?&]token=([^&]+)/)?.[1];
  const meta = { ...resolved.meta, ...pathMeta(resolved.playableUrl, resolved.embedUrl) };
  if (resolved.playerUrl) meta.playerUrl = resolved.playerUrl;
  if (token) meta.token = decodeURIComponent(token);
  // Matchora's edge accepts requests referred by its own embed origin; the
  // generic "plus" player profile points at ehgembxe.cfd, which the edge
  // rejects with HTTP 403.
  const referer =
    resolved.meta.family === "matchora"
      ? resolved.embedUrl
      : streamReferer(resolved.server, resolved.embedUrl);
  return {
    channelId: resolved.channelId,
    preferred,
    server: resolved.server,
    playableUrl: resolved.playableUrl,
    referer,
    embedUrl: resolved.embedUrl,
    mimeType: resolved.mimeType,
    meta,
    updatedAt: Date.now(),
  };
}

async function refreshWideiptv(runtime: DaddyliveRuntime, session: LiveSession): Promise<LiveSession | null> {
  const slug = session.meta.slug;
  const token = session.meta.token;
  if (!slug || !token) return null;
  try {
    const data = await directPostJson<{ success?: boolean; token?: string; expires_in?: number }>(
      "https://wideiptv.top/api/refresh_token.php",
      { channel: slug, current_token: token },
      { referer: session.embedUrl || "https://wideiptv.top/" },
      runtime.ctx.allowPrivate,
    );
    if (!data.success || !data.token) return null;
    const playableUrl = session.playableUrl.replace(/([?&]token=)[^&]+/, `$1${data.token}`);
    const expiresAt =
      typeof data.expires_in === "number"
        ? String(Math.floor(Date.now() / 1000) + data.expires_in)
        : session.meta.expiresAt;
    return {
      ...session,
      playableUrl,
      meta: {
        ...session.meta,
        ...pathMeta(playableUrl, session.embedUrl),
        token: data.token,
        ...(expiresAt ? { expiresAt } : {}),
        ...(data.expires_in != null ? { refreshMs: String(data.expires_in * 1000) } : {}),
      },
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

async function resolveForServer(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
  server: PlayerServer,
  existing: LiveSession | null,
): Promise<LiveSession> {
  if (existing && existing.server === server && existing.embedUrl) {
    try {
      const resolved = await resolveFromCachedEmbed(runtime, channelId, server, existing.embedUrl);
      return await storeSession(runtime, fromResolved(resolved, preferred));
    } catch {
      // fall through to a full player-page resolve
    }
  }
  const resolved = await resolveLive(runtime, channelId, server);
  return await storeSession(runtime, fromResolved(resolved, preferred));
}

async function refreshExisting(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
  existing: LiveSession | null,
  allowCascade: boolean,
): Promise<LiveSession> {
  if (existing?.meta.family === "wideiptv") {
    const refreshed = await refreshWideiptv(runtime, existing);
    if (refreshed && isFresh(refreshed)) {
      return await storeSession(runtime, refreshed);
    }
  }

  const candidates: PlayerServer[] = [];
  const push = (server: PlayerServer) => {
    if (!candidates.includes(server)) candidates.push(server);
  };
  if (existing) push(existing.server);
  if (allowCascade) {
    for (const server of PLAYER_IDS) push(server);
  } else if (!existing) {
    push(preferred);
  }

  let lastError: unknown = null;
  for (const server of candidates) {
    try {
      return await resolveForServer(runtime, channelId, preferred, server, existing);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Failed to resolve stream");
}

/** Refresh an existing session using only its own server (no cascade). */
export async function forceRefreshSingle(runtime: DaddyliveRuntime, session: LiveSession): Promise<LiveSession> {
  const { channelId, preferred } = session;
  const key = sessionKey(channelId, preferred);
  const work = async () => {
    const fresh = sessionMemory.get(key);
    const current = fresh && fresh.updatedAt >= session.updatedAt ? fresh : session;
    return await refreshExisting(runtime, channelId, preferred, current, false);
  };
  return await coalesceSession(runtime, key, work);
}

/** Get a fresh session for /r/ child requests, refreshing only its own server. */
export async function ensureSessionSingle(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
): Promise<LiveSession> {
  const fresh = await peekFreshSession(runtime, channelId, preferred);
  if (fresh) return fresh;
  const key = sessionKey(channelId, preferred);
  return await coalesceSession(runtime, key, async () => {
    const again = await peekFreshSession(runtime, channelId, preferred);
    if (again) return again;
    const existing = sessionMemory.get(key) ?? (await loadStoredSession(runtime.ctx.env, key));
    try {
      return await refreshExisting(runtime, channelId, preferred, existing, false);
    } catch (error) {
      // The session's own player is no longer usable (expired signed URL,
      // removed player server, ...). Fall back through the other player
      // servers instead of failing the child segment/playlist request.
      return await refreshExisting(runtime, channelId, preferred, existing, true);
    }
  });
}

/** Store a session under its preferred key (used to restore a cached fallback). */
export async function restoreSession(runtime: DaddyliveRuntime, session: LiveSession): Promise<void> {
  await storeSession(runtime, session);
}

/**
 * Drop a cached session from memory and D1 so the next request re-resolves it.
 * Used when an upstream expires a stream URL early (404) or keeps answering
 * with empty/stub media segments.
 */
export async function invalidateSession(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
): Promise<void> {
  const key = sessionKey(channelId, preferred);
  sessionMemory.delete(key);
  sessionInflight.delete(key);
  try {
    await runtime.ctx.env.DB.prepare("DELETE FROM settings WHERE key = ?")
      .bind(SESSION_KEY_PREFIX + key)
      .run();
  } catch {
    /* best effort */
  }
}

/** Force a fresh resolution for one specific player server (primary cascade). */
export async function forceResolveForServer(
  runtime: DaddyliveRuntime,
  channelId: number,
  preferred: PlayerServer,
  server: PlayerServer,
): Promise<LiveSession> {
  const key = sessionKey(channelId, preferred);
  return await coalesceSession(runtime, key, async () => {
    const existing = sessionMemory.get(key) ?? (await loadStoredSession(runtime.ctx.env, key));
    const usable = existing && existing.server === server ? existing : null;
    return await resolveForServer(runtime, channelId, preferred, server, usable);
  });
}
