import {
  attemptFromResult,
  fetchViaRegion,
  UpstreamFailure,
  type EgressAttempt,
  type EgressMeta,
  type EgressResult,
} from "./egress";
import type { Env } from "./env";
import {
  DEFAULT_USER_AGENT,
  MAX_MANIFEST_BYTES,
} from "./env";
import {
  getChannelWithPlaylist,
  getPlaylistByFeedKey,
  looksLikeFeedKey,
  normalizeChannelOverride,
  normalizePlaylistRegion,
  type ChannelContextRow,
} from "./db";
import { isHlsManifestText, rewriteManifest } from "./hls";
import { fetchBuffered } from "./plugins/kit";
import { getPlugin, parsePluginUrl, parseStoredPluginOptions } from "./plugins";
import type { PluginLocator, PluginStreamContext } from "./plugins/types";
import {
  applyCors,
  BodyTooLargeError,
  checkHttpUrl,
  fromBase64Url,
  readTextWithLimit,
  textResponse,
  preflightResponse,
  type UrlCheck,
} from "./http";
import {
  buildRegionOrder,
  isRegionId,
  parseStoredFallbacks,
  type RegionId,
} from "./regions";
import { buildSignedResourceUrl, verifyResourceSignature } from "./signing";
import { readAheadLimitFor, readAheadStream } from "./streamBuffer";

export type StreamKind = "hls" | "mpegts" | "video" | "audio" | "unknown";

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

export interface UpstreamHeaderOptions {
  userAgent?: string | null;
  referer?: string | null;
  range?: string | null;
  ifRange?: string | null;
}

/** Build the headers sent to IPTV origins. Always uncompressed (identity). */
export function buildUpstreamHeaders(options: UpstreamHeaderOptions = {}): Record<string, string> {
  const headers: Record<string, string> = {
    "user-agent": options.userAgent?.trim() || DEFAULT_USER_AGENT,
    accept: "*/*",
    "accept-encoding": "identity",
  };
  if (options.referer?.trim()) headers.referer = options.referer.trim();
  if (options.range) headers.range = options.range;
  if (options.range && options.ifRange) headers["if-range"] = options.ifRange;
  return headers;
}

function stripHopByHop(headers: Headers): Headers {
  const cleaned = new Headers(headers);
  cleaned.delete("set-cookie");
  cleaned.delete("set-cookie2");
  cleaned.delete("access-control-allow-origin");
  cleaned.delete("access-control-allow-methods");
  cleaned.delete("access-control-allow-headers");
  cleaned.delete("access-control-expose-headers");
  cleaned.delete("access-control-allow-credentials");
  cleaned.delete("access-control-max-age");
  cleaned.delete("connection");
  cleaned.delete("keep-alive");
  cleaned.delete("transfer-encoding");
  cleaned.delete("upgrade");
  cleaned.delete("proxy-authenticate");
  cleaned.delete("proxy-authorization");
  cleaned.delete("trailer");
  cleaned.delete("te");
  return cleaned;
}

// ---------------------------------------------------------------------------
// Response classification
// ---------------------------------------------------------------------------

function normalizeContentType(value: string | null): string {
  return (value ?? "").split(";")[0]!.trim().toLowerCase();
}

function pathnameOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

const BINARY_EXT_RE =
  /\.(ts|m2ts|mts|m4s|mp4|m4v|m4a|mp3|aac|ogg|oga|opus|webm|mkv|mov|flv|avi|wav|flac|key|vtt|srt|jpg|jpeg|png|gif|webp|svg|ico|woff2?|ttf|otf)$/i;

type Classification = "manifest" | "binary" | "sniff";

export function classifyResource(url: string, contentType: string | null): Classification {
  const ct = normalizeContentType(contentType);
  const path = pathnameOf(url);
  if (ct.includes("mpegurl") || /\.(m3u8?|m3u)$/i.test(path)) return "manifest";
  if (
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct.startsWith("image/") ||
    ct.startsWith("font/") ||
    BINARY_EXT_RE.test(path)
  ) {
    return "binary";
  }
  return "sniff";
}

