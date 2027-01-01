// Pure HTML/embed extractors ported from daddylive-stream-resolver
// (src/decrypt/**). Network calls only happen for the async extractors
// (matchora / ehgembxe) and hub config decryption, and go through the
// provided region-aware network helper.
import { aesCbcDecrypt, base64ToBytes, base64ToBinary, base64ToText } from "./crypto";
import { USER_AGENT } from "./config";
import type { PlayerServer } from "./servers";

export type { PlayerServer };

export type ResolvedStream = {
  channelId: number;
  server: PlayerServer;
  embedUrl: string;
  /** Top-level player page the embed was reached through (used by the browser solver). */
  playerUrl?: string;
  playableUrl: string;
  mimeType: "application/x-mpegURL" | "video/webm";
  meta: Record<string, string>;
};

export interface HubConfig {
  apiUrl: string;
  baseUrl: string;
  streamId: string;
  initialToken?: string;
  initialCode?: string;
  initialVideoUrl?: string;
}

export interface ResolveNetwork {
  getText(url: string, headers?: Record<string, string>): Promise<{ text: string; url: string; status: number }>;
  getJson<T = unknown>(url: string, headers?: Record<string, string>, timeoutMs?: number): Promise<T>;
  getBytes(url: string, headers?: Record<string, string>): Promise<{ bytes: Uint8Array; status: number }>;
}

export interface PlayableResult {
  playableUrl: string;
  mimeType: "application/x-mpegURL" | "video/webm";
  meta: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Generic page helpers
// ---------------------------------------------------------------------------

const IFRAME_RE =
  /<iframe[^>]+id="thatframe"[^>]+src="([^"]+)"|<iframe[^>]+src="([^"]+)"[^>]+id="thatframe"/i;
const VIDEO_IFRAME_RE =
  /<iframe[^>]+class="[^"]*video[^"]*"[^>]+src="([^"]+)"|<iframe[^>]+src="([^"]+)"[^>]+class="[^"]*video[^"]*"/gi;

export function extractEmbedUrl(html: string): string | null {
  const match = html.match(IFRAME_RE);
  if (match) return match[1] ?? match[2] ?? null;
  const videos = [...html.matchAll(VIDEO_IFRAME_RE)];
  if (!videos.length) return null;
  const last = videos[videos.length - 1]!;
  return last[1] ?? last[2] ?? null;
}

export function extractInnerFrameUrl(html: string, baseUrl: string): string | null {
  const src = html.match(/<iframe[^>]+src="([^"]+)"/i)?.[1]?.trim();
  if (!src || /\+|'|window\.|javascript:|about:|data:/i.test(src)) return null;
  try {
    const url = new URL(src, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function htmlMayContainPlayable(html: string): boolean {
  // Obfuscated XOR arrays always start with numbers; requiring a digit avoids
  // stopping iframe chains on generic scripts such as `var _0x4a6f9b=[]`.
  return /#EXTM3U|SIGNED_URL|ENCRYPTED_CONFIG|window\._econfig|streamUrl:|var _\w+=\[\s*\d|var\s+_gr\w+=\[\s*\d|function \w+\(s\)\{[^}]*atob|<source[^>]+\/webm\/|player\.load\(\{source:|https:\/\/[^"'`\s]+\.m3u8|\/premium\d+\/index\.m3u8|api\/playlist-token\?slug=|matchora|PP\s*=\s*"|tims-\d+\.sytes\.net|ehgembxe/.test(
    html,
  );
}

// ---------------------------------------------------------------------------
// Extractors
// ---------------------------------------------------------------------------

export type EconfigStream = {
  stream_url: string;
  stream_url_nop2p?: string;
  url_nop2p?: boolean;
  p2p?: boolean;
  swarm_id?: string;
  [key: string]: unknown;
};

const ECONFIG_ORDER = [2, 0, 3, 1] as const;
const ECONFIG_PARTS = 4;

export function decryptEconfig(b64: string): EconfigStream | null {
  if (!b64) return null;
  let raw: string;
  try {
    raw = base64ToBinary(b64);
  } catch {
    return null;
  }
  const chunkSize = Math.ceil(raw.length / ECONFIG_PARTS);
  const chunks: string[] = [];
  for (let i = 0, offset = 0; i < ECONFIG_PARTS; i++, offset += chunkSize) {
    chunks.push(raw.slice(offset, offset + chunkSize));
  }
  const reordered: string[] = [];
  try {
    for (let i = 0; i < ECONFIG_ORDER.length; i++) {
      const piece = chunks[i]!.slice(0, 3) + chunks[i]!.slice(4);
      reordered[ECONFIG_ORDER[i]!] = base64ToBinary(piece);
    }
    const json = base64ToText(reordered.join(""));
    const config = JSON.parse(json) as EconfigStream;
    if (!config.stream_url && !config.stream_url_nop2p) return null;
    return config;
  } catch {
    return null;
  }
}

export function econfigPlayableUrl(config: EconfigStream): string {
  if (config.p2p === false || config.url_nop2p) {
    return config.stream_url_nop2p || config.stream_url;
  }
  return config.stream_url || config.stream_url_nop2p || "";
}

const ECONFIG_RE = /window\._econfig\s*=\s*'([^']+)'/;

function extractTiestepEconfig(html: string): string | null {
  // Cheap native substring checks first: these embed pages are large and most
  // don't use a given extractor, so regex scans over the whole document are
  // the main CPU cost during a player cascade.
  if (!html.includes("_econfig")) return null;
  return html.match(ECONFIG_RE)?.[1] ?? null;
}

export function extractTiestepM3u8(html: string): string | null {
  const b64 = extractTiestepEconfig(html);
  if (!b64) return null;
  const config = decryptEconfig(b64);
  if (!config) return null;
  const url = econfigPlayableUrl(config);
  return url.includes(".m3u8") ? url : null;
}

export function extractTiestepMeta(html: string): Record<string, string> {
  const b64 = extractTiestepEconfig(html);
  if (!b64) return {};
  const config = decryptEconfig(b64);
  if (!config) return {};
  const meta: Record<string, string> = {};
  if (config.swarm_id) meta.swarmId = String(config.swarm_id);
  const url = econfigPlayableUrl(config);
  const expires = url.match(/[?&]e=(\d+)/)?.[1];
  if (expires) meta.expiresAt = expires;
  return meta;
}

export type DembedStream = {
  playableUrl: string;
  edge: string;
  slug: string;
};

const DED_SRC_RE = /const\s+SRC\s*=\s*"(https?:\/\/[^"\s]+\.m3u8)"/;
const DED_EDGE_RE = /const\s+EDGE\s*=\s*"(https?:\/\/[^"\s]+)"/;
const DED_CHANNEL_RE = /const\s+CHANNEL\s*=\s*"([^"\s]+)"/;

