// Player stream relay for DaddyLive plugin channels.
import { attemptFromResult, formatAttempts, type EgressAttempt } from "../../egress";
import { MAX_MANIFEST_BYTES } from "../../env";
import { rewriteManifest } from "../../hls";
import { checkHttpUrl } from "../../http";
import type { RegionId } from "../../regions";
import { pluginProxyHeaders, pluginTextResponse } from "../kit";
import { readAheadLimitFor, readAheadStream } from "../../streamBuffer";
import type { PluginStreamContext } from "../types";
import { USER_AGENT } from "./config";
import { decryptPremiumPlaylist } from "./premium";
import type { DaddyliveRuntime } from "./runtime";
import { createRuntime } from "./runtime";
import {
  DEFAULT_SERVER,
  isPlayerServer,
  playerLabel,
  upstreamRuleFor,
  type PlayerServer,
} from "./servers";
import {
  ensureSessionSingle,
  forceRefreshSingle,
  forceResolveForServer,
  invalidateSession,
  peekFreshSession,
  type LiveSession,
} from "./session";
import { isSolverFetchRequired, markSolverFetchRequired, solverEndpoint, solverFetch } from "./solver";
import {
  bustPlaylistUrl,
  dembedOf,
  dembedPlaylistAccess,
  invalidateDembedToken,
  isDembedTokenCoolingDown,
  refreshTokenMintCooldown,
  sameOrigin,
  swapToken,
  withDembedParams,
} from "./tokens";
import { unwrapWebpMpegTs } from "./unwrap";

const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
// Live segments are fetched with bounded retries and a per-read stall timer so
// a stalled origin/CDN connection surfaces as a retry instead of pinning the
// player in a buffering state forever.
const MAX_REGION_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 250;
const MEDIA_IDLE_TIMEOUT_MS = 12_000;
const MEDIA_TOTAL_TIMEOUT_MS = 35_000;
const MANIFEST_IDLE_TIMEOUT_MS = 8_000;
const MANIFEST_TOTAL_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
// A first tune may cascade through several players. Bound the total work so a
// slow solver or dead player host can't hold the request open for minutes.
const PRIMARY_BUDGET_MS = 45_000;

interface ChannelLocator {
  channelId: number;
  server: PlayerServer;
}

function parseLocator(ctx: PluginStreamContext): ChannelLocator | null {
  const segments = ctx.locator.segments;
  if (segments.length !== 2 || segments[0] !== "channel") return null;
  const rawId = segments[1]!;
  if (!/^\d+$/.test(rawId)) return null;
  const channelId = Number(rawId);
  if (!Number.isFinite(channelId) || channelId < 1) return null;
  const serverRaw = ctx.locator.params.get("server");
  if (serverRaw !== null && serverRaw !== "" && !isPlayerServer(serverRaw)) return null;
  return { channelId, server: isPlayerServer(serverRaw) ? serverRaw : DEFAULT_SERVER };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Stream relay failed";
}

function reportPlayerError(server: PlayerServer, error: unknown): void {
  const detail =
    error instanceof Error ? `${error.name}: ${error.message} | ${(error.stack ?? "").slice(0, 500)}` : String(error);
  console.warn(`DaddyLive player ${server} attempt failed: ${detail.slice(0, 900)}`);
}