export function binaryStreamKind(url: string, contentType: string | null): StreamKind {
  const ct = normalizeContentType(contentType);
  const path = pathnameOf(url);
  if (ct === "video/mp2t" || ct === "video/mpegts" || ct === "video/x-mpegts" || /\.(ts|m2ts|mts)$/i.test(path)) {
    return "mpegts";
  }
  if (ct.startsWith("video/") || /\.(mp4|m4v|webm|mkv|mov|flv|avi)$/i.test(path)) return "video";
  if (ct.startsWith("audio/") || /\.(mp3|aac|m4a|ogg|oga|opus|wav|flac)$/i.test(path)) return "audio";
  return "unknown";
}

export function shouldForwardRange(targetUrl: string): boolean {
  // Never send Range for HLS manifests; some origins otherwise answer with a
  // partial manifest body, which cannot be rewritten.
  return !/\.m3u8?$/i.test(pathnameOf(targetUrl));
}

// ---------------------------------------------------------------------------
// Upstream resource resolution with failover
// ---------------------------------------------------------------------------

export interface ResolvedBase {
  meta: EgressMeta;
  headers: Headers;
  status: number;
  kind: StreamKind;
}

export interface ManifestResource extends ResolvedBase {
  type: "manifest";
  text: string;
}

export interface StreamResource extends ResolvedBase {
  type: "stream";
  body: ReadableStream<Uint8Array> | null;
  reconstructed: boolean;
}

export type ResolvedResource = ManifestResource | StreamResource;

interface PeekedBody {
  manifest: boolean;
  chunks: Uint8Array[];
  reader: ReadableStreamDefaultReader<Uint8Array> | null;
  done: boolean;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

async function peekManifestPrefix(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<PeekedBody> {
  const chunks: Uint8Array[] = [];
  let collected: Uint8Array = new Uint8Array(0);
  let done = false;

  while (collected.byteLength < 512) {
    const step = await reader.read();
    if (step.value && step.value.byteLength > 0) {
      chunks.push(step.value);
      collected = concatBytes(collected, step.value);
    }
    if (step.done) {
      done = true;
      break;
    }
    const text = new TextDecoder("utf-8")
      .decode(collected)
      .replace(/^\uFEFF/, "")
      .replace(/^\s+/, "");
    if (text.length >= 7) {
      return { manifest: text.startsWith("#EXTM3U"), chunks, reader, done };
    }
    if (text.length > 0 && !"#EXTM3U".startsWith(text.slice(0, 7))) {
      return { manifest: false, chunks, reader, done };
    }
  }

  const text = new TextDecoder("utf-8")
    .decode(collected)
    .replace(/^\uFEFF/, "")
    .replace(/^\s+/, "");
  return { manifest: text.startsWith("#EXTM3U"), chunks, reader: done ? null : reader, done };
}

async function readManifestText(peeked: PeekedBody, limit: number): Promise<string> {
  let total = peeked.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const chunks = [...peeked.chunks];
  const reader = peeked.reader;
  let done = peeked.done || !reader;

  try {
    while (!done && reader) {
      const step = await reader.read();
      if (step.done) {
        done = true;
        break;
      }
      if (!step.value) continue;
      total += step.value.byteLength;
      if (total > limit) throw new BodyTooLargeError(limit);
      chunks.push(step.value);
    }
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    throw error;
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

function reconstructStream(
  initialChunks: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array> | null,
  alreadyDone: boolean,
): ReadableStream<Uint8Array> {
  let index = 0;
  let finished = alreadyDone || !reader;

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < initialChunks.length) {
        controller.enqueue(initialChunks[index++]!);
        return;
      }
      if (finished || !reader) {
        controller.close();
        return;
      }
      try {
        const step = await reader.read();
        if (step.value && step.value.byteLength > 0) controller.enqueue(step.value);
        if (step.done) {
          finished = true;
          controller.close();
        }
      } catch (error) {
        finished = true;
        controller.error(error);
      }
    },
    cancel(reason) {
      finished = true;
      return reader?.cancel(reason);
    },
  });
}