export function extractDembedStream(html: string): DembedStream | null {
  if (!html.includes("SRC") || !html.includes("EDGE") || !html.includes("CHANNEL")) return null;
  const playableUrl = html.match(DED_SRC_RE)?.[1];
  const edge = html.match(DED_EDGE_RE)?.[1];
  const slug = html.match(DED_CHANNEL_RE)?.[1];
  if (!playableUrl || !edge || !slug) return null;
  try {
    if (new URL(playableUrl).hostname !== new URL(edge).hostname) return null;
  } catch {
    return null;
  }
  return { playableUrl, edge, slug };
}

const EPI_ARRAY_RE = /var\s+_gr\w+=\[([0-9,\s]+)\],_mz\d+=(\d+),_mz\d+=(\d+)/;
const PLUS_ARRAY_RE = /var\s+_\w+=\[([^\]]+)\],_\w+=(\d+),_\w+=(\d+)/;

function decodeXorArray(nums: number[], xor: number, sub: number): string {
  return nums.map((n) => String.fromCharCode(((n ^ xor) - sub + 256) & 255)).join("");
}

export function deobfuscateXorScript(html: string): string | null {
  if (!html.includes("var _")) return null;
  const epi = html.match(EPI_ARRAY_RE);
  if (epi) {
    return decodeXorArray(
      epi[1]!.split(",").map((n) => Number(n.trim())),
      Number(epi[2]),
      Number(epi[3]),
    );
  }
  const plus = html.match(PLUS_ARRAY_RE);
  if (!plus) return null;
  return decodeXorArray(
    plus[1]!.split(",").map((n) => Number(n.trim())),
    Number(plus[2]),
    Number(plus[3]),
  );
}

