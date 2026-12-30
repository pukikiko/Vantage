import {
  buildClearSessionCookie,
  buildSessionCookie,
  createSessionToken,
  isAdminAuthenticated,
  isAuthConfigured,
  passwordMatches,
  requireAdminPage,
  unauthorizedApiResponse,
} from "./auth";
import {
  attemptFromResult,
  Egress,
  EgressTransportError,
  fetchViaRegion,
  formatAttempts,
  isOkStatus,
  probeRegion,
  type EgressAttempt,
} from "./egress";
import type { Env } from "./env";
import {
  CHANNEL_PAGE_LIMIT,
  DEFAULT_USER_AGENT,
  MAX_CHANNEL_PAGE_LIMIT,
  MAX_CHANNELS,
  MAX_PLAYLIST_BYTES,
  PLAYLIST_FETCH_TIMEOUT_MS,
} from "./env";
import {
  channelToJson,
  ensureSchema,
  getAllFeedKey,
  getAllFeedStats,
  getChannelById,
  getChannelPage,
  getChannelWithPlaylist,
  getGroups,
  getOrCreateAllFeedKey,
  getPlaylist,
  getPlaylistByFeedKey,
  getSettingValue,
  insertParsedChannels,
  listAllChannels,
  listEnabledChannelsForAll,
  listPlaylists,
  looksLikeFeedKey,
  newFeedKey,
  newId,
  normalizeChannelOverride,
  normalizePlaylistRegion,
  playlistToJson,
  rotateAllFeedKey,
  setChannelsEnabled,
  setSettingValue,
  type AllFeedStats,
  type ChannelInitialState,
  type ChannelRow,
  type CombinedChannelRow,
  type PlaylistRow,
} from "./db";
import {
  buildEpgTasks,
  computeEpgVersion,
  extractM3uEpgUrls,
  gzipText,
  loadEpgGuide,
  parseStoredEpgUrls,
  resetEpgCache,
  sanitizeEpgUrls,
  type EpgChannel,
  type EpgSourceTask,
  type EpgStats,
} from "./epg";
import { exportInstanceConfig, importInstanceConfig, InstanceConfigError } from "./instance";
import { resetDaddyliveSessionCache } from "./plugins/daddylive/session";
import { resetDaddyliveTokenCache } from "./plugins/daddylive/tokens";
import { resetSolverCache } from "./plugins/daddylive/solver";
import {
  apiError,
  applyCors,
  BodyTooLargeError,
  checkHttpUrl,
  json,
  nowIso,
  preflightResponse,
  readTextWithLimit,
  textResponse,
  timingSafeEqualString,
  truncateUtf8,
} from "./http";
import { CORS_HEADERS } from "./http";
import { renderLoginPage } from "./login";
import {
  buildCombinedOutputM3U,
  buildOutputM3U,
  looksLikeHtml,
  parseM3U,
  sanitizeDownloadFilename,
  suggestNameFromContent,
  suggestPlaylistName,
  type ParsedChannel,
} from "./m3u";
import { fetchBuffered } from "./plugins/kit";
import {
  getPlugin,
  listPlugins,
  parsePluginUrl,
  parseStoredPluginOptions,
  PluginConfigError,
  pluginSourceUrl,
  pluginSummaries,
  validatePluginOptions,
} from "./plugins";
import type { PluginChannel, PluginListContext, PluginListResult, VantagePlugin } from "./plugins/types";
import {
  buildRegionOrder,
  DEFAULT_REGION,
  formatRegionList,
  isRegionId,
  normalizeFallbackRegions,
  parseStoredFallbacks,
  REGIONS,
  type RegionId,
} from "./regions";
import {
  buildUpstreamHeaders,
  handleFeedResourceRequest,
  handleFeedStreamRequest,
  probeChannel,
} from "./stream";

export { Egress };

const VERSION = "1.0.0";
const MAX_CONFIG_IMPORT_BYTES = 20 * 1024 * 1024;

const PRESETS: Array<{
  id: string;
  name: string;
  description: string;
  url: string;
  region: RegionId;
}> = [
  {
    id: "jp",
    name: "Japan · iptv-org",
    description: "Japanese channels from iptv-org. Streams are geo-locked and need a Japanese IP.",
    url: "https://iptv-org.github.io/iptv/countries/jp.m3u",
    region: "jp",
  },
  {
    id: "kr",
    name: "South Korea · iptv-org",
    description: "South Korean channels from iptv-org. Streams are geo-locked and need a South Korean IP.",
    url: "https://iptv-org.github.io/iptv/countries/kr.m3u",
    region: "kr",
  },
];

// ---------------------------------------------------------------------------
// API errors
// ---------------------------------------------------------------------------

class ApiProblem extends Error {
  status: number;
  extra: Record<string, unknown>;

  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiProblem";
    this.status = status;
    this.extra = extra;
  }
}