function resolveErrorMessage(error: unknown, server: PlayerServer): string {
  const msg = errorMessage(error);
  if (server === "cast" && msg.includes("403")) {
    return "cast embed blocked by CDN (HTTP 403)";
  }
  if (msg.startsWith("fetch failed (HTTP ")) {
    return msg.replace(/^fetch failed \(HTTP (\d+)\): https?:\/\/[^\s]+/, "upstream fetch failed (HTTP $1)");
  }
  return msg;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function handleDaddyliveStream(ctx: PluginStreamContext): Promise<Response> {
  const locator = parseLocator(ctx);
  if (!locator) return pluginTextResponse("Not found", 404);
  const runtime = createRuntime(ctx);
  try {
    if (ctx.kind === "resource") {
      if (!ctx.resource) return pluginTextResponse("Missing relay target", 400);
      const session = await ensureSessionSingle(runtime, locator.channelId, locator.server);
      return await proxyWithSession(runtime, session, ctx.resource.targetUrl);
    }
    await refreshTokenMintCooldown(ctx.env).catch(() => undefined);
    return await handlePrimary(runtime, locator);
  } catch (error) {
    console.error("DaddyLive plugin error:", error);
    return pluginTextResponse(errorMessage(error).slice(0, 300) || "Stream relay failed", 502);
  }
}

// After the preferred player, try distinct embed families before the dembed
// duplicates (stream / watch / hub all resolve to the same Turnstile-gated
// dembed edge, so they rarely add anything once one of them failed).
const FALLBACK_ORDER: PlayerServer[] = ["cast", "plus", "casting", "player", "stream", "watch", "hub"];
const DEMBED_SERVERS = new Set<PlayerServer>(["stream", "watch", "hub"]);

interface PlayerFailure {
  server: PlayerServer;
  error: string;
}

function formatPlayerFailures(channelId: number, failures: PlayerFailure[]): string {
  if (failures.length === 0) return `All DaddyLive players failed for channel ${channelId}`;
  const grouped = new Map<string, PlayerServer[]>();
  for (const failure of failures) {
    const key = failure.error.slice(0, 140) || "failed";
    const players = grouped.get(key);
    if (players) players.push(failure.server);
    else grouped.set(key, [failure.server]);
  }
  const parts: string[] = [];
  for (const [error, servers] of grouped) {
    parts.push(`${servers.map((server) => `${playerLabel(server)} (${server})`).join(", ")}: ${error}`);
  }
  return `No DaddyLive player could start channel ${channelId}. ${parts.join("; ")}`.slice(0, 900);
}

async function handlePrimary(runtime: DaddyliveRuntime, locator: ChannelLocator): Promise<Response> {
  const { channelId, server: preferred } = locator;
  const tried = new Set<PlayerServer>();
  const failures: PlayerFailure[] = [];
  const deadline = Date.now() + PRIMARY_BUDGET_MS;

  // When a cached session is known to work, reuse it first. If it belongs to
  // the dembed family while token minting is cooling down, demote it below the
  // non-dembed fallbacks so playback doesn't wait on a doomed solve.
  const current = await peekFreshSession(runtime, channelId, preferred).catch(() => null);
  if (current) {
    tried.add(current.server);
    const currentIsDembed = current.meta.family === "dembed" || DEMBED_SERVERS.has(current.server);
    if (!(currentIsDembed && isDembedTokenCoolingDown())) {
      try {
        const response = await proxyWithSession(runtime, current, null, deadline);
        if (response.status < 400) return response;
        failures.push({ server: current.server, error: await readErrorText(response) });
      } catch (error) {
        reportPlayerError(current.server, error);
        failures.push({ server: current.server, error: resolveErrorMessage(error, current.server) });
      }
    } else {
      failures.push({
        server: current.server,
        error: "dembed token solver cooling down after a recent failure",
      });
    }
  }

  const fallback = FALLBACK_ORDER.filter((item) => item !== preferred);
  const ordered: PlayerServer[] =
    isDembedTokenCoolingDown() && DEMBED_SERVERS.has(preferred)
      ? [
          ...fallback.filter((item) => !DEMBED_SERVERS.has(item)),
          preferred,
          ...fallback.filter((item) => DEMBED_SERVERS.has(item)),
        ]
      : [preferred, ...fallback];
  for (const server of ordered) {
    if (tried.has(server)) continue;
    if (Date.now() >= deadline) break;
    tried.add(server);
    let session: LiveSession;
    try {
      session = await forceResolveForServer(runtime, channelId, preferred, server);
    } catch (error) {
      reportPlayerError(server, error);
      failures.push({ server, error: resolveErrorMessage(error, server) });
      continue;
    }
    try {
      const response = await proxyWithSession(runtime, session, null, deadline);
      if (response.status < 400) return response;
      failures.push({ server, error: await readErrorText(response) });
    } catch (error) {
      reportPlayerError(server, error);
      failures.push({ server, error: resolveErrorMessage(error, server) });
    }
  }

  return pluginTextResponse(formatPlayerFailures(channelId, failures), 502);
}

async function readErrorText(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text && response.status >= 400 ? text.slice(0, 240) : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Proxy pipeline
// ---------------------------------------------------------------------------

async function proxyWithSession(
  runtime: DaddyliveRuntime,
  session: LiveSession,
  childUrl: string | null,
  deadline?: number,
): Promise<Response> {
  const primary = childUrl === null;
  let current = session;
  let target = primary ? current.playableUrl : swapToken(current, childUrl!);
  let authRetried = false;
  let staleRetried = false;

  for (;;) {
    if (primary && current.mimeType !== "application/x-mpegURL" && !/\.m3u8(\?|$)/i.test(target)) {
      return await serveDirect(runtime, current, target);
    }

    const result = await fetchResource(runtime, current, target, primary);
    if (result.kind === "auth" || result.kind === "stale") {
      if (authRetried) {
        if (result.kind === "stale") await invalidateSession(runtime, current.channelId, current.preferred);
        return pluginTextResponse(result.message, 502);
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        if (result.kind === "stale") await invalidateSession(runtime, current.channelId, current.preferred);
        return pluginTextResponse(result.message, 502);
      }
      authRetried = true;
      if (result.kind === "stale") staleRetried = true;
      const dembed = dembedOf(current);
      if (dembed) invalidateDembedToken(dembed.edge, dembed.slug);
      let refreshed: LiveSession;
      try {
        refreshed = await forceRefreshSingle(runtime, current);
      } catch (error) {
        if (result.kind === "stale") await invalidateSession(runtime, current.channelId, current.preferred);
        return pluginTextResponse(`Session refresh failed: ${errorMessage(error)}`, 502);
      }
      current = refreshed;
      target = primary ? current.playableUrl : swapToken(current, childUrl!);
      continue;
    }
    if (result.kind === "error") {
      if (staleRetried) await invalidateSession(runtime, current.channelId, current.preferred);
      return pluginTextResponse(result.message, 502);
    }
    return await buildResourceResponse(runtime, result);
  }
}

type ResourceResult =
  | {
      kind: "manifest";
      text: string;
      finalUrl: string;
      region: RegionId;
      colo: string;
      durationMs: number;
    }
  | {
      kind: "media";
      bytes: Uint8Array;
      contentType: string;
      region: RegionId;
      colo: string;
      durationMs: number;
      streamKind: string;
    }
  | { kind: "auth"; message: string }
  | { kind: "stale"; message: string }
  | { kind: "error"; message: string };

/**
 * Tiny MPEG-TS payloads are usually just PAT/PMT packets (for example 376
 * bytes = two 188-byte packets) with no audio/video. Cached stream URLs can
 * start serving these when they go stale; handing them to the player leaves it
 * buffering forever, so treat them as a stale-session signal instead.
 */
function isStubMedia(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return true;
  if (bytes[0] === 0x47 && bytes.byteLength < 188 * 3) return true;
  return false;
}

/**
 * Detect media playlists that cannot play: no segments, or only zero-duration
 * fragments (for example a broken tiestep stream serving 0.000s EXTINF entries
 * with discontinuity tags for every segment). Handing these to a player makes
 * it sit in buffering forever, so treat them as a stale/broken source.
 */
function manifestDegeneracy(text: string): string | null {
  if (/#EXT-X-STREAM-INF/i.test(text)) return null;
  let durations = 0;
  let maxDuration = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("#EXTINF:")) continue;
    const value = Number.parseFloat(line.slice("#EXTINF:".length));
    if (Number.isFinite(value)) {
      durations++;
      if (value > maxDuration) maxDuration = value;
    }
  }
  if (durations === 0) return "Upstream playlist has no playable segments";
  if (maxDuration <= 0.05) return "Upstream playlist only contains zero-duration segments";
  return null;
}

function upstreamHeaders(session: LiveSession, target: string): Record<string, string> {
  const rule = upstreamRuleFor(target);
  const headers: Record<string, string> = {
    "user-agent": USER_AGENT,
    accept: "*/*",
    "accept-encoding": "identity",
  };
  if (rule.refererMode === "omit") return headers;
  const referer = rule.forceReferer ?? session.referer;
  if (rule.refererMode === "required") {
    if (referer) {
      headers.referer = referer;
      const origin = originOf(referer);
      if (origin) headers.origin = origin;
    }
    return headers;
  }
  if (session.referer) {
    headers.referer = session.referer;
    const origin = originOf(session.referer);
    if (origin) headers.origin = origin;
  }
  return headers;
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

interface PreparedPlaylist {
  url: string;
  segmentKey: string | null;
}

async function preparePlaylistTarget(
  runtime: DaddyliveRuntime,
  session: LiveSession,
  target: string,
): Promise<PreparedPlaylist> {
  const dembed = dembedOf(session);
  if (dembed && sameOrigin(target, dembed.edge)) {
    const result = await dembedPlaylistAccess(
      runtime,
      dembed.edge,
      dembed.slug,
      session.referer,
      session.meta.playerUrl || session.embedUrl || session.referer,
    );
    if (!result.access) {
      throw new Error(result.error ?? "dembed token required (Turnstile verification required)");
    }
    return { url: withDembedParams(target, result.access.token), segmentKey: result.access.segmentKey };
  }
  return { url: bustPlaylistUrl(target), segmentKey: null };
}

function isManifestText(text: string): boolean {
  return text.replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U");
}

function isManifestBytes(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 64)).replace(/^\uFEFF/, "").trimStart();
  return head.startsWith("#EXTM3U");
}