function m3u8FromText(source: string): string | null {
  if (!source.includes(".m3u8")) return null;
  const signed = source.match(/SIGNED_URL\s*=\s*"([^"]+\.m3u8[^"]*)"/)?.[1];
  if (signed) return signed;
  const fromVar = source.match(/url\s*=\s*"([^"]+\.m3u8[^"]*)"/)?.[1];
  if (fromVar) return fromVar;
  return source.match(/https:\/\/[^"'\\\s]+\.m3u8[^"'\\\s]*/)?.[0] ?? null;
}

export function extractEpiembedsM3u8(html: string): string | null {
  return m3u8FromText(deobfuscateXorScript(html) ?? html);
}

export function extractEpiembedsMeta(html: string): Record<string, string> {
  const plain = deobfuscateXorScript(html) ?? "";
  const meta: Record<string, string> = {};
  const channelId = html.match(/data-id="([^"]+)"/)?.[1];
  if (channelId) meta.channelId = channelId;
  const url = extractEpiembedsM3u8(html) ?? "";
  const expires = url.match(/\/(1[0-9]{9})\//)?.[1];
  if (expires) meta.expiresAt = expires;
  const token = plain.match(/token:\s*"([^"]+)"/)?.[1];
  if (token) meta.token = token;
  return meta;
}

const HUB_ENCRYPTED_BLOCK_RE =
  /const ENCRYPTED_CONFIG = \{[\s\S]*?cipher:\s*'([^']+)'[\s\S]*?key:\s*'([^']+)'[\s\S]*?iv:\s*'([^']+)'/;

export async function decryptHubConfigFromHtml(html: string): Promise<HubConfig | null> {
  if (!html.includes("ENCRYPTED_CONFIG")) return null;
  const match = html.match(HUB_ENCRYPTED_BLOCK_RE);
  if (!match) return null;
  const [, cipher, key, iv] = match;
  try {
    const config = JSON.parse(await aesCbcDecrypt(cipher!, key!, iv!)) as HubConfig;
    if (!config.baseUrl || !config.streamId) return null;
    return config;
  } catch {
    return null;
  }
}

export function buildHubPlayableUrl(config: HubConfig): string | null {
  if (config.initialVideoUrl) return config.initialVideoUrl;
  if (config.initialToken && config.initialCode && config.streamId) {
    return `${config.baseUrl}/${config.initialToken}/${config.initialCode}/${config.streamId}/webm/`;
  }
  return null;
}

const LIVE24_SOURCE_RE = /<source[^>]+src="(https:\/\/[^"]+\/webm\/[^"]*)"/i;
const LIVE24_STREAM_ID_RE = /var\s+streamId\s*=\s*"(\d+)"/;
const LIVE24_BASE_URL_RE = /var\s+baseUrl\s*=\s*"((?:\\\/|[^"])+)"/;
const LIVE24_API_URL_RE = /var\s+apiUrl\s*=\s*"((?:\\\/|[^"])+)"/;
const LIVE24_REFRESH_RE = /REFRESH_MS\s*=\s*(\d+)/;

function unescapeJsonUrl(value: string): string {
  return value.replace(/\\\//g, "/");
}

export function extractLivelive24Webm(html: string): string | null {
  if (!html.includes("/webm/")) return null;
  return html.match(LIVE24_SOURCE_RE)?.[1] ?? null;
}

export function extractLivelive24Meta(html: string): Record<string, string> {
  const meta: Record<string, string> = {};
  const streamId = html.match(LIVE24_STREAM_ID_RE)?.[1];
  const baseUrl = html.match(LIVE24_BASE_URL_RE)?.[1];
  const apiUrl = html.match(LIVE24_API_URL_RE)?.[1];
  const refreshMs = html.match(LIVE24_REFRESH_RE)?.[1];
  if (streamId) meta.streamId = streamId;
  if (baseUrl) meta.baseUrl = unescapeJsonUrl(baseUrl);
  if (apiUrl) meta.apiUrl = unescapeJsonUrl(apiUrl);
  if (refreshMs) meta.refreshMs = refreshMs;
  return meta;
}

const WIDE_STREAM_URL_RE = /streamUrl:\s*"((?:\\\/|[^"])+)"/;
const WIDE_EXPIRES_IN_RE = /tokenExpiresIn:\s*(\d+)/;