// ---------------------------------------------------------------------------
// Top-level Worker handler / router
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      await ensureSchema(env.DB);
      return await route(request, env);
    } catch (error) {
      if (error instanceof ApiProblem) {
        return apiError(error.status, error.message, error.extra);
      }
      console.error("Unhandled worker error:", error);
      return apiError(500, "Internal server error");
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/healthz") {
    return json({ ok: true, version: VERSION });
  }

  // Public auth surface: the login page and its three endpoints.
  if (path === "/login") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return textResponse("Method not allowed", 405, { Allow: "GET, HEAD" });
    }
    if (await isAdminAuthenticated(request, env)) {
      return redirectResponse("/");
    }
    return new Response(request.method === "HEAD" ? null : renderLoginPage({ configured: isAuthConfigured(env) }), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
        "referrer-policy": "no-referrer",
      },
    });
  }

  if (path === "/api/auth/login" || path === "/api/auth/session" || path === "/api/auth/logout") {
    return await handleAuthRoute(request, env, path);
  }

  // Public typeface files for the sign-in page (non-sensitive static assets).
  if (/^\/fonts\/[A-Za-z0-9._-]+\.woff2$/.test(path) && (request.method === "GET" || request.method === "HEAD")) {
    if (env.ASSETS) return await env.ASSETS.fetch(request);
  }

  // Player-facing relay routes: authenticated by per-playlist feed keys.
  if (path.startsWith("/f/")) {
    return await routeFeed(request, env, url);
  }

  // Combined "all playlists" M3U, authenticated by its own capability key.
  if (path.startsWith("/all/")) {
    return await routeAllFeed(request, env, url);
  }

  // Everything else — dashboard, static assets and admin API — requires a session.
  if (path.startsWith("/api/")) {
    if (!(await isAdminAuthenticated(request, env))) return unauthorizedApiResponse();
    return await routeApi(request, env, url);
  }

  const denied = await requireAdminPage(request, env);
  if (denied) return denied;

  if (env.ASSETS) return await env.ASSETS.fetch(request);
  return textResponse("Not found", 404);
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, "cache-control": "no-store" } });
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function safeJson(data: unknown, init: ResponseInit = {}): Response {
  const response = json(data, init);
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------

async function handleAuthRoute(request: Request, env: Env, path: string): Promise<Response> {
  if (path === "/api/auth/session") {
    if (request.method !== "GET") return apiError(405, "Method not allowed");
    return safeJson({
      configured: isAuthConfigured(env),
      authenticated: await isAdminAuthenticated(request, env),
    });
  }

  if (path === "/api/auth/login") {
    if (request.method !== "POST") return apiError(405, "Method not allowed");
    if (!isAuthConfigured(env)) {
      return apiError(503, "ADMIN_PASSWORD is not configured for this Worker. Set it with `wrangler secret put ADMIN_PASSWORD`.");
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonObject(request);
    } catch (error) {
      if (error instanceof ApiProblem) return apiError(error.status, error.message);
      throw error;
    }
    if (!passwordMatches(env, body.password)) {
      // Slow down naive password guessing without blocking the event loop long.
      await new Promise((resolve) => setTimeout(resolve, 250));
      return apiError(401, "Incorrect password.");
    }
    const token = await createSessionToken(env);
    const response = safeJson({ ok: true });
    response.headers.set("set-cookie", buildSessionCookie(request, token));
    return response;
  }

  // POST /api/auth/logout
  if (request.method !== "POST") return apiError(405, "Method not allowed");
  const response = safeJson({ ok: true });
  response.headers.set("set-cookie", buildClearSessionCookie(request));
  return response;
}

// ---------------------------------------------------------------------------
// Player feed routes: /f/:feedKey/playlist.m3u, /f/:feedKey/s/:cid, /f/:feedKey/r/:cid
// ---------------------------------------------------------------------------

async function routeFeed(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  let match = /^\/f\/([^/]+)\/playlist(?:\.m3u)?$/.exec(path);
  if (match) {
    return await handleFeedPlaylistRequest(request, env, url, safeDecode(match[1]!));
  }

  match = /^\/f\/([^/]+)\/s\/([^/]+)$/.exec(path);
  if (match) {
    return await handleFeedStreamRequest(request, env, safeDecode(match[1]!), safeDecode(match[2]!));
  }

  match = /^\/f\/([^/]+)\/r\/([^/]+)$/.exec(path);
  if (match) {
    return await handleFeedResourceRequest(request, env, safeDecode(match[1]!), safeDecode(match[2]!));
  }

  match = /^\/f\/([^/]+)\/epg\.xml(\.gz)?$/.exec(path);
  if (match) {
    return await handleFeedEpgRequest(request, env, url, safeDecode(match[1]!), Boolean(match[2]));
  }

  return textResponse("Not found", 404, { "x-robots-tag": "noindex" });
}


async function handleFeedPlaylistRequest(
  request: Request,
  env: Env,
  url: URL,
  feedKey: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  const method = request.method === "HEAD" ? "HEAD" : request.method === "GET" ? "GET" : null;
  if (!method) return textResponse("Method not allowed", 405, { Allow: "GET, HEAD, OPTIONS" }, true);

  const row = await getPlaylistByFeedKey(env.DB, feedKey);
  if (!row) return textResponse("Not found", 404, { "x-robots-tag": "noindex" }, true);

  const regionParam = url.searchParams.get("region");
  if (regionParam !== null && !isRegionId(regionParam)) {
    return textResponse("Bad request", 400, {}, true);
  }
  const forcedRegion = regionParam && isRegionId(regionParam) ? regionParam : null;

  // Disabled channels are omitted from the player M3U.
  const channels = (await listAllChannels(env.DB, row.id)).filter((channel) => channel.enabled !== 0);
  const playlistRegion = normalizePlaylistRegion(row);
  const body = buildOutputM3U({
    origin: url.origin,
    feedKey,
    playlistRegion,
    epgUrl: `${url.origin}${playlistEpgPaths(feedKey).path}`,
    channels: channels.map((channel) => ({
      id: channel.id,
      name: channel.name,
      groupTitle: channel.group_title,
      tvgId: channel.tvg_id,
      tvgName: channel.tvg_name,
      tvgLogo: channel.tvg_logo,
      regionOverride: channel.region_override,
    })),
    regionOverride: forcedRegion,
  });

  const headers = applyCors(
    new Headers({
      "content-type": "audio/x-mpegurl; charset=utf-8",
      "content-disposition": `inline; filename="${sanitizeDownloadFilename(row.name)}.m3u"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-proxy-region": forcedRegion ?? playlistRegion,
      "x-channel-count": String(channels.length),
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer",
    }),
  );

  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

interface ServeEpgOptions {
  scopeKey: string;
  channels: EpgChannel[];
  tasks: EpgSourceTask[];
  gzipSuffix: boolean;
  force?: boolean;
}

/**
 * Render a generated XMLTV guide with capability-keyed CORS headers and gzip
 * support. Accepts `GET`, `HEAD` and `OPTIONS`.
 */
async function serveEpgGuide(request: Request, env: Env, options: ServeEpgOptions): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  const method = request.method === "HEAD" ? "HEAD" : request.method === "GET" ? "GET" : null;
  if (!method) {
    return textResponse("Method not allowed", 405, { Allow: "GET, HEAD, OPTIONS" }, true);
  }

  const version = computeEpgVersion(options.tasks, options.channels);
  const rawGzip = options.gzipSuffix;
  const needsBody = method !== "HEAD";

  let result: Awaited<ReturnType<typeof loadEpgGuide>>;
  try {
    // Keep large guides compressed in memory; plain `.xml` responses are
    // decompressed as a stream instead of materializing a second huge string.
    result = await loadEpgGuide(env, options.scopeKey, version, options.channels, options.tasks, {
      force: options.force,
      wantXml: false,
    });
  } catch (error) {
    console.error("EPG generation failed:", error);
    return textResponse("Guide is temporarily unavailable", 502, {}, true);
  }

  if (!result.cacheHit) {
    try {
      await saveEpgStatus(env, options.scopeKey, { ...result.stats, version });
    } catch (error) {
      console.error("Failed to store EPG status:", error);
    }
  }

  let body: BodyInit | null = null;
  if (needsBody) {
    if (rawGzip) {
      body = result.gzip ?? (result.xml ? await gzipText(result.xml) : new Uint8Array());
    } else if (result.xml) {
      body = result.xml;
    } else if (result.gzip) {
      body = new Response(result.gzip).body!.pipeThrough(new DecompressionStream("gzip"));
    } else {
      body = "";
    }
  }

  const headers = new Headers({
    "content-type": rawGzip ? "application/gzip" : "application/xml; charset=utf-8",
    "cache-control": "private, max-age=300",
    "vary": "Accept-Encoding",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
    "x-epg-cache": result.cacheHit ? "HIT" : "MISS",
    "x-epg-channels": String(result.stats.totalChannels),
    "x-epg-mapped": String(result.stats.mappedChannels),
    "x-epg-matched": String(result.stats.matchedChannels),
    "x-epg-programmes": String(result.stats.programmes),
    "x-epg-generated-at": result.stats.generatedAt,
    "x-epg-version": version,
  });
  if (rawGzip) {
    headers.set("content-disposition", 'inline; filename="epg.xml.gz"');
  }
  applyCors(headers);
  headers.set(
    "access-control-expose-headers",
    `${CORS_HEADERS["Access-Control-Expose-Headers"] ?? ""}, X-Epg-Cache, X-Epg-Channels, X-Epg-Mapped, X-Epg-Matched, X-Epg-Programmes, X-Epg-Generated-At`,
  );

  return new Response(body, { status: 200, headers });
}

async function handleFeedEpgRequest(
  request: Request,
  env: Env,
  _url: URL,
  feedKey: string,
  gzipSuffix: boolean,
): Promise<Response> {
  const row = await getPlaylistByFeedKey(env.DB, feedKey);
  if (!row) return textResponse("Not found", 404, { "x-robots-tag": "noindex" }, true);
  const channelRows = (await listAllChannels(env.DB, row.id)).filter((channel) => channel.enabled !== 0);
  const channels = rowsToEpgChannels(channelRows);
  const tasks = playlistEpgTasks(row, channels);
  return await serveEpgGuide(request, env, {
    scopeKey: `playlist:${row.id}`,
    channels,
    tasks,
    gzipSuffix,
  });
}

async function handleAllEpgRequest(
  request: Request,
  env: Env,
  allFeedKey: string,
  gzipSuffix: boolean,
): Promise<Response> {
  const rows = await listEnabledChannelsForAll(env.DB);
  const channels: EpgChannel[] = rows.map((row) => {
    const tvgId = row.tvg_id?.trim();
    return { epgId: tvgId || row.id, name: row.name, tvgName: row.tvg_name };
  });
  const tasks = allFeedEpgTasks(rows);
  return await serveEpgGuide(request, env, {
    scopeKey: "all",
    channels,
    tasks,
    gzipSuffix,
  });
}

async function getPlaylistEpgStatus(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const channelRows = (await listAllChannels(env.DB, row.id)).filter((channel) => channel.enabled !== 0);
  const channels = rowsToEpgChannels(channelRows);
  const tasks = playlistEpgTasks(row, channels);
  const version = computeEpgVersion(tasks, channels);
  const stored = await getStoredEpgStatus(env, `playlist:${playlistId}`);
  const paths = playlistEpgPaths(row.feed_key);
  return safeJson({
    playlistId,
    path: paths.path,
    gzipPath: paths.gzipPath,
    sources: tasks.map((task) => task.url),
    version,
    status: stored && stored.version === version ? stored : null,
  });
}

async function refreshPlaylistEpg(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const channelRows = (await listAllChannels(env.DB, row.id)).filter((channel) => channel.enabled !== 0);
  const channels = rowsToEpgChannels(channelRows);
  const tasks = playlistEpgTasks(row, channels);
  const version = computeEpgVersion(tasks, channels);
  const result = await loadEpgGuide(env, `playlist:${playlistId}`, version, channels, tasks, {
    force: true,
    wantXml: false,
  });
  const status: StoredEpgStatus = { ...result.stats, version };
  await saveEpgStatus(env, `playlist:${playlistId}`, status);
  const paths = playlistEpgPaths(row.feed_key);
  return safeJson({
    ok: true,
    playlistId,
    path: paths.path,
    gzipPath: paths.gzipPath,
    sources: tasks.map((task) => task.url),
    version,
    status,
  });
}

async function refreshAllFeedEpg(env: Env): Promise<Response> {
  const key = await getAllFeedKey(env.DB);
  if (!key) return apiError(404, "All-playlists feed has not been created yet");
  const rows = await listEnabledChannelsForAll(env.DB);
  const channels: EpgChannel[] = rows.map((row) => {
    const tvgId = row.tvg_id?.trim();
    return { epgId: tvgId || row.id, name: row.name, tvgName: row.tvg_name };
  });
  const tasks = allFeedEpgTasks(rows);
  const version = computeEpgVersion(tasks, channels);
  const result = await loadEpgGuide(env, "all", version, channels, tasks, {
    force: true,
    wantXml: false,
  });
  const status: StoredEpgStatus = { ...result.stats, version };
  await saveEpgStatus(env, "all", status);
  const paths = allFeedEpgPaths(key);
  return safeJson({
    ok: true,
    path: paths.path,
    gzipPath: paths.gzipPath,
    sources: tasks.map((task) => task.url),
    version,
    status,
  });
}

/**
 * GET/HEAD /all/:allFeedKey.m3u[?region=...]
 * One combined M3U containing every enabled channel from every ingested
 * playlist. Authenticated only by the rotatable all-playlists feed key.
 * Stream URLs inside keep using each playlist's own feed key.
 */
async function routeAllFeed(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  const notFound = () => textResponse("Not found", 404, { "x-robots-tag": "noindex" }, true);

  const rawName = url.pathname.slice("/all/".length);
  if (!rawName || rawName.includes("/")) return notFound();
  const parsedName = stripEpgExtension(rawName.endsWith(".m3u") ? rawName.slice(0, -4) : rawName);
  if (!parsedName.key) return notFound();
  const providedKey = safeDecode(parsedName.key);

  const storedKey = await getAllFeedKey(env.DB);
  if (!storedKey || !looksLikeFeedKey(providedKey) || !timingSafeEqualString(providedKey, storedKey)) {
    return notFound();
  }
  if (parsedName.isXml) {
    return await handleAllEpgRequest(request, env, storedKey, parsedName.gzip);
  }

  const method = request.method === "HEAD" ? "HEAD" : request.method === "GET" ? "GET" : null;
  if (!method) return textResponse("Method not allowed", 405, { Allow: "GET, HEAD, OPTIONS" }, true);

  const regionParam = url.searchParams.get("region");
  if (regionParam !== null && !isRegionId(regionParam)) {
    return textResponse("Bad request", 400, {}, true);
  }
  const forcedRegion = regionParam && isRegionId(regionParam) ? regionParam : null;

  const rows = await listEnabledChannelsForAll(env.DB);
  const body = buildCombinedOutputM3U({
    origin: url.origin,
    epgUrl: `${url.origin}${allFeedEpgPaths(storedKey).path}`,
    channels: rows.map((row) => ({
      id: row.id,
      name: row.name,
      groupTitle: row.group_title,
      tvgId: row.tvg_id,
      tvgName: row.tvg_name,
      tvgLogo: row.tvg_logo,
      regionOverride: row.region_override,
      playlistFeedKey: row.playlist_feed_key,
      playlistRegion: normalizePlaylistRegion({ region: row.playlist_region }),
    })),
    regionOverride: forcedRegion,
  });

  const headers = applyCors(
    new Headers({
      "content-type": "audio/x-mpegurl; charset=utf-8",
      "content-disposition": 'inline; filename="all.m3u"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-channel-count": String(rows.length),
      "x-robots-tag": "noindex, nofollow",
      "referrer-policy": "no-referrer",
    }),
  );

  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

function allFeedSummary(key: string, stats: AllFeedStats) {
  const epg = allFeedEpgPaths(key);
  return {
    feedKey: key,
    path: `/all/${encodeURIComponent(key)}.m3u`,
    epgPath: epg.path,
    epgGzipPath: epg.gzipPath,
    enabledChannels: stats.enabledChannels,
    totalChannels: stats.totalChannels,
    playlists: stats.playlists,
  };
}

// ---------------------------------------------------------------------------
// API request helpers
// ---------------------------------------------------------------------------

async function readJsonObject(
  request: Request,
  limitBytes = MAX_PLAYLIST_BYTES + 512 * 1024,
): Promise<Record<string, unknown>> {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > limitBytes) {
    throw new ApiProblem(413, "Request body is too large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiProblem(400, "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ApiProblem(400, "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parseRegionField(value: unknown, fieldName = "region"): RegionId {
  if (!isRegionId(value)) {
    throw new ApiProblem(400, `Invalid ${fieldName}. Supported regions: ${formatRegionList()}`);
  }
  return value;
}

function parseFallbackField(value: unknown, primary: RegionId): RegionId[] {
  const parsed = normalizeFallbackRegions(value, primary);
  if (parsed === null) {
    throw new ApiProblem(400, `Invalid fallbackRegions. Use an array of supported region ids: ${formatRegionList()}`);
  }
  return parsed;
}

function parseNameField(value: unknown, { required }: { required: boolean }): string | undefined {
  if (value === undefined) {
    if (required) throw new ApiProblem(400, "Playlist name is required");
    return undefined;
  }
  if (typeof value !== "string") throw new ApiProblem(400, "name must be a string");
  const name = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!name) {
    if (required) throw new ApiProblem(400, "Playlist name cannot be empty");
    return undefined;
  }
  if (name.length > 100) throw new ApiProblem(400, "Playlist name must be 100 characters or fewer");
  return name;
}

function parseUserAgentField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new ApiProblem(400, "userAgent must be a string or null");
  const cleaned = value.replace(/[\r\n\u0000]+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length > 500) throw new ApiProblem(400, "userAgent must be 500 characters or fewer");
  return cleaned;
}

function parseRefererField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new ApiProblem(400, "referer must be a string or null");
  const cleaned = value.replace(/[\r\n\u0000]+/g, "").trim();
  if (!cleaned) return null;
  if (cleaned.length > 1500) throw new ApiProblem(400, "referer must be 1500 characters or fewer");
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    throw new ApiProblem(400, "referer must be a valid http:// or https:// URL");
  }
  return cleaned;
}

function parseSourceUrlField(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ApiProblem(400, "A playlist URL is required");
  }
  return value.trim();
}

function parseIntParam(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

// ---------------------------------------------------------------------------
// Playlist ingestion
// ---------------------------------------------------------------------------

interface EgressSummary {
  region: RegionId;
  colo: string;
  durationMs: number;
  attempts: EgressAttempt[];
}

interface LoadedPlaylist {
  channels: ParsedChannel[];
  skipped: number;
  egress: EgressSummary | null;
  /** EPG URLs discovered from an M3U `url-tvg` header, already URL-safety filtered. */
  epgUrls: string[];
}

// ---------------------------------------------------------------------------
// EPG helpers
// ---------------------------------------------------------------------------

const EPG_STATUS_PREFIX = "epg:status:";

function rowsToEpgChannels(rows: Array<Pick<ChannelRow, "id" | "name" | "tvg_id" | "tvg_name">>): EpgChannel[] {
  return rows.map((row) => {
    const tvgId = row.tvg_id?.trim();
    return {
      epgId: tvgId || row.id,
      name: row.name,
      tvgName: row.tvg_name,
    };
  });
}

function playlistEpgTasks(
  row: Pick<PlaylistRow, "plugin_id" | "source_url" | "epg_urls">,
  channels: EpgChannel[],
): EpgSourceTask[] {
  return buildEpgTasks([
    {
      config: {
        pluginId: row.plugin_id,
        sourceUrl: row.source_url,
        epgUrls: parseStoredEpgUrls(row.epg_urls),
      },
      channels,
    },
  ]);
}

function allFeedEpgTasks(rows: CombinedChannelRow[]): EpgSourceTask[] {
  const groups = new Map<
    string,
    { config: { pluginId: string | null; sourceUrl: string | null; epgUrls: string[] }; channels: EpgChannel[] }
  >();
  for (const row of rows) {
    let group = groups.get(row.playlist_id);
    if (!group) {
      group = {
        config: {
          pluginId: row.playlist_plugin_id,
          sourceUrl: row.playlist_source_url,
          epgUrls: parseStoredEpgUrls(row.playlist_epg_urls),
        },
        channels: [],
      };
      groups.set(row.playlist_id, group);
    }
    const tvgId = row.tvg_id?.trim();
    group.channels.push({
      epgId: tvgId || row.id,
      name: row.name,
      tvgName: row.tvg_name,
    });
  }
  return buildEpgTasks([...groups.values()]);
}

function filterSafeEpgUrls(urls: string[], allowPrivate: boolean): string[] {
  const out: string[] = [];
  for (const raw of urls) {
    const check = checkHttpUrl(raw, allowPrivate);
    if (!check.ok || !check.url) continue;
    out.push(check.url.toString());
    if (out.length >= 8) break;
  }
  return [...new Set(out)];
}

function parseEpgUrlsField(value: unknown, allowPrivate: boolean): string[] {
  const sanitized = sanitizeEpgUrls(value, allowPrivate);
  if (!sanitized.ok) throw new ApiProblem(400, sanitized.error);
  return sanitized.urls;
}

interface StoredEpgStatus extends EpgStats {
  version: string;
}

async function getStoredEpgStatus(env: Env, scopeKey: string): Promise<StoredEpgStatus | null> {
  const raw = await getSettingValue(env.DB, `${EPG_STATUS_PREFIX}${scopeKey}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as StoredEpgStatus;
  } catch {
    return null;
  }
}

async function saveEpgStatus(env: Env, scopeKey: string, status: StoredEpgStatus): Promise<void> {
  await setSettingValue(env.DB, `${EPG_STATUS_PREFIX}${scopeKey}`, JSON.stringify(status));
}

function playlistEpgPaths(feedKey: string) {
  const encoded = encodeURIComponent(feedKey);
  return { path: `/f/${encoded}/epg.xml`, gzipPath: `/f/${encoded}/epg.xml.gz` };
}

function allFeedEpgPaths(allFeedKey: string) {
  const encoded = encodeURIComponent(allFeedKey);
  return { path: `/all/${encoded}.xml`, gzipPath: `/all/${encoded}.xml.gz` };
}

function stripEpgExtension(rawKey: string): { key: string; gzip: boolean; isXml: boolean } {
  if (rawKey.endsWith(".xml.gz")) return { key: rawKey.slice(0, -7), gzip: true, isXml: true };
  if (rawKey.endsWith(".xml")) return { key: rawKey.slice(0, -4), gzip: false, isXml: true };
  return { key: rawKey, gzip: false, isXml: false };
}

function validateParsedChannels(parsed: { channels: ParsedChannel[]; skipped: number }, text: string): void {
  if (looksLikeHtml(text)) {
    throw new ApiProblem(422, "The source returned an HTML page, not an M3U playlist");
  }
  if (parsed.channels.length === 0) {
    throw new ApiProblem(
      422,
      "No playable channels found. Make sure the playlist contains http:// or https:// stream URLs.",
      { skipped: parsed.skipped },
    );
  }
  if (parsed.channels.length > MAX_CHANNELS) {
    throw new ApiProblem(422, `Playlist has too many channels (${parsed.channels.length}); the limit is ${MAX_CHANNELS}`);
  }
}

async function loadFromUrl(
  env: Env,
  url: string,
  region: RegionId,
  fallbacks: RegionId[],
  userAgent: string | null,
  referer: string | null,
): Promise<LoadedPlaylist> {
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const urlCheck = checkHttpUrl(url, allowPrivate);
  if (!urlCheck.ok) throw new ApiProblem(400, `Invalid playlist URL: ${urlCheck.error}`);

  const order = buildRegionOrder(region, fallbacks);
  const headers = buildUpstreamHeaders({ userAgent: userAgent || undefined, referer: referer || undefined });
  const attempts: EgressAttempt[] = [];

  for (const attemptRegion of order) {
    let result: Awaited<ReturnType<typeof fetchViaRegion>> | null = null;
    try {
      result = await fetchViaRegion(env, attemptRegion, {
        url: urlCheck.url!.toString(),
        method: "GET",
        headers,
        timeoutMs: PLAYLIST_FETCH_TIMEOUT_MS,
      });
      const status = result.meta.status;
      if (!isOkStatus(status) || status === 204) {
        attempts.push(attemptFromResult(result, false, status === 204 ? "Empty response (HTTP 204)" : `HTTP ${status}`));
        await result.response.body?.cancel().catch(() => undefined);
        continue;
      }

      let text: string;
      try {
        text = await readTextWithLimit(result.response, MAX_PLAYLIST_BYTES);
      } catch (error) {
        if (error instanceof BodyTooLargeError) throw new ApiProblem(413, "Playlist is larger than the 5 MB limit");
        throw error;
      }

      if (looksLikeHtml(text)) {
        attempts.push(attemptFromResult(result, false, "Returned HTML instead of M3U"));
        continue;
      }

      const parsed = parseM3U(text, { baseUrl: result.meta.upstreamUrl || url, allowPrivateHosts: allowPrivate });
      if (parsed.channels.length === 0) {
        attempts.push(attemptFromResult(result, false, "No playable channels found"));
        continue;
      }
      if (parsed.channels.length > MAX_CHANNELS) {
        throw new ApiProblem(422, `Playlist has too many channels (${parsed.channels.length}); the limit is ${MAX_CHANNELS}`);
      }

      attempts.push(attemptFromResult(result, true));
      return {
        channels: parsed.channels,
        skipped: parsed.skipped,
        egress: {
          region: result.meta.region,
          colo: result.meta.colo,
          durationMs: result.meta.durationMs,
          attempts,
        },
        epgUrls: filterSafeEpgUrls(
          extractM3uEpgUrls(text, result.meta.upstreamUrl || url),
          allowPrivate,
        ),
      };
    } catch (error) {
      if (error instanceof ApiProblem) throw error;
      const message = error instanceof Error ? error.message : "Upstream request failed";
      if (result) {
        attempts.push(attemptFromResult(result, false, message));
        await result.response.body?.cancel().catch(() => undefined);
      } else {
        attempts.push({ region: attemptRegion, ok: false, error: message });
      }
    }
  }

  throw new ApiProblem(502, `Could not load playlist — ${formatAttempts(attempts)}`, { attempts });
}

/** Normalize and validate the channel list returned by a plugin. */
function normalizePluginChannels(
  plugin: VantagePlugin,
  raw: PluginChannel[],
  allowPrivate: boolean,
): { channels: ParsedChannel[]; skipped: number } {
  const channels: ParsedChannel[] = [];
  let skipped = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") {
      skipped++;
      continue;
    }
    const name =
      typeof item.name === "string"
        ? item.name.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300)
        : "";
    if (!name) {
      skipped++;
      continue;
    }
    const rawUrl = typeof item.url === "string" ? item.url.trim() : "";
    let url: string | null = null;
    if (rawUrl.startsWith("plugin://")) {
      const locator = parsePluginUrl(rawUrl);
      if (locator && getPlugin(locator.pluginId)?.stream) url = rawUrl;
    } else {
      const check = checkHttpUrl(rawUrl, allowPrivate);
      url = check.ok && check.url ? check.url.toString() : null;
    }
    if (!url) {
      throw new ApiProblem(502, `${plugin.meta.name} returned an invalid stream URL for channel "${name}"`);
    }
    const clean = (value: unknown, max: number): string | null =>
      typeof value === "string" && value.trim()
        ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
        : null;
    channels.push({
      name,
      groupTitle: clean(item.groupTitle, 160) ?? "",
      tvgId: clean(item.tvgId, 200),
      tvgName: clean(item.tvgName, 300),
      tvgLogo: clean(item.tvgLogo, 1000),
      url,
      userAgent: null,
      referer: null,
    });
  }
  return { channels, skipped };
}