function looksLikeHtmlBytes(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8").decode(bytes.subarray(0, 512)).replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<?xml");
}

function mediaLineCount(playlist: string): number {
  let count = 0;
  for (const line of playlist.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#")) count++;
  }
  return count;
}

class SegmentReadError extends Error {
  partial: Uint8Array;
  retryable: boolean;

  constructor(message: string, partial: Uint8Array, retryable: boolean) {
    super(message);
    this.name = "SegmentReadError";
    this.partial = partial;
    this.retryable = retryable;
  }
}

function concatChunkList(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function combineBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  if (b.byteLength === 0) return a;
  const merged = new Uint8Array(a.byteLength + b.byteLength);
  merged.set(a, 0);
  merged.set(b, a.byteLength);
  return merged;
}

function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    reader.read(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Upstream stalled for ${Math.max(1, Math.round(timeoutMs / 1000))}s`)),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function readBytesWithLimit(
  response: Response,
  limit: number,
  options: { idleTimeoutMs?: number; totalTimeoutMs?: number } = {},
): Promise<Uint8Array> {
  const idleTimeoutMs = options.idleTimeoutMs ?? MANIFEST_IDLE_TIMEOUT_MS;
  const totalTimeoutMs = options.totalTimeoutMs ?? MANIFEST_TOTAL_TIMEOUT_MS;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new SegmentReadError(
      `Upstream response is larger than ${Math.round(limit / 1024)} KB`,
      new Uint8Array(0),
      false,
    );
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;
  const deadline = Date.now() + totalTimeoutMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        timedOut = true;
        throw new Error(`Upstream download exceeded ${Math.round(totalTimeoutMs / 1000)}s`);
      }
      const { value, done } = await readChunkWithTimeout(reader, Math.min(idleTimeoutMs, remaining));
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new SegmentReadError(
          `Upstream response is larger than ${Math.round(limit / 1024)} KB`,
          new Uint8Array(0),
          false,
        );
      }
      chunks.push(value);
    }
  } catch (error) {
    const message = errorMessage(error);
    const partial = concatChunkList(chunks, total);
    if (!(error instanceof SegmentReadError)) {
      await reader.cancel().catch(() => undefined);
    }
    throw new SegmentReadError(timedOut ? message : message, partial, !(error instanceof SegmentReadError) || error.retryable);
  }
  return concatChunkList(chunks, total);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchResourceViaSolver(
  runtime: DaddyliveRuntime,
  session: LiveSession,
  target: string,
  playlistMode: boolean,
): Promise<ResourceResult | null> {
  const ctx = runtime.ctx;
  if (!solverEndpoint(ctx.env, ctx.allowPrivate)) return null;
  const dembed = dembedOf(session);
  const pageUrl = session.meta.playerUrl || session.embedUrl || session.referer || (dembed ? dembed.edge : "");
  if (!pageUrl) return null;

  let fetchUrl = target;
  let segmentKey: string | null = null;
  if (playlistMode) {
    try {
      const prepared = await preparePlaylistTarget(runtime, session, target);
      fetchUrl = prepared.url;
      segmentKey = prepared.segmentKey;
    } catch (error) {
      return { kind: "error", message: errorMessage(error) };
    }
  }
  const allowed = checkHttpUrl(fetchUrl, ctx.allowPrivate);
  if (!allowed.ok || !allowed.url) {
    return { kind: "error", message: `Stream URL is not allowed: ${allowed.error ?? "invalid URL"}` };
  }
  fetchUrl = allowed.url.toString();

  const startedAt = Date.now();
  try {
    const solved = await solverFetch(ctx, {
      pageUrl,
      url: fetchUrl,
      referer: session.referer || pageUrl,
      headers: upstreamHeaders(session, fetchUrl),
      binary: !playlistMode,
      // Stream hosts are fetched cross-origin from the embed page by the
      // player itself (dembed edges require the embed Origin).
      anchor: "referer",
      timeoutMs: FETCH_TIMEOUT_MS,
    });
    const durationMs = Date.now() - startedAt;
    if (solved.status < 200 || solved.status >= 300) {
      if (solved.status === 401 || solved.status === 403 || (playlistMode && solved.status === 404)) {
        return { kind: "auth", message: `Upstream rejected the stream (HTTP ${solved.status})` };
      }
      return { kind: "error", message: `Upstream request failed via solver (HTTP ${solved.status})` };
    }
    if (playlistMode) {
      let text = solved.text;
      if (!isManifestText(text)) return { kind: "error", message: "Solver fetch returned a non-HLS response" };
      if (segmentKey) {
        try {
          text = await decryptPremiumPlaylist(text, segmentKey);
        } catch {
          /* keep the original playlist */
        }
      }
      markSolverFetchRequired(fetchUrl);
      const degeneracy = manifestDegeneracy(text);
      if (degeneracy) return { kind: "stale", message: degeneracy };
      return {
        kind: "manifest",
        text,
        finalUrl: solved.url || fetchUrl,
        region: ctx.region,
        colo: "",
        durationMs,
      };
    }
    markSolverFetchRequired(fetchUrl);
    const unwrapped = await unwrapWebpMpegTs(solved.bytes);
    if (unwrapped) {
      if (isStubMedia(unwrapped)) {
        return { kind: "stale", message: "Upstream returned an empty MPEG-TS segment" };
      }
      return {
        kind: "media",
        bytes: unwrapped,
        contentType: "video/mp2t",
        region: ctx.region,
        colo: "",
        durationMs,
        streamKind: "mpegts",
      };
    }
    if (solved.bytes[0] === 0x89) {
      return { kind: "error", message: "PNG unwrap failed" };
    }
    if (looksLikeHtmlBytes(solved.bytes)) {
      return { kind: "error", message: "Solver returned an HTML page instead of media" };
    }
    if (isStubMedia(solved.bytes)) {
      return { kind: "stale", message: "Upstream returned an empty media segment" };
    }
    const contentType = solved.headers["content-type"] ?? null;
    const streamKind = mediaKindFor(solved.url || fetchUrl, contentType);
    return {
      kind: "media",
      bytes: solved.bytes,
      contentType: contentType || (streamKind === "mpegts" ? "video/mp2t" : "application/octet-stream"),
      region: ctx.region,
      colo: "",
      durationMs,
      streamKind,
    };
  } catch (error) {
    return { kind: "error", message: `Solver fallback failed: ${errorMessage(error)}` };
  }
}

async function fetchResource(
  runtime: DaddyliveRuntime,
  session: LiveSession,
  target: string,
  primary: boolean,
): Promise<ResourceResult> {
  const ctx = runtime.ctx;
  const playlistMode = primary || /\.m3u8(\?|$)/i.test(target);
  const dembed = dembedOf(session);
  const solverAvailable =
    solverEndpoint(ctx.env, ctx.allowPrivate) !== null &&
    !!(session.meta.playerUrl || session.embedUrl || session.referer || dembed);

  // Once an upstream origin rejects direct fetches, skip the futile direct
  // attempt and relay manifests/media through the solver's browser session.
  if (solverAvailable && isSolverFetchRequired(target)) {
    const viaSolver = await fetchResourceViaSolver(runtime, session, target, playlistMode);
    if (viaSolver && viaSolver.kind !== "error") return viaSolver;
  }

  let fetchUrl = target;
  let segmentKey: string | null = null;
  if (playlistMode) {
    try {
      const prepared = await preparePlaylistTarget(runtime, session, target);
      fetchUrl = prepared.url;
      segmentKey = prepared.segmentKey;
    } catch (error) {
      return { kind: "error", message: errorMessage(error) };
    }
  }
  const allowed = checkHttpUrl(fetchUrl, ctx.allowPrivate);
  if (!allowed.ok || !allowed.url) {
    return { kind: "error", message: `Stream URL is not allowed: ${allowed.error ?? "invalid URL"}` };
  }
  fetchUrl = allowed.url.toString();

  const attempts: EgressAttempt[] = [];
  let sawAuth: string | null = null;

  for (const region of ctx.regions) {
    let regionFailure: EgressAttempt | null = null;
    let resumedBytes: Uint8Array | null = null;

    for (let attempt = 1; attempt <= MAX_REGION_ATTEMPTS; attempt++) {
      const attemptStarted = Date.now();
      const requestHeaders = upstreamHeaders(session, fetchUrl);
      if (!playlistMode && resumedBytes && resumedBytes.byteLength > 0) {
        requestHeaders.range = `bytes=${resumedBytes.byteLength}-`;
      }

      let result;
      try {
        result = await ctx.fetchViaRegion(region, {
          url: fetchUrl,
          method: "GET",
          headers: requestHeaders,
          timeoutMs: FETCH_TIMEOUT_MS,
        });
      } catch (error) {
        regionFailure = { region, ok: false, error: errorMessage(error) };
        // Only retry connect/transport failures that failed quickly; a full
        // connect timeout means the origin/host is dead for this route.
        if (attempt < MAX_REGION_ATTEMPTS && Date.now() - attemptStarted < 10_000) {
          await sleep(RETRY_BACKOFF_MS * attempt);
          continue;
        }
        break;
      }

      const status = result.meta.status;
      if (status < 200 || status >= 300 || status === 204) {
        await result.response.body?.cancel().catch(() => undefined);
        const reason = status === 204 ? "Empty response (HTTP 204)" : `HTTP ${status}`;
        regionFailure = attemptFromResult(result, false, reason);
        if (status === 401 || status === 403 || (playlistMode && status === 404)) {
          sawAuth = reason;
          break;
        }
        if (TRANSIENT_STATUSES.has(status) && attempt < MAX_REGION_ATTEMPTS) {
          await sleep(RETRY_BACKOFF_MS * attempt);
          continue;
        }
        break;
      }

      let resumeBase: Uint8Array | null = playlistMode ? null : resumedBytes;
      if (resumeBase && resumeBase.byteLength > 0) {
        if (status === 206) {
          const contentRange = result.response.headers.get("content-range") ?? "";
          const match = /^bytes (\d+)-/.exec(contentRange.trim());
          if (!match || Number(match[1]) !== resumeBase.byteLength) {
            await result.response.body?.cancel().catch(() => undefined);
            regionFailure = attemptFromResult(result, false, "Unexpected partial content range");
            resumedBytes = null;
            if (attempt < MAX_REGION_ATTEMPTS) {
              await sleep(RETRY_BACKOFF_MS * attempt);
              continue;
            }
            break;
          }
        } else {
          // Origin ignored Range and sent a fresh complete response.
          resumeBase = null;
          resumedBytes = null;
        }
      }

      const remainingLimit = playlistMode
        ? MAX_MANIFEST_BYTES
        : MAX_MEDIA_BYTES - (resumeBase?.byteLength ?? 0);
      let newBytes: Uint8Array;
      try {
        newBytes = await readBytesWithLimit(
          result.response,
          remainingLimit,
          playlistMode
            ? { idleTimeoutMs: MANIFEST_IDLE_TIMEOUT_MS, totalTimeoutMs: MANIFEST_TOTAL_TIMEOUT_MS }
            : { idleTimeoutMs: MEDIA_IDLE_TIMEOUT_MS, totalTimeoutMs: MEDIA_TOTAL_TIMEOUT_MS },
        );
      } catch (error) {
        const partial = error instanceof SegmentReadError ? error.partial : new Uint8Array(0);
        const retryable = !(error instanceof SegmentReadError) || error.retryable;
        regionFailure = attemptFromResult(result, false, errorMessage(error));
        if (retryable && !playlistMode && partial.byteLength > 0 && attempt < MAX_REGION_ATTEMPTS) {
          resumedBytes = resumeBase ? combineBytes(resumeBase, partial) : partial;
          if (resumedBytes.byteLength >= MAX_MEDIA_BYTES) {
            regionFailure = attemptFromResult(result, false, "Upstream response is larger than 16384 KB");
            break;
          }
          await sleep(RETRY_BACKOFF_MS * attempt);
          continue;
        }
        if (retryable && attempt < MAX_REGION_ATTEMPTS && Date.now() - attemptStarted < 10_000) {
          await sleep(RETRY_BACKOFF_MS * attempt);
          continue;
        }
        break;
      }

      const bytes = resumeBase ? combineBytes(resumeBase, newBytes) : newBytes;
      if (bytes.byteLength > MAX_MEDIA_BYTES && !playlistMode) {
        regionFailure = attemptFromResult(result, false, "Upstream response is larger than 16384 KB");
        break;
      }

      const regionName = result.meta.region;
      const colo = result.meta.colo || "";
      const durationMs = result.meta.durationMs;
      let finalUrl = result.meta.upstreamUrl || fetchUrl;
      const contentType = result.response.headers.get("content-type");

      if (isManifestBytes(bytes)) {
        let text = new TextDecoder("utf-8").decode(bytes);
        if (segmentKey) {
          try {
            text = await decryptPremiumPlaylist(text, segmentKey);
          } catch {
            /* keep the original playlist */
          }
        }
        // Some edges occasionally answer with a stub media playlist first;
        // refetch once and keep whichever playlist lists more media entries.
        // Master playlists are exempt: a single variant line is normal there.
        if (playlistMode && !/#EXT-X-STREAM-INF/i.test(text) && mediaLineCount(text) < 6) {
          try {
            const secondUrl = bustPlaylistUrl(fetchUrl);
            const second = await ctx.fetchViaRegion(regionName, {
              url: secondUrl,
              method: "GET",
              headers: upstreamHeaders(session, secondUrl),
              timeoutMs: FETCH_TIMEOUT_MS,
            });
            if (second.meta.status >= 200 && second.meta.status < 300) {
              const secondBytes = await readBytesWithLimit(second.response, MAX_MANIFEST_BYTES, {
                idleTimeoutMs: MANIFEST_IDLE_TIMEOUT_MS,
                totalTimeoutMs: MANIFEST_TOTAL_TIMEOUT_MS,
              });
              if (isManifestBytes(secondBytes)) {
                const secondText = new TextDecoder("utf-8").decode(secondBytes);
                if (mediaLineCount(secondText) > mediaLineCount(text)) {
                  text = secondText;
                  finalUrl = second.meta.upstreamUrl || secondUrl;
                }
              }
            } else {
              await second.response.body?.cancel().catch(() => undefined);
            }
          } catch {
            // Keep the first playlist.
          }
        }
        const degeneracy = manifestDegeneracy(text);
        if (degeneracy) return { kind: "stale", message: degeneracy };
        return { kind: "manifest", text, finalUrl, region: regionName, colo, durationMs };
      }

      // An HTML page (Cloudflare challenge, error page, ...) is never playable
      // media. Falling through hands a broken 200 to the player, so treat it as
      // a failed attempt and let retries / solver fallback / other players run.
      if (looksLikeHtmlBytes(bytes)) {
        regionFailure = attemptFromResult(result, false, "HTML response instead of media");
        break;
      }

      const ts = await unwrapWebpMpegTs(bytes);
      if (ts) {
        if (isStubMedia(ts)) {
          return { kind: "stale", message: "Upstream returned an empty MPEG-TS segment" };
        }
        return {
          kind: "media",
          bytes: ts,
          contentType: "video/mp2t",
          region: regionName,
          colo,
          durationMs,
          streamKind: "mpegts",
        };
      }
      if (bytes[0] === 0x89) {
        regionFailure = attemptFromResult(result, false, "PNG unwrap failed");
        break;
      }
      if (isStubMedia(bytes)) {
        return { kind: "stale", message: "Upstream returned an empty media segment" };
      }
      const streamKind = mediaKindFor(finalUrl, contentType);
      return {
        kind: "media",
        bytes,
        contentType: contentType || (streamKind === "mpegts" ? "video/mp2t" : "application/octet-stream"),
        region: regionName,
        colo,
        durationMs,
        streamKind,
      };
    }

    if (regionFailure) attempts.push(regionFailure);
  }

  if (solverAvailable) {
    const viaSolver = await fetchResourceViaSolver(runtime, session, target, playlistMode);
    if (viaSolver) {
      if (viaSolver.kind !== "error") return viaSolver;
      if (sawAuth) return { kind: "auth", message: `Upstream rejected the stream (${sawAuth})` };
      const base = attempts.length
        ? `Upstream request failed — ${formatAttempts(attempts)}`
        : "Upstream request failed";
      return { kind: "error", message: `${base}; ${viaSolver.message}`.slice(0, 900) };
    }
  }

  if (sawAuth) return { kind: "auth", message: `Upstream rejected the stream (${sawAuth})` };
  const message = attempts.length
    ? `Upstream request failed — ${formatAttempts(attempts)}`
    : "Upstream request failed";
  return { kind: "error", message };
}

function mediaKindFor(url: string, contentType: string | null): string {
  const ct = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  let path = "";
  try {
    path = new URL(url).pathname;
  } catch {
    path = "";
  }
  if (ct === "video/mp2t" || ct === "video/mpegts" || /\.(ts|m2ts|mts)$/i.test(path)) return "mpegts";
  if (ct.startsWith("video/") || /\.(mp4|m4v|webm|mkv|mov|flv|avi)$/i.test(path)) return "video";
  if (ct.startsWith("audio/") || /\.(mp3|aac|m4a|ogg|oga|opus|wav|flac)$/i.test(path)) return "audio";
  return "unknown";
}

function stripProgramDateTime(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^#EXT-X-PROGRAM-DATE-TIME:/i.test(line.trim()))
    .join("\n");
}

async function buildResourceResponse(runtime: DaddyliveRuntime, result: ResourceResult): Promise<Response> {
  const ctx = runtime.ctx;
  if (result.kind === "manifest") {
    const text = stripProgramDateTime(result.text);
    const rewritten = await rewriteManifest(
      text,
      result.finalUrl,
      async (targetUrl) => {
        const check = checkHttpUrl(targetUrl, ctx.allowPrivate);
        if (!check.ok || !check.url) return null;
        return await ctx.signResourceUrl(check.url.toString(), result.region);
      },
      ctx.allowPrivate,
    );
    const headers = pluginProxyHeaders({
      contentType: "application/vnd.apple.mpegurl; charset=utf-8",
      region: result.region,
      colo: result.colo,
      kind: "hls",
      durationMs: result.durationMs,
      cacheControl: "no-store",
    });
    return new Response(ctx.method === "HEAD" ? null : rewritten, { status: 200, headers });
  }
  if (result.kind !== "media") throw new Error("Unexpected resource result");
  const headers = pluginProxyHeaders({
    contentType: result.contentType,
    region: result.region,
    colo: result.colo,
    kind: result.streamKind,
    durationMs: result.durationMs,
    cacheControl: "no-store",
  });
  return new Response(ctx.method === "HEAD" ? null : (result.bytes as unknown as BodyInit), { status: 200, headers });
}

/** Direct pass-through for non-HLS sessions (WebM streams). */
async function serveDirect(runtime: DaddyliveRuntime, session: LiveSession, target: string): Promise<Response> {
  const ctx = runtime.ctx;
  const allowed = checkHttpUrl(target, ctx.allowPrivate);
  if (!allowed.ok || !allowed.url) {
    return pluginTextResponse(`Stream URL is not allowed: ${allowed.error ?? "invalid URL"}`, 502);
  }
  const url = allowed.url.toString();
  const attempts: EgressAttempt[] = [];
  for (const region of ctx.regions) {
    let result;
    try {
      result = await ctx.fetchViaRegion(region, {
        url,
        method: "GET",
        headers: upstreamHeaders(session, url),
        timeoutMs: FETCH_TIMEOUT_MS,
      });
    } catch (error) {
      attempts.push({ region, ok: false, error: errorMessage(error) });
      continue;
    }
    const status = result.meta.status;
    if (status < 200 || status >= 300 || status === 204) {
      await result.response.body?.cancel().catch(() => undefined);
      attempts.push(attemptFromResult(result, false, `HTTP ${status}`));
      continue;
    }
    const headers = pluginProxyHeaders({
      contentType:
        result.response.headers.get("content-type") ||
        (session.mimeType === "video/webm" ? "video/webm" : "application/octet-stream"),
      region: result.meta.region,
      colo: result.meta.colo,
      kind: mediaKindFor(result.meta.upstreamUrl || url, result.response.headers.get("content-type")),
      durationMs: result.meta.durationMs,
      cacheControl: "no-store",
    });
    if (ctx.method === "HEAD") {
      await result.response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 200, headers });
    }
    const body = result.response.body
      ? readAheadStream(result.response.body, {
          limitBytes: readAheadLimitFor(result.response.headers.get("content-length")),
        })
      : null;
    return new Response(body, { status: 200, headers });
  }
  return pluginTextResponse(
    attempts.length ? `Upstream request failed — ${formatAttempts(attempts)}` : "Upstream request failed",
    502,
  );
}