export function extractWideiptvM3u8(html: string): string | null {
  if (!html.includes("streamUrl")) return null;
  const raw = html.match(WIDE_STREAM_URL_RE)?.[1];
  if (!raw) return null;
  return raw.replace(/\\\//g, "/");
}

export function extractWideiptvMeta(html: string): Record<string, string> {
  const meta: Record<string, string> = {};
  const slug = html.match(/channelSlug:\s*"([^"]+)"/)?.[1];
  if (slug) meta.slug = slug;
  const expiresIn = html.match(WIDE_EXPIRES_IN_RE)?.[1];
  if (expiresIn) meta.refreshMs = String(Number(expiresIn) * 1000);
  const url = extractWideiptvM3u8(html);
  const token = url?.match(/[?&]token=([^&]+)/)?.[1];
  if (token) {
    meta.token = decodeURIComponent(token);
    try {
      const payload = base64ToText((meta.token.split(".")[0] ?? "") + "==");
      const unix = payload.split("|").pop();
      if (unix && /^\d{10}$/.test(unix)) meta.expiresAt = unix;
    } catch {
      /* ignore malformed token */
    }
  }
  return meta;
}

function decodeChunk(value: string): string {
  return base64ToText(value);
}

export function extractCdnLiveTvM3u8(html: string): string | null {
  if (!html.includes("atob(")) return null;
  const decoder = html.match(/function\s+(\w+)\(s\)\{[\s\S]{0,260}?atob\(s\)/)?.[1];
  if (!decoder) return null;
  const vars = new Map<string, string>();
  for (const match of html.matchAll(/var\s+(\w+)='([A-Za-z0-9+/=_-]+)'/g)) {
    vars.set(match[1]!, match[2]!);
  }
  const assignRe = new RegExp(`var\\s+(\\w+)=((?:${decoder}\\(\\w+\\)\\+?)+)`, "g");
  for (const assign of html.matchAll(assignRe)) {
    try {
      const url = [...assign[2]!.matchAll(new RegExp(`${decoder}\\((\\w+)\\)`, "g"))]
        .map((part) => decodeChunk(vars.get(part[1]!) ?? ""))
        .join("");
      if (url.includes(".m3u8")) return url;
    } catch {
      /* try the next assignment */
    }
  }
  return null;
}

export function extractCdnLiveTvMeta(playableUrl: string): Record<string, string> {
  const token = playableUrl.match(/[?&]token=([^&]+)/)?.[1];
  if (!token) return {};
  try {
    const decoded = base64ToText(decodeURIComponent(token));
    const millis = decoded.split(":")[1];
    if (millis && /^\d{13}$/.test(millis)) {
      return { expiresAt: String(Math.floor(Number(millis) / 1000)) };
    }
    if (millis && /^\d{10}$/.test(millis)) {
      return { expiresAt: millis };
    }
  } catch {
    /* ignore */
  }
  return {};
}

const IGNITE_FN_RE = /player\.load\(\{source:\s*(\w+)\(\)/;

export function extractIgniteShipM3u8(html: string): string | null {
  if (!html.includes("player.load(")) return null;
  const fn = html.match(IGNITE_FN_RE)?.[1];
  if (!fn) return null;
  const body = html.match(new RegExp(`function ${fn}\\(\\)\\s*\\{([\\s\\S]*?)\\n\\s*\\}`))?.[1];
  if (!body) return null;
  const chars = body.match(/return\(\[([^\]]+)\]/)?.[1];
  if (!chars) return null;
  const base = [...chars.matchAll(/"([^"]*)"/g)].map((part) => part[1]).join("");
  const spanId = body.match(/getElementById\("([^"]+)"\)/)?.[1];
  const span = spanId
    ? html.match(new RegExp(`id=["']${spanId}["'][^>]*>([^<]*)`))?.[1] ?? ""
    : "";
  const url = (base + span).replace(/\\\//g, "/");
  return url.startsWith("http") && url.includes(".m3u8") ? url : null;
}

// Clappr-backed players (e.g. luvas.click) embed a plain JSON config:
//   const CONFIG={"urls":["https://cdn.example/live/index.m3u8?..."],...};
const CLAPPR_CONFIG_RE = /const\s+(?:window\.)?CONFIG\s*=\s*(\{[\s\S]*?\});/;

export interface ClapprConfig {
  urls: string[];
  expires?: string;
}

export function extractClapprConfig(html: string): ClapprConfig | null {
  if (!html.includes("CONFIG")) return null;
  const raw = html.match(CLAPPR_CONFIG_RE)?.[1];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { urls?: unknown; expires?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.urls)) return null;
    const urls = parsed.urls.filter((url): url is string => typeof url === "string" && /^https?:\/\//i.test(url));
    if (urls.length === 0) return null;
    const expires =
      typeof parsed.expires === "number" || typeof parsed.expires === "string"
        ? String(parsed.expires)
        : undefined;
    return expires ? { urls, expires } : { urls };
  } catch {
    return null;
  }
}

export function extractClapprStream(html: string): string | null {
  return extractClapprConfig(html)?.urls[0] ?? null;
}

const DADDY3_ATOB_RE = /atob\('([^']+)'\)/;
const DADDY3_M3U8_RE = /https:\/\/[^"'`\s]+\/three\/secure\/[0-9a-f]{32}\/\d+\/premium\d+\/index\.m3u8/;

export function extractDaddy3M3u8(html: string): string | null {
  if (!html.includes("atob(") && !html.includes("three/secure")) return null;
  const b64 = html.match(DADDY3_ATOB_RE)?.[1];
  if (b64) {
    try {
      const url = base64ToText(b64);
      if (url.startsWith("http") && url.includes(".m3u8")) return url;
    } catch {
      return null;
    }
  }
  return html.match(DADDY3_M3U8_RE)?.[0] ?? null;
}

export function extractDaddy3Meta(html: string): Record<string, string> {
  const token = html.match(/token:\s*"([^"]+)"/)?.[1];
  const channelId = html.match(/channelId:\s*"([^"]+)"/)?.[1];
  const announce = html.match(/announce:\s*"([^"]+)"/)?.[1];
  const meta: Record<string, string> = {};
  if (token) meta.token = token;
  if (channelId) meta.channelId = channelId;
  if (announce) meta.announce = announce;
  return meta;
}