export interface ResolveRequest {
  url: string;
  regions: RegionId[];
  headers: Record<string, string>;
  /** When false (HEAD / probe) response bodies are cancelled instead of returned. */
  wantBody: boolean;
  allowPrivate: boolean;
  /** How many extra times to retry a single region after transient 5xx/429/network failures. */
  transientRetries?: number;
}

const RETRYABLE_UPSTREAM_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** How long to wait for the first byte of a binary response before failing over. */
const FIRST_BYTE_TIMEOUT_MS = 10_000;

function retryDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function looksLikeHtmlBody(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  const head = new TextDecoder("utf-8")
    .decode(bytes.subarray(0, 512))
    .replace(/^\uFEFF/, "")
    .trimStart()
    .toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body");
}

async function readFirstChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
): Promise<{ value: Uint8Array | null; done: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const step = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Upstream stalled for ${Math.max(1, Math.round(timeoutMs / 1000))}s before sending data`)),
          timeoutMs,
        );
      }),
    ]);
    return { value: step.value && step.value.byteLength > 0 ? step.value : null, done: step.done };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Fetch a channel or sub-resource through regions in order. A region only wins
 * if it returns a 2xx response that also passes stream validation (e.g. an HLS
 * manifest must actually contain #EXTM3U). This is what makes failover work
 * even when a geo-blocked origin answers 200 with an error page.
 */
export async function resolveResource(env: Env, request: ResolveRequest): Promise<ResolvedResource> {
  const attempts: EgressAttempt[] = [];
  const seen = new Set<RegionId>();
  const finalOrder: RegionId[] = [];
  for (const region of request.regions) {
    if (seen.has(region)) continue;
    seen.add(region);
    finalOrder.push(region);
  }
  if (finalOrder.length === 0) finalOrder.push("auto");

  const maxRetries = Math.max(0, Math.min(request.transientRetries ?? 0, 3));
  for (const region of finalOrder) {
    let result: EgressResult | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const attemptStarted = Date.now();
      try {
        result = await fetchViaRegion(env, region, {
          url: request.url,
          method: "GET",
          headers: request.headers,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Upstream request failed";
        // Retrying a transport failure that already burned most of the
        // connect timeout just doubles the wait for a dead origin.
        if (attempt < maxRetries && Date.now() - attemptStarted < 7_000) {
          await retryDelay(200 * (attempt + 1));
          result = null;
          continue;
        }
        attempts.push({ region, ok: false, error: message });
        result = null;
        break;
      }
      const status = result.meta.status;
      if (RETRYABLE_UPSTREAM_STATUSES.has(status) && attempt < maxRetries && Date.now() - attemptStarted < 10_000) {
        await result.response.body?.cancel().catch(() => undefined);
        await retryDelay(200 * (attempt + 1));
        result = null;
        continue;
      }
      break;
    }
    if (!result) continue;
    try {
      const status = result.meta.status;
      if (status < 200 || status >= 300 || status === 204) {
        attempts.push(attemptFromResult(result, false, `HTTP ${status}`));
        await result.response.body?.cancel().catch(() => undefined);
        continue;
      }

      const response = result.response;
      const contentType = response.headers.get("content-type");
      const upstreamUrl = result.meta.upstreamUrl || request.url;
      const baseHeaders = stripHopByHop(response.headers);
      const classification = classifyResource(upstreamUrl, contentType);

      if (classification === "manifest") {
        const text = await readTextWithLimit(response, MAX_MANIFEST_BYTES);
        if (!isHlsManifestText(text)) {
          attempts.push(attemptFromResult(result, false, "Origin did not return a valid HLS playlist"));
          continue;
        }
        const headers = baseHeaders;
        headers.delete("content-encoding");
        headers.delete("content-length");
        headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
        attempts.push(attemptFromResult(result, true));
        return {
          type: "manifest",
          text,
          headers,
          status: 200,
          kind: "hls",
          meta: { ...result.meta, attempts },
        };
      }

      if (classification === "binary") {
        const ct = normalizeContentType(contentType);
        if (ct === "text/html" || ct === "application/xhtml+xml") {
          attempts.push(attemptFromResult(result, false, "Origin returned an HTML page instead of media"));
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        if (response.headers.get("content-length") === "0") {
          attempts.push(attemptFromResult(result, false, "Origin returned an empty response"));
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        const kind = binaryStreamKind(upstreamUrl, contentType);
        const meta = { ...result.meta, attempts };
        if (!request.wantBody) {
          attempts.push(attemptFromResult(result, true));
          await response.body?.cancel().catch(() => undefined);
          return { type: "stream", body: null, reconstructed: false, headers: baseHeaders, status, kind, meta };
        }
        if (!response.body) {
          attempts.push(attemptFromResult(result, true));
          return { type: "stream", body: null, reconstructed: false, headers: baseHeaders, status, kind, meta };
        }
        // Wait for the first bytes before committing to this region. Some IPTV
        // origins answer 200 with an empty body, an HTML error page, or a
        // black-holed connection; failing over early is much more reliable
        // than handing the player an empty segment/stream.
        const reader = response.body.getReader();
        try {
          const first = await readFirstChunk(reader, FIRST_BYTE_TIMEOUT_MS);
          const head = first.value ?? new Uint8Array(0);
          if ((first.done && head.byteLength === 0) || looksLikeHtmlBody(head)) {
            await reader.cancel().catch(() => undefined);
            attempts.push(
              attemptFromResult(
                result,
                false,
                first.done && head.byteLength === 0
                  ? "Origin returned an empty response"
                  : "Origin returned an HTML page instead of media",
              ),
            );
            continue;
          }
          const headers = baseHeaders;
          if (headers.has("content-encoding") && headers.get("content-encoding") !== "identity") {
            headers.delete("content-length");
          }
          headers.delete("content-encoding");
          const stream = reconstructStream(
            head.byteLength > 0 ? [head] : [],
            first.done ? null : reader,
            first.done,
          );
          attempts.push(attemptFromResult(result, true));
          return {
            type: "stream",
            body: stream,
            reconstructed: true,
            headers,
            status,
            kind,
            meta: { ...result.meta, attempts },
          };
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          attempts.push(
            attemptFromResult(result, false, error instanceof Error ? error.message : "Upstream body stalled"),
          );
          continue;
        }
      }

      const ct = normalizeContentType(contentType);
      if (ct === "text/html" || ct === "application/xhtml+xml") {
        attempts.push(attemptFromResult(result, false, "Origin returned an HTML page instead of media"));
        await response.body?.cancel().catch(() => undefined);
        continue;
      }

      // Ambiguous content type and extension: peek at the first bytes. We must
      // not buffer a live stream, so non-manifests are streamed onward from the
      // already-read prefix chunks.
      if (!response.body) {
        attempts.push(attemptFromResult(result, true));
        return {
          type: "stream",
          body: null,
          reconstructed: false,
          headers: baseHeaders,
          status,
          kind: "unknown",
          meta: { ...result.meta, attempts },
        };
      }

      const reader = response.body.getReader();
      const peeked = await peekManifestPrefix(reader);
      if (peeked.manifest) {
        const text = await readManifestText(peeked, MAX_MANIFEST_BYTES);
        const headers = baseHeaders;
        headers.delete("content-encoding");
        headers.delete("content-length");
        headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
        attempts.push(attemptFromResult(result, true));
        return {
          type: "manifest",
          text,
          headers,
          status: 200,
          kind: "hls",
          meta: { ...result.meta, attempts },
        };
      }

      let peekedHead: Uint8Array = new Uint8Array(0);
      for (const chunk of peeked.chunks) peekedHead = concatBytes(peekedHead, chunk);
      const onlyHead = peekedHead.subarray(0, 512);
      if ((peeked.done && peekedHead.byteLength === 0) || looksLikeHtmlBody(onlyHead)) {
        await reader.cancel().catch(() => undefined);
        attempts.push(
          attemptFromResult(
            result,
            false,
            peeked.done && peekedHead.byteLength === 0
              ? "Origin returned an empty response"
              : "Origin returned an HTML page instead of media",
          ),
        );
        continue;
      }

      const kind = binaryStreamKind(upstreamUrl, contentType);
      if (!request.wantBody) {
        await reader.cancel().catch(() => undefined);
        attempts.push(attemptFromResult(result, true));
        return {
          type: "stream",
          body: null,
          reconstructed: true,
          headers: baseHeaders,
          status,
          kind,
          meta: { ...result.meta, attempts },
        };
      }

      // We consumed part of the body through JS. The bytes are forwarded
      // unchanged, so content-length stays valid unless the upstream encoding
      // was removed.
      const headers = baseHeaders;
      if (headers.has("content-encoding") && headers.get("content-encoding") !== "identity") {
        headers.delete("content-length");
      }
      headers.delete("content-encoding");
      const stream = reconstructStream(peeked.chunks, peeked.reader, peeked.done);
      attempts.push(attemptFromResult(result, true));
      return {
        type: "stream",
        body: stream,
        reconstructed: true,
        headers,
        status,
        kind,
        meta: { ...result.meta, attempts },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Upstream request failed";
      if (result) {
        attempts.push(attemptFromResult(result, false, message));
        await result.response.body?.cancel().catch(() => undefined);
      } else {
        attempts.push({ region, ok: false, error: message });
      }
    }
  }

  throw new UpstreamFailure(attempts);
}

// ---------------------------------------------------------------------------
// Turning a resolved resource into a response
// ---------------------------------------------------------------------------

export interface ProxyContext {
  env: Env;
  origin: string;
  feedKey: string;
  playlistId: string;
  channelId: string;
  allowPrivate: boolean;
  method: "GET" | "HEAD";
}

function applyProxyMeta(headers: Headers, meta: EgressMeta, kind: StreamKind): Headers {
  applyCors(headers);
  headers.set("x-proxy-region", meta.region);
  if (meta.colo) headers.set("x-egress-cola", meta.colo);
  headers.set("x-stream-kind", kind);
  return headers;
}

/** Rewrite manifests (signing every child URL) or stream bytes through. */
export async function buildProxyResponse(resource: ResolvedResource, context: ProxyContext): Promise<Response> {
  const meta = resource.meta;

  if (resource.type === "manifest") {
    const headers = applyProxyMeta(new Headers(resource.headers), meta, "hls");
    headers.set("content-type", "application/vnd.apple.mpegurl; charset=utf-8");
    headers.set("cache-control", "no-store");
    headers.delete("content-length");
    headers.delete("content-encoding");

    if (context.method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const rewritten = await rewriteManifest(
      resource.text,
      meta.upstreamUrl,
      async (targetUrl) => {
        if (!checkHttpUrl(targetUrl, context.allowPrivate).ok) return null;
        return await buildSignedResourceUrl(context.env, {
          origin: context.origin,
          feedKey: context.feedKey,
          playlistId: context.playlistId,
          channelId: context.channelId,
          region: meta.region,
          targetUrl,
        });
      },
      context.allowPrivate,
    );
    return new Response(rewritten, { status: 200, headers });
  }

  const headers = applyProxyMeta(new Headers(resource.headers), meta, resource.kind);
  if (resource.reconstructed) {
    headers.delete("content-encoding");
  }
  if (resource.kind === "mpegts" && !headers.has("content-type")) {
    headers.set("content-type", "video/mp2t");
  }

  if (context.method === "HEAD") {
    return new Response(null, { status: resource.status, headers });
  }
  const body = resource.body
    ? readAheadStream(resource.body, { limitBytes: readAheadLimitFor(headers.get("content-length")) })
    : null;
  return new Response(body, { status: resource.status, headers });
}

// ---------------------------------------------------------------------------
// Channel context helpers
// ---------------------------------------------------------------------------

export interface ChannelRouting {
  playlistRegion: RegionId;
  channelOverride: RegionId | null;
  baseRegion: RegionId;
  fallbacks: RegionId[];
  userAgent: string | null;
  referer: string | null;
}

export function routingFromRow(row: ChannelContextRow): ChannelRouting {
  const playlistRegion = normalizePlaylistRegion({ region: row.playlist_region });
  const channelOverride = normalizeChannelOverride(row.region_override);
  return {
    playlistRegion,
    channelOverride,
    baseRegion: channelOverride ?? playlistRegion,
    fallbacks: parseStoredFallbacks(row.playlist_fallback_regions, playlistRegion),
    userAgent: row.user_agent || row.playlist_user_agent || null,
    referer: row.referer || row.playlist_referer || null,
  };
}

export function regionOrderFor(routing: ChannelRouting, requestedRegion: RegionId | null): RegionId[] {
  const primary = requestedRegion ?? routing.baseRegion;
  return buildRegionOrder(primary, routing.fallbacks);
}

function methodNotAllowed(): Response {
  return textResponse("Method not allowed", 405, { Allow: "GET, HEAD, OPTIONS" }, true);
}

// ---------------------------------------------------------------------------
// Plugin stream plumbing
// ---------------------------------------------------------------------------

async function buildPluginStreamContext(params: {
  request: Request;
  env: Env;
  url: URL;
  row: ChannelContextRow;
  locator: PluginLocator;
  routing: ChannelRouting;
  regions: RegionId[];
  allowPrivate: boolean;
  kind: "stream" | "resource";
  resource: { targetUrl: string; region: RegionId } | null;
  method: "GET" | "HEAD";
}): Promise<PluginStreamContext> {
  const { env, url, row, routing, regions, allowPrivate } = params;
  const fallbackRegion = params.resource?.region ?? regions[0] ?? "auto";
  return {
    env,
    request: params.request,
    url,
    method: params.method,
    channel: row,
    locator: params.locator,
    pluginOptions: parseStoredPluginOptions(row.playlist_plugin_options),
    routing,
    regions,
    region: fallbackRegion,
    kind: params.kind,
    resource: params.resource,
    allowPrivate,
    origin: url.origin,
    feedKey: row.playlist_feed_key,
    playlistId: row.playlist_id,
    channelId: row.id,
    signResourceUrl: async (targetUrl, region) =>
      await buildSignedResourceUrl(env, {
        origin: url.origin,
        feedKey: row.playlist_feed_key,
        playlistId: row.playlist_id,
        channelId: row.id,
        region,
        targetUrl,
      }),
    fetchViaRegion: async (region, init) => await fetchViaRegion(env, region, init),
    fetch: async (target, init, overrideRegions) =>
      await fetchBuffered(env, overrideRegions ?? regions, target, init, allowPrivate),
  };
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

function playlistNotFound(): Response {
  return textResponse("Not found", 404, { "x-robots-tag": "noindex" }, true);
}

/**
 * GET/HEAD /f/:feedKey/s/:channelId?region=...
 * Primary stream relay. The per-playlist feed key in the path is the player's
 * capability credential; no admin session is involved.
 */
export async function handleFeedStreamRequest(
  request: Request,
  env: Env,
  feedKey: string,
  channelId: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  const method = request.method === "HEAD" ? "HEAD" : request.method === "GET" ? "GET" : null;
  if (!method) return methodNotAllowed();

  const playlist = await getPlaylistByFeedKey(env.DB, feedKey);
  if (!playlist) return playlistNotFound();

  const row = await getChannelWithPlaylist(env.DB, playlist.id, channelId);
  // Disabled channels disappear from playlists and stop relaying immediately.
  if (!row || row.enabled === 0) return playlistNotFound();

  const url = new URL(request.url);
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const regionParam = url.searchParams.get("region");
  if (regionParam !== null && !isRegionId(regionParam)) {
    return textResponse("Bad request", 400, {}, true);
  }

  const routing = routingFromRow(row);
  const regions = regionOrderFor(routing, regionParam && isRegionId(regionParam) ? regionParam : null);

  const locator = parsePluginUrl(row.source_url);
  if (locator) {
    const plugin = getPlugin(locator.pluginId);
    if (!plugin?.stream) return textResponse("Plugin unavailable for this channel", 502, {}, true);
    const pluginCtx = await buildPluginStreamContext({
      request,
      env,
      url,
      row,
      locator,
      routing,
      regions,
      allowPrivate,
      kind: "stream",
      resource: null,
      method,
    });
    try {
      return await plugin.stream.handle(pluginCtx);
    } catch (error) {
      console.error("Plugin stream handler failed:", error);
      return textResponse("Stream relay failed", 502, {}, true);
    }
  }

  const check: UrlCheck = checkHttpUrl(row.source_url, allowPrivate);
  if (!check.ok) return textResponse(`Channel URL is not allowed: ${check.error}`, 403, {}, true);
  const range = method === "GET" && shouldForwardRange(row.source_url) ? request.headers.get("range") : null;
  const headers = buildUpstreamHeaders({
    userAgent: routing.userAgent,
    referer: routing.referer,
    range,
    ifRange: range ? request.headers.get("if-range") : null,
  });

  try {
    const resource = await resolveResource(env, {
      url: row.source_url,
      regions,
      headers,
      wantBody: method === "GET",
      allowPrivate,
      transientRetries: 1,
    });
    return await buildProxyResponse(resource, {
      env,
      origin: url.origin,
      feedKey,
      playlistId: playlist.id,
      channelId,
      allowPrivate,
      method,
    });
  } catch (error) {
    if (error instanceof UpstreamFailure) {
      return textResponse(error.message, 502, {}, true);
    }
    return textResponse("Stream relay failed", 502, {}, true);
  }
}

/**
 * GET/HEAD /f/:feedKey/r/:channelId?r=&u=&sig=
 * Signed sub-resource relay for HLS variants, segments, init maps and keys.
 * The URL is only minted while rewriting a manifest fetched through the feed,
 * and the HMAC binds it to the playlist, channel, region and exact target URL.
 */
export async function handleFeedResourceRequest(
  request: Request,
  env: Env,
  feedKey: string,
  channelId: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  const method = request.method === "HEAD" ? "HEAD" : request.method === "GET" ? "GET" : null;
  if (!method) return methodNotAllowed();

  const playlist = await getPlaylistByFeedKey(env.DB, feedKey);
  if (!playlist) return playlistNotFound();

  const url = new URL(request.url);
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const regionParam = url.searchParams.get("r");
  const encodedTarget = url.searchParams.get("u");
  const signature = url.searchParams.get("sig");
  if (!regionParam || !isRegionId(regionParam) || !encodedTarget || !signature) {
    return textResponse("Missing or invalid relay parameters", 400, {}, true);
  }
  const region: RegionId = regionParam;

  const decodedBytes = fromBase64Url(encodedTarget);
  let targetUrl: string | null = null;
  if (decodedBytes) {
    try {
      targetUrl = new TextDecoder("utf-8", { fatal: true }).decode(decodedBytes);
    } catch {
      targetUrl = null;
    }
  }
  if (!targetUrl) return textResponse("Invalid relay target", 400, {}, true);

  const targetCheck = checkHttpUrl(targetUrl, allowPrivate);
  if (!targetCheck.ok || !targetCheck.url) {
    return textResponse(`Relay target is not allowed: ${targetCheck.error}`, 403, {}, true);
  }
  targetUrl = targetCheck.url.toString();

  const validSignature = await verifyResourceSignature(env, playlist.id, channelId, region, targetUrl, signature);
  if (!validSignature) return textResponse("Invalid or expired stream signature", 403, {}, true);

  const row = await getChannelWithPlaylist(env.DB, playlist.id, channelId);
  if (!row || row.enabled === 0) return playlistNotFound();

  const routing = routingFromRow(row);

  const locator = parsePluginUrl(row.source_url);
  if (locator) {
    const plugin = getPlugin(locator.pluginId);
    if (!plugin?.stream) return textResponse("Plugin unavailable for this channel", 502, {}, true);
    const pluginCtx = await buildPluginStreamContext({
      request,
      env,
      url,
      row,
      locator,
      routing,
      regions: [region],
      allowPrivate,
      kind: "resource",
      resource: { targetUrl, region },
      method,
    });
    try {
      return await plugin.stream.handle(pluginCtx);
    } catch (error) {
      console.error("Plugin resource handler failed:", error);
      return textResponse("Stream relay failed", 502, {}, true);
    }
  }

  const range = method === "GET" && shouldForwardRange(targetUrl) ? request.headers.get("range") : null;
  const headers = buildUpstreamHeaders({
    userAgent: routing.userAgent,
    referer: routing.referer,
    range,
    ifRange: range ? request.headers.get("if-range") : null,
  });

  try {
    const resource = await resolveResource(env, {
      url: targetUrl,
      regions: [region],
      headers,
      wantBody: method === "GET",
      allowPrivate,
      transientRetries: 2,
    });
    return await buildProxyResponse(resource, {
      env,
      origin: url.origin,
      feedKey,
      playlistId: playlist.id,
      channelId,
      allowPrivate,
      method,
    });
  } catch (error) {
    if (error instanceof UpstreamFailure) {
      return textResponse(error.message, 502, {}, true);
    }
    return textResponse("Stream relay failed", 502, {}, true);
  }
}

/** API probe used by the web player before choosing a playback engine. */
export async function probeChannel(
  env: Env,
  playlistId: string,
  channelId: string,
  requestedRegion: RegionId | null,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; status: number; error: string; attempts?: EgressAttempt[] }> {
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const row = await getChannelWithPlaylist(env.DB, playlistId, channelId);
  if (!row) return { ok: false, status: 404, error: "Channel not found" };

  const routing = routingFromRow(row);
  const regions = regionOrderFor(routing, requestedRegion);

  const locator = parsePluginUrl(row.source_url);
  if (locator) {
    const plugin = getPlugin(locator.pluginId);
    if (!plugin?.stream) return { ok: false, status: 502, error: "Plugin unavailable for this channel" };
    const synthetic = new URL(
      `https://plugin.internal/f/${encodeURIComponent(row.playlist_feed_key)}/s/${encodeURIComponent(row.id)}${
        requestedRegion ? `?region=${encodeURIComponent(requestedRegion)}` : ""
      }`,
    );
    const pluginCtx = await buildPluginStreamContext({
      request: new Request(synthetic.toString(), { method: "HEAD" }),
      env,
      url: synthetic,
      row,
      locator,
      routing,
      regions,
      allowPrivate,
      kind: "stream",
      resource: null,
      method: "HEAD",
    });
    try {
      const response = await plugin.stream.handle(pluginCtx);
      if (!response.ok) {
        const message = (await response.text().catch(() => "")) || "Stream probe failed";
        return { ok: false, status: 502, error: message.slice(0, 900) };
      }
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: true,
        data: {
          kind: response.headers.get("x-stream-kind") || "unknown",
          contentType: response.headers.get("content-type"),
          region: response.headers.get("x-proxy-region") || regions[0] || "auto",
          colo: response.headers.get("x-egress-cola") || null,
          status: 200,
          durationMs: Number(response.headers.get("x-proxy-duration-ms")) || 0,
          attempts: [],
        },
      };
    } catch (error) {
      return { ok: false, status: 502, error: error instanceof Error ? error.message : "Stream probe failed" };
    }
  }

  const check = checkHttpUrl(row.source_url, allowPrivate);
  if (!check.ok) return { ok: false, status: 403, error: `Channel URL is not allowed: ${check.error}` };
  const headers = buildUpstreamHeaders({ userAgent: routing.userAgent, referer: routing.referer });

  try {
    const resource = await resolveResource(env, {
      url: row.source_url,
      regions,
      headers,
      wantBody: false,
      allowPrivate,
    });
    return {
      ok: true,
      data: {
        kind: resource.kind,
        contentType: resource.headers.get("content-type"),
        region: resource.meta.region,
        colo: resource.meta.colo || null,
        status: resource.meta.status,
        durationMs: resource.meta.durationMs,
        attempts: resource.meta.attempts,
      },
    };
  } catch (error) {
    if (error instanceof UpstreamFailure) {
      return { ok: false, status: 502, error: error.message, attempts: error.attempts };
    }
    return { ok: false, status: 502, error: "Stream probe failed" };
  }
}