async function loadFromPlugin(
  env: Env,
  plugin: VantagePlugin,
  options: Record<string, string>,
  region: RegionId,
  fallbacks: RegionId[],
): Promise<LoadedPlaylist> {
  if (!plugin.listChannels) {
    throw new ApiProblem(400, `Plugin ${plugin.meta.name} does not provide channels`);
  }
  const regions = buildRegionOrder(region, fallbacks);
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  let fetchedEgress: LoadedPlaylist["egress"] = null;

  const ctx: PluginListContext = {
    env,
    regions,
    allowPrivate,
    options,
    fetch: async (url, init) => {
      const result = await fetchBuffered(env, regions, url, init, allowPrivate);
      fetchedEgress = {
        region: result.region,
        colo: result.colo,
        durationMs: result.durationMs,
        attempts: result.attempts,
      };
      return result;
    },
  };

  let result: PluginListResult;
  try {
    result = await plugin.listChannels(ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to load channels";
    throw new ApiProblem(502, `${plugin.meta.name}: ${message}`);
  }

  const normalized = normalizePluginChannels(plugin, result?.channels ?? [], allowPrivate);
  if (normalized.channels.length === 0) {
    throw new ApiProblem(422, `${plugin.meta.name} returned no channels`);
  }
  if (normalized.channels.length > MAX_CHANNELS) {
    throw new ApiProblem(
      422,
      `Playlist has too many channels (${normalized.channels.length}); the limit is ${MAX_CHANNELS}`,
    );
  }

  const egress = result.egress
    ? {
        region: result.egress.region,
        colo: result.egress.colo,
        durationMs: result.egress.durationMs,
        attempts: result.egress.attempts,
      }
    : fetchedEgress;

  return {
    channels: normalized.channels,
    skipped: (result.skipped ?? 0) + normalized.skipped,
    egress,
    epgUrls: [],
  };
}

function loadFromText(env: Env, content: string): LoadedPlaylist {
  if (new TextEncoder().encode(content).byteLength > MAX_PLAYLIST_BYTES) {
    throw new ApiProblem(413, "Playlist content is larger than the 5 MB limit");
  }
  if (looksLikeHtml(content)) {
    throw new ApiProblem(422, "The pasted content is HTML, not an M3U playlist");
  }
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const parsed = parseM3U(content, { baseUrl: null, allowPrivateHosts: allowPrivate });
  validateParsedChannels(parsed, content);
  return {
    channels: parsed.channels,
    skipped: parsed.skipped,
    egress: null,
    epgUrls: filterSafeEpgUrls(extractM3uEpgUrls(content, null), allowPrivate),
  };
}

// ---------------------------------------------------------------------------
// Admin API router
// ---------------------------------------------------------------------------

async function routeApi(request: Request, env: Env, url: URL): Promise<Response> {
  try {
    return await handleApi(request, env, url);
  } catch (error) {
    if (error instanceof ApiProblem) {
      return apiError(error.status, error.message, error.extra);
    }
    throw error;
  }
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/health") {
    return safeJson({ ok: true, version: VERSION });
  }

  if (path === "/api/config") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    return safeJson({
      app: { name: "Vantage IPTV Proxy", version: VERSION },
      regions: REGIONS,
      presets: PRESETS,
      defaults: { region: DEFAULT_REGION, userAgent: DEFAULT_USER_AGENT },
      limits: {
        maxPlaylistBytes: MAX_PLAYLIST_BYTES,
        maxChannels: MAX_CHANNELS,
        channelPageLimit: CHANNEL_PAGE_LIMIT,
      },
    });
  }

  // GET /api/config/export — download a portable snapshot of the instance.
  if (path === "/api/config/export") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const config = await exportInstanceConfig(env);
    const date = config.exportedAt.slice(0, 10);
    return new Response(JSON.stringify(config, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="vantage-config-${date}.json"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow",
      },
    });
  }

  // POST /api/config/import — replace playlists/channels/settings from a snapshot.
  if (path === "/api/config/import") {
    if (method !== "POST") return apiError(405, "Method not allowed");
    const body = await readJsonObject(request, MAX_CONFIG_IMPORT_BYTES);
    try {
      const imported = await importInstanceConfig(env, body);
      resetEpgCache();
      resetDaddyliveSessionCache();
      resetDaddyliveTokenCache();
      resetSolverCache();
      return safeJson({ ok: true, imported });
    } catch (error) {
      if (error instanceof InstanceConfigError) throw new ApiProblem(400, error.message);
      throw error;
    }
  }

  // /api/plugins — installed server-side plugins
  if (path === "/api/plugins") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    return safeJson({ plugins: pluginSummaries() });
  }

  // /api/all-feed — summary + key for the combined "all playlists" M3U
  if (path === "/api/all-feed") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const key = await getOrCreateAllFeedKey(env.DB);
    const epg = await getStoredEpgStatus(env, "all");
    return safeJson({ ...allFeedSummary(key, await getAllFeedStats(env.DB)), epg });
  }

  // /api/all-feed/rotate — replace the combined-feed key
  if (path === "/api/all-feed/rotate") {
    if (method !== "POST") return apiError(405, "Method not allowed");
    const key = await rotateAllFeedKey(env.DB);
    const epg = await getStoredEpgStatus(env, "all");
    return safeJson({ ...allFeedSummary(key, await getAllFeedStats(env.DB)), epg, rotated: true });
  }

  // /api/all-feed/epg/refresh — rebuild the combined XMLTV guide
  if (path === "/api/all-feed/epg/refresh") {
    if (method !== "POST") return apiError(405, "Method not allowed");
    return await refreshAllFeedEpg(env);
  }

  // /api/all-feed/epg — stored combined guide status
  if (path === "/api/all-feed/epg") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const key = await getOrCreateAllFeedKey(env.DB);
    const paths = allFeedEpgPaths(key);
    return safeJson({
      path: paths.path,
      gzipPath: paths.gzipPath,
      status: await getStoredEpgStatus(env, "all"),
    });
  }

  // GET /api/regions/probe?region=jp
  if (path === "/api/regions/probe") {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const region = parseRegionField(url.searchParams.get("region") ?? undefined);
    try {
      const result = await probeRegion(env, region);
      return safeJson({ ok: true, ...result });
    } catch (error) {
      return apiError(502, error instanceof EgressTransportError ? error.message : "Probe failed");
    }
  }

  // /api/playlists
  if (path === "/api/playlists") {
    if (method === "GET") {
      const rows = await listPlaylists(env.DB);
      return safeJson({ playlists: rows.map(playlistToJson) });
    }
    if (method === "POST") return await createPlaylist(request, env);
    return apiError(405, "Method not allowed");
  }

  // /api/playlists/:id
  let match = /^\/api\/playlists\/([^/]+)$/.exec(path);
  if (match) {
    const playlistId = safeDecode(match[1]!);
    if (method === "GET") return await getPlaylistDetail(env, playlistId);
    if (method === "PATCH") return await updatePlaylist(request, env, playlistId);
    if (method === "DELETE") return await deletePlaylist(env, playlistId);
    return apiError(405, "Method not allowed");
  }

  // /api/playlists/:id/refresh
  match = /^\/api\/playlists\/([^/]+)\/refresh$/.exec(path);
  if (match) {
    if (method !== "POST") return apiError(405, "Method not allowed");
    return await refreshPlaylist(env, safeDecode(match[1]!));
  }

  // /api/playlists/:id/rotate-feed
  match = /^\/api\/playlists\/([^/]+)\/rotate-feed$/.exec(path);
  if (match) {
    if (method !== "POST") return apiError(405, "Method not allowed");
    return await rotateFeedKey(env, safeDecode(match[1]!));
  }

  // /api/playlists/:id/epg — stored XMLTV guide status + source URLs
  match = /^\/api\/playlists\/([^/]+)\/epg$/.exec(path);
  if (match) {
    if (method !== "GET") return apiError(405, "Method not allowed");
    return await getPlaylistEpgStatus(env, safeDecode(match[1]!));
  }

  // /api/playlists/:id/epg/refresh — rebuild the playlist XMLTV guide
  match = /^\/api\/playlists\/([^/]+)\/epg\/refresh$/.exec(path);
  if (match) {
    if (method !== "POST") return apiError(405, "Method not allowed");
    return await refreshPlaylistEpg(env, safeDecode(match[1]!));
  }

  // /api/playlists/:id/channels
  match = /^\/api\/playlists\/([^/]+)\/channels$/.exec(path);
  if (match) {
    if (method !== "GET") return apiError(405, "Method not allowed");
    return await getPlaylistChannels(env, safeDecode(match[1]!), url);
  }

  // POST /api/playlists/:id/channels/bulk — enable/disable all channels matching a filter
  match = /^\/api\/playlists\/([^/]+)\/channels\/bulk$/.exec(path);
  if (match) {
    if (method !== "POST") return apiError(405, "Method not allowed");
    return await bulkUpdateChannels(request, env, safeDecode(match[1]!));
  }

  // /api/playlists/:id/channels/:channelId/probe
  match = /^\/api\/playlists\/([^/]+)\/channels\/([^/]+)\/probe$/.exec(path);
  if (match) {
    if (method !== "GET") return apiError(405, "Method not allowed");
    const playlistId = safeDecode(match[1]!);
    const channelId = safeDecode(match[2]!);
    const regionParam = url.searchParams.get("region");
    if (regionParam !== null && !isRegionId(regionParam)) {
      return apiError(400, `Invalid region. Supported regions: ${formatRegionList()}`);
    }
    const result = await probeChannel(env, playlistId, channelId, regionParam);
    if (!result.ok) {
      return apiError(result.status, result.error, result.attempts ? { attempts: result.attempts } : {});
    }
    return safeJson({ ok: true, ...result.data });
  }

  // PATCH /api/channels/:id
  match = /^\/api\/channels\/([^/]+)$/.exec(path);
  if (match) {
    if (method !== "PATCH") return apiError(405, "Method not allowed");
    return await updateChannel(request, env, safeDecode(match[1]!));
  }

  return apiError(404, "API route not found");
}