// ---------------------------------------------------------------------------
// Scripted hop pages (wikisport / blogger-player)
// ---------------------------------------------------------------------------

export function extractWikiSportLiveId(html: string): string | null {
  return html.match(/fid\s*=\s*["']([^"']+)["']/)?.[1] ?? null;
}

export function buildWikiPhpUrl(liveId: string): string {
  return `https://igniteandship.com/wiki.php?player=desktop&live=${encodeURIComponent(liveId)}`;
}

export function isWikiSportPage(url: string): boolean {
  return url.includes("wikisport.info");
}

export function extractBloggerZdecUrl(html: string): string | null {
  const zdec = html.match(/zdec\s*=\s*"([^"]+)"/)?.[1];
  if (!zdec) return null;
  try {
    const script = base64ToText(zdec);
    const inner = script.match(/atob\('([^']+)'\)/)?.[1];
    if (!inner) return null;
    const url = base64ToText(inner).trim();
    return url.startsWith("http") ? url : null;
  } catch {
    return null;
  }
}

export function isBloggerPlayerPage(url: string): boolean {
  return url.includes("blogspot.com");
}

// ---------------------------------------------------------------------------
// Async extractors (network)
// ---------------------------------------------------------------------------

const PP_RE = /PP\s*=\s*"([^"]+)"/;
const CH_RE = /CH\s*=\s*"([^"]+)"/;

export function extractMatchoraPass(html: string): string | null {
  if (!html.includes("PP")) return null;
  return html.match(PP_RE)?.[1] ?? null;
}

export async function extractMatchoraPlayable(
  html: string,
  embedUrl: string,
  net: ResolveNetwork,
): Promise<PlayableResult | null> {
  const pp = extractMatchoraPass(html);
  if (!pp) return null;
  const chMatch = html.match(CH_RE)?.[1] ?? embedUrl.match(/\/channel\/([^\/\?]+)/)?.[1];
  if (!chMatch) return null;

  const hosts: string[] = [];
  const pushHost = (host: string) => {
    const normalized = host.replace(/\/+$/, "");
    if (normalized && !hosts.includes(normalized)) hosts.push(normalized);
  };
  try {
    const embedHost = new URL(embedUrl).origin;
    if (/^https?:\/\/matchora\./i.test(embedHost)) pushHost(embedHost);
  } catch {
    /* ignore malformed embed URL */
  }
  for (const host of ["https://matchora.st", "https://matchora.pro", "https://matchora.to"]) pushHost(host);

  const resultFor = (data: { url?: string; expires_in?: number; pp?: string }): PlayableResult => {
    const expiresAt = String(Math.floor(Date.now() / 1000) + (data.expires_in ?? 600));
    return {
      playableUrl: data.url!,
      mimeType: "application/x-mpegURL",
      meta: {
        family: "matchora",
        expiresAt,
        channel: chMatch,
        nextPp: data.pp ?? pp,
      },
    };
  };

  let pending: PlayableResult | null = null;
  for (const host of hosts) {
    try {
      const data = await net.getJson<{
        ready?: boolean;
        url?: string;
        expires_in?: number;
        pp?: string;
        reason?: string;
      }>(`${host}/api/play/${encodeURIComponent(chMatch)}?pp=${encodeURIComponent(pp)}`, {
        Referer: embedUrl,
        Origin: host,
        "User-Agent": USER_AGENT,
      });
      if (typeof data.url !== "string" || !/^https?:\/\//i.test(data.url)) continue;
      // The API now returns a warming/capacity URL before ready=true. Prefer
      // an immediately-ready host, otherwise return the first URL we saw so the
      // relay can attempt it (a 404 "warming" simply cascades to other players).
      if (data.ready) return resultFor(data);
      if (!pending) pending = resultFor(data);
    } catch {
      continue;
    }
  }
  return pending;
}

export function decodeEhgembxeScript(html: string): string | null {
  if (!html.includes("=[")) return null;
  // Match the numeric array + two keys directly in the document instead of
  // first extracting and slicing every <script> block (much less CPU/memory on
  // large embed pages).
  const re = /var\s+(\w+)=\[([0-9,]+)\],\s*\w+=(\d+),\s*\w+=(\d+),/g;
  for (const match of html.matchAll(re)) {
    const nums = match[2]!.split(",").map(Number);
    if (nums.length > 500) {
      const xor = Number(match[3]);
      const sub = Number(match[4]);
      return nums.map((n) => String.fromCharCode(((n ^ xor) - sub + 256) % 256)).join("");
    }
  }
  return null;
}

export async function extractEhgembxePlayable(
  html: string,
  embedUrl: string,
  net: ResolveNetwork,
): Promise<PlayableResult | null> {
  const decoded = decodeEhgembxeScript(html);
  if (!decoded) return null;
  const ticketUrl = decoded.match(/"ticketUrl"\s*:\s*"([^"]+)"/)?.[1];
  if (!ticketUrl) return null;
  try {
    const { bytes, status } = await net.getBytes(ticketUrl, {
      "User-Agent": USER_AGENT,
      Referer: embedUrl || "https://ehgembxe.cfd/",
    });
    if (status < 200 || status >= 300 || bytes.length < 2) return null;
    const tk = ticketUrl.substring(ticketUrl.lastIndexOf("/") + 1);
    const seed = bytes[0]!;
    let streamUrl = "";
    for (let i = 1; i < bytes.length; i++) {
      streamUrl += String.fromCharCode(bytes[i]! ^ tk.charCodeAt((i - 1) % tk.length) ^ ((seed + i - 1) & 255));
    }
    if (!streamUrl.startsWith("http")) return null;
    const expiresMatch = streamUrl.match(/\/(\d{10})\//);
    return {
      playableUrl: streamUrl,
      mimeType: "application/x-mpegURL",
      meta: {
        family: "ehgembxe",
        expiresAt: expiresMatch?.[1] ?? "",
      },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export async function extractAsyncPlayable(
  html: string,
  embedUrl: string,
  net: ResolveNetwork,
): Promise<PlayableResult | null> {
  const matchora = await extractMatchoraPlayable(html, embedUrl, net);
  if (matchora) return matchora;
  const ehgembxe = await extractEhgembxePlayable(html, embedUrl, net);
  if (ehgembxe) return ehgembxe;
  return null;
}

export async function extractPlayableFromHtml(html: string): Promise<PlayableResult | null> {
  const dembed = extractDembedStream(html);
  if (dembed) {
    return {
      playableUrl: dembed.playableUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "dembed", edge: dembed.edge, slug: dembed.slug },
    };
  }
  const tiestepUrl = extractTiestepM3u8(html);
  if (tiestepUrl) {
    return {
      playableUrl: tiestepUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "tiestep", ...extractTiestepMeta(html) },
    };
  }
  const clappr = extractClapprConfig(html);
  if (clappr) {
    const expires = clappr.expires ?? clappr.urls[0]!.match(/[?&]e=(\d+)/)?.[1];
    return {
      playableUrl: clappr.urls[0]!,
      mimeType: "application/x-mpegURL",
      meta: { family: "clappr", ...(expires ? { expiresAt: expires } : {}) },
    };
  }
  const epiUrl = extractEpiembedsM3u8(html);
  if (epiUrl) {
    return {
      playableUrl: epiUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "epiembeds", ...extractEpiembedsMeta(html) },
    };
  }
  const hubConfig = await decryptHubConfigFromHtml(html);
  if (hubConfig) {
    const playableUrl = buildHubPlayableUrl(hubConfig);
    if (playableUrl) {
      return {
        playableUrl,
        mimeType: "video/webm",
        meta: { family: "hub", streamId: hubConfig.streamId, baseUrl: hubConfig.baseUrl },
      };
    }
  }
  const live24 = extractLivelive24Webm(html);
  if (live24) {
    return {
      playableUrl: live24,
      mimeType: "video/webm",
      meta: { family: "livelive24", ...extractLivelive24Meta(html) },
    };
  }
  const wideUrl = extractWideiptvM3u8(html);
  if (wideUrl) {
    return {
      playableUrl: wideUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "wideiptv", ...extractWideiptvMeta(html) },
    };
  }
  const cdnUrl = extractCdnLiveTvM3u8(html);
  if (cdnUrl) {
    return {
      playableUrl: cdnUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "cdnlivetv", ...extractCdnLiveTvMeta(cdnUrl) },
    };
  }
  const igniteUrl = extractIgniteShipM3u8(html);
  if (igniteUrl) {
    return { playableUrl: igniteUrl, mimeType: "application/x-mpegURL", meta: { family: "ignite" } };
  }
  const daddyUrl = extractDaddy3M3u8(html);
  if (daddyUrl) {
    return {
      playableUrl: daddyUrl,
      mimeType: "application/x-mpegURL",
      meta: { family: "daddy3", ...extractDaddy3Meta(html) },
    };
  }
  return null;
}

export type ResolveContext = {
  channelId: number;
  server: PlayerServer;
  embedUrl: string;
  playerUrl?: string;
};

export async function resolveFromHtml(
  embedHtml: string,
  ctx: ResolveContext,
  net: ResolveNetwork,
): Promise<ResolvedStream> {
  const resolved = await extractPlayableFromHtml(embedHtml);
  if (resolved) {
    return { ...ctx, ...resolved };
  }
  const asyncResolved = await extractAsyncPlayable(embedHtml, ctx.embedUrl, net);
  if (asyncResolved) {
    return { ...ctx, ...asyncResolved };
  }
  throw new Error(`no playable stream in ${ctx.server} embed`);
}