// ---------------------------------------------------------------------------
// Playlist handlers
// ---------------------------------------------------------------------------

async function createPlaylist(request: Request, env: Env): Promise<Response> {
  const body = await readJsonObject(request);

  const pluginRaw = body.plugin === undefined || body.plugin === null ? "" : body.plugin;
  if (pluginRaw !== "" && typeof pluginRaw !== "string") {
    throw new ApiProblem(400, "plugin must be a string");
  }
  const pluginId = typeof pluginRaw === "string" ? pluginRaw.trim() : "";
  const hasPlugin = pluginId.length > 0;
  const urlRaw = typeof body.url === "string" ? body.url.trim() : "";
  const contentRaw = typeof body.content === "string" ? body.content : "";
  const hasUrl = urlRaw.length > 0;
  const hasContent = contentRaw.trim().length > 0;
  if ([hasPlugin, hasUrl, hasContent].filter(Boolean).length !== 1) {
    throw new ApiProblem(
      400,
      "Provide exactly one source: a plugin (plugin), a playlist URL (url), or pasted M3U content (content).",
    );
  }

  const region = body.region === undefined || body.region === "" ? DEFAULT_REGION : parseRegionField(body.region);
  const fallbacks = parseFallbackField(body.fallbackRegions, region);
  const explicitName = parseNameField(body.name, { required: false });
  const userAgent = parseUserAgentField(body.userAgent);
  const referer = parseRefererField(body.referer);
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const explicitEpgUrls = body.epgUrls !== undefined ? parseEpgUrlsField(body.epgUrls, allowPrivate) : null;

  let plugin: VantagePlugin | null = null;
  let pluginOptions: Record<string, string> = {};
  let loaded: LoadedPlaylist;
  let sourceUrl: string | null = null;
  let sourceText: string | null = null;
  let name = explicitName;

  if (hasPlugin) {
    plugin = getPlugin(pluginId);
    if (!plugin) {
      const available = listPlugins()
        .map((item) => item.meta.id)
        .join(", ");
      throw new ApiProblem(400, `Unknown plugin "${pluginId}".${available ? ` Available plugins: ${available}` : ""}`);
    }
    if (!plugin.listChannels) {
      throw new ApiProblem(400, `Plugin ${plugin.meta.name} does not provide channels`);
    }
    try {
      pluginOptions = validatePluginOptions(plugin, body.options, env.ALLOW_PRIVATE_HOSTS === "true");
    } catch (error) {
      if (error instanceof PluginConfigError) throw new ApiProblem(400, error.message);
      throw error;
    }
    if (!name) name = plugin.meta.name;
    loaded = await loadFromPlugin(env, plugin, pluginOptions, region, fallbacks);
    sourceUrl = pluginSourceUrl(plugin.meta.id);
  } else if (hasUrl) {
    sourceUrl = parseSourceUrlField(body.url);
    if (!name) name = suggestPlaylistName(sourceUrl);
    loaded = await loadFromUrl(env, sourceUrl, region, fallbacks, userAgent ?? null, referer ?? null);
  } else {
    sourceText = contentRaw;
    if (!name) name = suggestNameFromContent(contentRaw);
    loaded = await loadFromText(env, contentRaw);
  }

  const id = newId("p");
  const feedKey = newFeedKey();
  const now = nowIso();
  const effectiveEpgUrls = explicitEpgUrls ?? loaded.epgUrls;
  await env.DB.prepare(
    `INSERT INTO playlists
      (id, name, feed_key, source_type, source_url, source_text, region, fallback_regions, user_agent, referer,
       channel_count, created_at, updated_at, last_refreshed_at, last_error, last_egress_region, last_egress_colo,
       plugin_id, plugin_options, epg_urls)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      name!,
      feedKey,
      // Plugin playlists satisfy the legacy ('url','text') check constraint;
      // plugin_id is the authoritative source discriminator.
      hasUrl || hasPlugin ? "url" : "text",
      sourceUrl,
      sourceText,
      region,
      JSON.stringify(fallbacks),
      plugin ? null : userAgent ?? null,
      plugin ? null : referer ?? null,
      now,
      now,
      loaded.egress?.region ?? null,
      loaded.egress?.colo || null,
      plugin ? plugin.meta.id : null,
      plugin ? JSON.stringify(pluginOptions) : null,
      effectiveEpgUrls.length ? JSON.stringify(effectiveEpgUrls) : null,
    )
    .run();

  let imported = 0;
  try {
    imported = await insertParsedChannels(env.DB, id, loaded.channels);
    const doneAt = nowIso();
    await env.DB.prepare(
      `UPDATE playlists
       SET channel_count = ?, last_refreshed_at = ?, updated_at = ?, last_error = NULL,
           last_egress_region = ?, last_egress_colo = ?
       WHERE id = ?`,
    )
      .bind(imported, doneAt, doneAt, loaded.egress?.region ?? null, loaded.egress?.colo || null, id)
      .run();
  } catch (error) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM channels WHERE playlist_id = ?").bind(id),
      env.DB.prepare("DELETE FROM playlists WHERE id = ?").bind(id),
    ]);
    throw error;
  }

  const row = await getPlaylist(env.DB, id);
  return safeJson(
    {
      playlist: playlistToJson(row!),
      imported,
      skipped: loaded.skipped,
      egress: loaded.egress
        ? { region: loaded.egress.region, colo: loaded.egress.colo, durationMs: loaded.egress.durationMs }
        : null,
      attempts: loaded.egress?.attempts ?? [],
    },
    { status: 201 },
  );
}

async function getPlaylistDetail(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const groups = await getGroups(env.DB, playlistId);
  return safeJson({ playlist: playlistToJson(row), groups });
}

async function getPlaylistChannels(env: Env, playlistId: string, url: URL): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const playlistRegion = normalizePlaylistRegion(row);

  // D1 limits LIKE patterns to 50 bytes; trim overly long / multi-byte queries
  // instead of rejecting the search.
  const rawSearch = url.searchParams.get("search") ?? "";
  const search = truncateUtf8(rawSearch.trim(), 45);
  const group = (url.searchParams.get("group") ?? "").slice(0, 160);
  const limit = parseIntParam(url.searchParams.get("limit"), CHANNEL_PAGE_LIMIT, 1, MAX_CHANNEL_PAGE_LIMIT);
  const offset = parseIntParam(url.searchParams.get("offset"), 0, 0, 10_000_000);

  const page = await getChannelPage(env.DB, playlistId, { search, group, limit, offset });
  return safeJson({
    items: page.items.map((channel) => channelToJson(channel, playlistRegion)),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
    playlistRegion,
  });
}

async function bulkUpdateChannels(request: Request, env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const body = await readJsonObject(request);
  if (typeof body.enabled !== "boolean") {
    throw new ApiProblem(400, "enabled must be true or false");
  }
  if (body.search !== undefined && body.search !== null && typeof body.search !== "string") {
    throw new ApiProblem(400, "search must be a string");
  }
  if (body.group !== undefined && body.group !== null && typeof body.group !== "string") {
    throw new ApiProblem(400, "group must be a string");
  }
  // Use the same normalization as the channel list endpoint so the bulk
  // action covers exactly the rows the dashboard filter is showing.
  const search = truncateUtf8((typeof body.search === "string" ? body.search : "").trim(), 45);
  const group = (typeof body.group === "string" ? body.group : "").slice(0, 160);
  const updated = await setChannelsEnabled(env.DB, playlistId, {
    enabled: body.enabled,
    search: search || undefined,
    group: group || undefined,
  });
  const refreshed = await getPlaylist(env.DB, playlistId);
  return safeJson({
    updated,
    enabled: body.enabled,
    filter: { search: search || null, group: group || null },
    playlist: playlistToJson(refreshed ?? row),
  });
}

async function updatePlaylist(request: Request, env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const body = await readJsonObject(request);

  if (row.plugin_id && body.pluginOptions !== undefined) {
    throw new ApiProblem(
      400,
      "Plugin options can't be changed after creation. Create a new playlist with the options you want.",
    );
  }

  const currentRegion = normalizePlaylistRegion(row);
  let changed = false;

  let name = row.name;
  if (body.name !== undefined) {
    name = parseNameField(body.name, { required: true })!;
    changed = true;
  }

  let region: RegionId = currentRegion;
  if (body.region !== undefined) {
    region = parseRegionField(body.region);
    if (region !== currentRegion) changed = true;
  }

  const currentFallbacks = parseStoredFallbacks(row.fallback_regions, currentRegion);
  let fallbacks = parseStoredFallbacks(row.fallback_regions, region);
  if (body.fallbackRegions !== undefined) {
    fallbacks = parseFallbackField(body.fallbackRegions ?? [], region);
    changed = true;
  }

  let userAgent = row.user_agent;
  if (body.userAgent !== undefined) {
    userAgent = parseUserAgentField(body.userAgent) ?? null;
    changed = true;
  }

  let referer = row.referer;
  if (body.referer !== undefined) {
    referer = parseRefererField(body.referer) ?? null;
    changed = true;
  }

  let epgUrls = parseStoredEpgUrls(row.epg_urls);
  if (body.epgUrls !== undefined) {
    epgUrls = parseEpgUrlsField(body.epgUrls, env.ALLOW_PRIVATE_HOSTS === "true");
    changed = true;
  }
  const epgChanged = JSON.stringify(epgUrls) !== JSON.stringify(parseStoredEpgUrls(row.epg_urls));

  if (!changed) throw new ApiProblem(400, "No changes provided");

  const routingChanged =
    region !== currentRegion || JSON.stringify(fallbacks) !== JSON.stringify(currentFallbacks);
  const doneAt = nowIso();
  await env.DB.prepare(
    `UPDATE playlists
     SET name = ?, region = ?, fallback_regions = ?, user_agent = ?, referer = ?, epg_urls = ?, updated_at = ?,
         last_egress_region = CASE WHEN ? THEN NULL ELSE last_egress_region END,
         last_egress_colo = CASE WHEN ? THEN NULL ELSE last_egress_colo END
     WHERE id = ?`,
  )
    .bind(
      name,
      region,
      JSON.stringify(fallbacks),
      userAgent,
      referer,
      epgUrls.length ? JSON.stringify(epgUrls) : null,
      doneAt,
      routingChanged ? 1 : 0,
      routingChanged ? 1 : 0,
      playlistId,
    )
    .run();
  if (epgChanged) {
    await env.DB.prepare("DELETE FROM settings WHERE key = ?").bind(`epg:status:playlist:${playlistId}`).run();
  }

  const updated = await getPlaylist(env.DB, playlistId);
  return safeJson({ playlist: playlistToJson(updated!) });
}

async function rotateFeedKey(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  const feedKey = newFeedKey();
  await env.DB.prepare("UPDATE playlists SET feed_key = ?, updated_at = ? WHERE id = ?")
    .bind(feedKey, nowIso(), playlistId)
    .run();
  const updated = await getPlaylist(env.DB, playlistId);
  return safeJson({ playlist: playlistToJson(updated!), rotated: true });
}

async function deletePlaylist(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM channels WHERE playlist_id = ?").bind(playlistId),
    env.DB.prepare("DELETE FROM playlists WHERE id = ?").bind(playlistId),
  ]);
  return safeJson({ ok: true, id: playlistId });
}

async function refreshPlaylist(env: Env, playlistId: string): Promise<Response> {
  const row = await getPlaylist(env.DB, playlistId);
  if (!row) return apiError(404, "Playlist not found");

  const region = normalizePlaylistRegion(row);
  const fallbacks = parseStoredFallbacks(row.fallback_regions, region);

  let loaded: LoadedPlaylist;
  try {
    if (row.plugin_id) {
      const plugin = getPlugin(row.plugin_id);
      if (!plugin) throw new ApiProblem(422, `Plugin "${row.plugin_id}" is not installed`);
      loaded = await loadFromPlugin(env, plugin, parseStoredPluginOptions(row.plugin_options), region, fallbacks);
    } else if (row.source_type === "url") {
      if (!row.source_url) throw new ApiProblem(422, "Playlist has no source URL to refresh");
      loaded = await loadFromUrl(env, row.source_url, region, fallbacks, row.user_agent, row.referer);
    } else {
      if (!row.source_text) throw new ApiProblem(422, "Playlist has no stored M3U content to refresh");
      loaded = loadFromText(env, row.source_text);
    }
  } catch (error) {
    const problem =
      error instanceof ApiProblem ? error : new ApiProblem(502, error instanceof Error ? error.message : "Refresh failed");
    await env.DB.prepare("UPDATE playlists SET last_error = ?, updated_at = ? WHERE id = ?")
      .bind(problem.message, nowIso(), playlistId)
      .run();
    const updated = await getPlaylist(env.DB, playlistId);
    return apiError(problem.status, problem.message, {
      ...problem.extra,
      playlist: updated ? playlistToJson(updated) : undefined,
    });
  }

  // Preserve existing channel ids, enabled state and region overrides for
  // channels that still exist after re-parsing. New channels start enabled.
  const previousChannels = await listAllChannels(env.DB, playlistId);
  const stateBuckets = new Map<string, ChannelRow[]>();
  const stateKey = (url: string, name: string, groupTitle: string) => `${url}\n${name}\n${groupTitle}`;
  for (const existing of previousChannels) {
    const key = stateKey(existing.source_url, existing.name, existing.group_title);
    const bucket = stateBuckets.get(key);
    if (bucket) bucket.push(existing);
    else stateBuckets.set(key, [existing]);
  }
  const states: Array<ChannelInitialState | undefined> = loaded.channels.map((channel) => {
    const key = stateKey(channel.url, channel.name.slice(0, 300), channel.groupTitle.slice(0, 160));
    const existing = stateBuckets.get(key)?.shift();
    return existing
      ? { id: existing.id, enabled: existing.enabled !== 0, regionOverride: existing.region_override }
      : undefined;
  });

  const now = nowIso();
  await env.DB.prepare("DELETE FROM channels WHERE playlist_id = ?").bind(playlistId).run();
  let imported = 0;
  try {
    imported = await insertParsedChannels(env.DB, playlistId, loaded.channels, states);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to store channels";
    await env.DB.prepare("UPDATE playlists SET last_error = ?, updated_at = ? WHERE id = ?")
      .bind(message, nowIso(), playlistId)
      .run();
    throw error;
  }

  const existingEpgUrls = parseStoredEpgUrls(row.epg_urls);
  const nextEpgUrls = existingEpgUrls.length ? existingEpgUrls : loaded.epgUrls;
  await env.DB.prepare(
    `UPDATE playlists
     SET channel_count = ?, last_refreshed_at = ?, updated_at = ?, last_error = NULL,
         last_egress_region = ?, last_egress_colo = ?, epg_urls = ?
     WHERE id = ?`,
  )
    .bind(
      imported,
      now,
      now,
      loaded.egress?.region ?? null,
      loaded.egress?.colo || null,
      nextEpgUrls.length ? JSON.stringify(nextEpgUrls) : null,
      playlistId,
    )
    .run();

  const updated = await getPlaylist(env.DB, playlistId);
  return safeJson({
    playlist: playlistToJson(updated!),
    imported,
    skipped: loaded.skipped,
    egress: loaded.egress
      ? { region: loaded.egress.region, colo: loaded.egress.colo, durationMs: loaded.egress.durationMs }
      : null,
    attempts: loaded.egress?.attempts ?? [],
  });
}

async function updateChannel(request: Request, env: Env, channelId: string): Promise<Response> {
  const row = await getChannelById(env.DB, channelId);
  if (!row) return apiError(404, "Channel not found");
  const body = await readJsonObject(request);
  const hasRegion = "region" in body;
  const hasEnabled = "enabled" in body;
  if (!hasRegion && !hasEnabled) {
    throw new ApiProblem(400, "Provide enabled and/or region (region null clears the override).");
  }

  const sets: string[] = [];
  const binds: unknown[] = [];
  let override = normalizeChannelOverride(row.region_override);
  let enabled = row.enabled !== 0;

  if (hasRegion) {
    if (body.region === null || body.region === "") {
      override = null;
    } else {
      override = parseRegionField(body.region);
    }
    sets.push("region_override = ?");
    binds.push(override);
  }
  if (hasEnabled) {
    if (typeof body.enabled !== "boolean") {
      throw new ApiProblem(400, "enabled must be true or false");
    }
    enabled = body.enabled;
    sets.push("enabled = ?");
    binds.push(enabled ? 1 : 0);
  }

  await env.DB.prepare(`UPDATE channels SET ${sets.join(", ")} WHERE id = ?`)
    .bind(...binds, channelId)
    .run();
  const playlistRegion = normalizePlaylistRegion({ region: row.playlist_region });
  const updatedRow: ChannelRow = { ...row, region_override: override, enabled: enabled ? 1 : 0 };
  return safeJson({ channel: channelToJson(updatedRow, playlistRegion) });
}
