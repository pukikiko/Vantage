// XMLTV EPG ingestion, channel matching and proxying.
//
// Vantage exposes a capability-keyed XMLTV guide for every playlist feed and for
// the combined "all playlists" feed. Sources can be configured per playlist
// (or discovered from an M3U `url-tvg` header), with built-in defaults for the
// DaddyLive plugin and the Japan/South Korea presets. Upstream XMLTV channel
// ids rarely match Vantage `tvg-id`s, so channels are matched by exact id,
// base id before an `@feed` suffix, and normalized display name/aliases, then
// the programme list is filtered to the requested channels and rewritten to
// the channel's Vantage EPG id.

import { checkHttpUrl } from "./http";
import type { Env } from "./env";

export const MAX_EPG_SOURCES = 8;
const MAX_EPG_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_EPG_DECOMPRESSED_BYTES = 96 * 1024 * 1024;
const EPG_SOURCE_TIMEOUT_MS = 25_000;
const EPG_PAST_HOURS = 6;
const EPG_FUTURE_HOURS = 72;
const EPG_CACHE_TTL_SECONDS = 30 * 60;
// Bump when matching/rewriting behavior changes so existing cached guides and
// stored status are invalidated even if channels/sources are unchanged.
const EPG_GUIDE_REVISION = 2;
const EPG_FETCH_USER_AGENT =
  "Mozilla/5.0 (compatible; VantageEPG/1.0; +https://workers.cloudflare.com/)";

export const DADDYLIVE_EPG_SOURCE =
  "https://raw.githubusercontent.com/Mikoshi-nyudo/dlhd/main/epgs/daddylive-channels-epg.xml.gz";

// The pre-filtered DaddyLive guide covers most channels, but some channels are
// missing from it (or only have an empty channel entry). These smaller
// epgshare01 UK/Ireland ripper files fill in a useful slice of the rest while
// staying comfortably within the Worker CPU budget. Channels with listings
// from an earlier source are never overwritten. Larger sources (US2/CA2) can
// still be added per playlist via custom `epgUrls`.
export const DADDYLIVE_FALLBACK_EPG_SOURCES = [
  "https://epgshare01.online/epgshare01/epg_ripper_UK1.xml.gz",
  "https://epgshare01.online/epgshare01/epg_ripper_IE1.xml.gz",
];

export const DADDYLIVE_EPG_SOURCES = [DADDYLIVE_EPG_SOURCE, ...DADDYLIVE_FALLBACK_EPG_SOURCES];

// Country-targeted auto sources. Both Open-EPG and epg.lat use XMLTV ids that
// mostly follow the iptv-org `<Name>.<country>` convention, and their display
// names cover a good share of the iptv-org country playlists. DaddyLive uses
// the pre-filtered upstream guide instead (see DADDYLIVE_EPG_SOURCE).
export const COUNTRY_EPG_SOURCES: Record<string, string[]> = {
  jp: [
    "https://www.open-epg.com/files/japan.xml.gz",
    "https://epg.lat/files/jp.xml.gz",
  ],
  kr: [
    "https://www.open-epg.com/files/korea.xml.gz",
    "https://epg.lat/files/kr.xml.gz",
  ],
};

// Explicit iptv-org tvg-id → upstream XMLTV id aliases where the source uses a
// different id/name convention (e.g. Open-EPG's romanized Japanese feed names).
const EPG_ID_ALIASES: Record<string, string[]> = {
  "NHKGeneralTV.jp": ["NHK1.jp", "1NHK1.jp"],
  "TVTokyo.jp": ["TerebiDongJing1.jp"],
  "Weathernews.jp": ["LiVE.jp"],
};

export interface EpgChannel {
  /** XMLTV channel id used by Vantage M3U output (`tvg-id`, falling back to channel id). */
  epgId: string;
  name: string;
  tvgName?: string | null;
  groupTitle?: string | null;
}

export interface EpgSourceTask {
  url: string;
  /** Channels eligible to be matched against this source. */
  channels: EpgChannel[];
}

export interface EpgSourceStats {
  url: string;
  ok: boolean;
  error?: string;
  channels?: number;
  matchedChannels?: number;
  programmes?: number;
}

export interface EpgStats {
  generatedAt: string;
  totalChannels: number;
  /** Channels mapped to at least one source channel, even if no programme remains in the window. */
  mappedChannels: number;
  /** Channels with at least one programme in the output window. */
  matchedChannels: number;
  programmes: number;
  sources: EpgSourceStats[];
}

export interface EpgBuildResult {
  xml: string;
  stats: EpgStats;
  version: string;
}

export interface PlaylistEpgConfig {
  pluginId?: string | null;
  sourceUrl?: string | null;
  epgUrls?: string[] | null;
}

// ---------------------------------------------------------------------------
// Source selection
// ---------------------------------------------------------------------------

const COUNTRY_IN_TVG_ID_RE = /\.([a-z]{2})(?:@|$)/i;
const COUNTRY_IN_URL_RE = /\/countries\/([a-z]{2})(?:\.m3u8?)?(?:[?#]|$)/i;

/** Resolve sources for one playlist: explicit URLs win, otherwise built-in auto sources. */
export function resolvePlaylistEpgSources(config: PlaylistEpgConfig, channels: EpgChannel[]): string[] {
  const explicit = (config.epgUrls ?? []).map((url) => url.trim()).filter(Boolean);
  if (explicit.length) return dedupeStrings(explicit).slice(0, MAX_EPG_SOURCES);

  if (config.pluginId === "daddylive") return [...DADDYLIVE_EPG_SOURCES];

  const codes = new Set<string>();
  for (const channel of channels) {
    const match = COUNTRY_IN_TVG_ID_RE.exec(channel.epgId);
    if (match) codes.add(match[1]!.toLowerCase());
  }
  if (config.sourceUrl) {
    const match = COUNTRY_IN_URL_RE.exec(config.sourceUrl);
    if (match) codes.add(match[1]!.toLowerCase());
  }

  const out: string[] = [];
  for (const code of codes) {
    const sources = COUNTRY_EPG_SOURCES[code];
    if (!sources) continue;
    for (const source of sources) out.push(source);
  }
  return dedupeStrings(out).slice(0, MAX_EPG_SOURCES);
}

function dedupeStrings(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export interface EpgTaskSource {
  url: string;
  tasks: EpgSourceTask[];
}

/**
 * Build ordered source tasks for a set of channels. Channels are grouped by
 * playlist so custom playlist sources only ever match that playlist's
 * channels; channels assigned to the same source URL are merged.
 */
export function buildEpgTasks(
  playlistGroups: Array<{ config: PlaylistEpgConfig; channels: EpgChannel[] }>,
): EpgSourceTask[] {
  const byUrl = new Map<string, Map<string, EpgChannel>>();
  for (const group of playlistGroups) {
    if (!group.channels.length) continue;
    for (const url of resolvePlaylistEpgSources(group.config, group.channels)) {
      let bucket = byUrl.get(url);
      if (!bucket) {
        bucket = new Map();
        byUrl.set(url, bucket);
      }
      for (const channel of group.channels) {
        if (!bucket.has(channel.epgId)) bucket.set(channel.epgId, channel);
      }
    }
  }
  return [...byUrl.entries()].map(([url, bucket]) => ({ url, channels: [...bucket.values()] }));
}

/**
 * Compute a deterministic version for a guide request. Used as a cache key and
 * to invalidate stored status when channel ids/names/sources change.
 */
export function computeEpgVersion(tasks: EpgSourceTask[], allChannels: EpgChannel[]): string {
  const channels = [...new Map(allChannels.map((channel) => [channel.epgId, channel])).values()]
    .map((channel) => `${channel.epgId}\u0001${channel.name}`)
    .sort();
  const sources = tasks.map((task) => {
    const ids = task.channels.map((channel) => channel.epgId).sort().join(",");
    return `${task.url}\u0001${ids}`;
  });
  const text = `${channels.join("\u0002")}\u0003${sources.join("\u0003")}\u0004${EPG_GUIDE_REVISION}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

// ---------------------------------------------------------------------------
// Channel matching
// ---------------------------------------------------------------------------

const REGION_TOKENS = new Set(
  `usa us uk gb ca canada au australia nz de germany fr france es spain it italy pl poland nl netherlands pt portugal
   tr turkey ru russia in india pk pakistan se sweden dk denmark no norway fi finland be belgium ch switzerland at austria
   ro romania bg bulgaria gr greece hr croatia rs serbia cz czech sk slovakia hu hungary il israel za africa sg singapore
   my malaysia id indonesia ph philippines ie ireland jp japan kr korea mx mexico br brazil brasil ar argentina cl chile
   co colombia pe peru uy uruguay ve venezuela ec ecuador bo bolivia py paraguay do dominican gt guatemala hn honduras
   ni nicaragua cr costa pa panama pr jamaica jm tt bs bb lc af afghanistan ng nigeria ke kenya gh ghana tz tanzania ug uganda
   zm zambia zw zimbabwe eg egypt ma morocco dz algeria tn tunisia sa saudi ae uae qatar qa kw kuwait bh bahrain om oman
   jo jordan lb lebanon sy syria iq iraq ir iran bd bangladesh lk lanka np nepal mm myanmar th thailand vn vietnam kh cambodia
   la laos mn mongolia kz kazakhstan uz uzbekistan ge georgia am armenia az azerbaijan by belarus ua ukraine md moldova lt lithuania
   lv latvia ee estonia si slovenia mk macedonia al albania ba bosnia me montenegro cy cyprus mt malta is iceland lu luxembourg
   arabic english french german italian spanish polish portuguese russian turkish brazilian mexican australian canadian british
   american korean japanese chinese indian pakistani israeli swedish danish norwegian finnish dutch belgian swiss austrian
   romanian bulgarian greek croatian serbian czech slovak hungarian hebrew hindi urdu thai vietnamese indonesian malay
   africa international`.split(/\s+/),
);

const GENERIC_TOKENS = new Set([
  "hd",
  "fhd",
  "uhd",
  "4k",
  "sd",
  "hq",
  "tv",
  "television",
  "channel",
  "network",
  "live",
  "feed",
  "stream",
  "streams",
  "cinema",
  "src01",
  "cjk",
]);

const FEED_SUFFIX_TOKENS = new Set(["east", "west", "pacific", "central", "mountain", "national"]);

const LANGUAGE_TOKENS = new Set(["korean", "english", "japanese", "chinese"]);
const LANGUAGE_CODE_TOKENS = new Set(["ko", "en", "cjk"]);

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#0*39;/g, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
      const n = Number.parseInt(code, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function normalizeTokens(value: string): string[] {
  let text = decodeXmlEntities(value);
  // Split camelCase before lowercasing so `ChannelAKo` / `MBCDrama` become words.
  text = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  text = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  text = text.replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ");
  text = text.replace(/&/g, " and ").replace(/\+/g, " plus ");
  return text.split(/[^a-z0-9]+/).filter(Boolean);
}

function isTrailingNoiseToken(token: string): boolean {
  if (
    REGION_TOKENS.has(token) ||
    GENERIC_TOKENS.has(token) ||
    FEED_SUFFIX_TOKENS.has(token) ||
    LANGUAGE_TOKENS.has(token) ||
    LANGUAGE_CODE_TOKENS.has(token)
  ) {
    return true;
  }
  return /^(us|uk|ca|au|nz|de|fr|es|it|pl|nl|pt|tr|ru|in|pk|se|dk|no|fi|be|ch|at|ro|bg|gr|hr|rs|cz|sk|hu|il|za|sg|my|id|ph|ie|jp|kr|mx|br|ar) ?\d+$/.test(
    token,
  );
}

/**
 * Normalize common channel-name aliases used across EPG providers:
 * Nat Geo → National Geographic, JR → Junior, `U and Dave` → `Dave`, etc.
 */
function applyTokenAliases(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "natgeo") {
      out.push("national", "geographic");
    } else if (token === "nat" && tokens[i + 1] === "geo") {
      out.push("national", "geographic");
      i++;
    } else if (token === "jr") {
      out.push("junior");
    } else if (token === "mysterie") {
      out.push("mystery");
    } else if (token === "one") {
      out.push("1");
    } else if (token === "two") {
      out.push("2");
    } else if (token === "tcm") {
      out.push("turner", "classic", "movies");
    } else if (token === "hgtv") {
      out.push("home", "and", "garden", "television");
    } else if (token === "ahc") {
      out.push("american", "heroes", "channel");
    } else if (token === "wetv") {
      out.push("we");
    } else if (token === "nick" && tokens.length === 1) {
      out.push("nickelodeon");
    } else {
      out.push(token);
    }
  }
  // "U and Dave" / "U and GOLD" are rebranded UK channels; match them by the
  // trailing channel name.
  if (out.length >= 3 && out[0] === "u" && out[1] === "and") return out.slice(2);
  return out;
}

interface NameVariants {
  keys: Map<string, number>;
}

function nameVariants(value: string): NameVariants {
  const keys = new Map<string, number>();
  const add = (parts: string[], quality: number) => {
    const key = parts.join("");
    // Two-character keys are real channels (CW, FX, E4); single letters are
    // too ambiguous to match safely.
    if (key.length < 2) return;
    const score = quality * 1000 + parts.length * 10 + Math.min(key.length, 99);
    if (score > (keys.get(key) ?? -1)) keys.set(key, score);
  };

  const addSet = (rawTokens: string[], quality: number) => {
    const tokens = applyTokenAliases(rawTokens);
    if (!tokens.length) return;
    add(tokens, quality);

    // Trim trailing region/quality/language/generic tokens.
    const trimmed = [...tokens];
    while (trimmed.length && isTrailingNoiseToken(trimmed[trimmed.length - 1]!)) trimmed.pop();
    add(trimmed, Math.max(1, quality - 1));

    // Also ignore generic channel words and language adjectives anywhere.
    const genericRemoved = tokens.filter(
      (token) =>
        !GENERIC_TOKENS.has(token) &&
        !LANGUAGE_TOKENS.has(token) &&
        !LANGUAGE_CODE_TOKENS.has(token) &&
        token !== "and",
    );
    if (genericRemoved.length !== tokens.length) {
      add(genericRemoved, 1);
      const genericTrimmed = [...genericRemoved];
      while (genericTrimmed.length && isTrailingNoiseToken(genericTrimmed[genericTrimmed.length - 1]!)) {
        genericTrimmed.pop();
      }
      add(genericTrimmed, 1);
    }

    if (trimmed.length > 1 && trimmed[0] === "the") add(trimmed.slice(1), Math.max(1, quality - 1));
    if (tokens.length > 1 && tokens[0] === "the") add(tokens.slice(1), Math.max(1, quality - 1));
  };

  addSet(normalizeTokens(value), 3);

  // Parenthetical aliases: "AHC (American Heroes Channel)", "Réseau des
  // Sports (RDS)".
  const bracketMatches = value.matchAll(/[\(\[]([^)\]]+)[\)\]]/g);
  for (const match of bracketMatches) {
    const inner = match[1]?.trim();
    if (inner && inner.length <= 60) addSet(normalizeTokens(inner), 2);
  }
  const prefixStripped = value.replace(/^[A-Za-z0-9&+]{2,6}\s*[-–—:]\s+/, "");
  if (prefixStripped !== value) addSet(normalizeTokens(prefixStripped), 2);

  // Slash/pipe-separated aliases: "MGM+ USA / Epix".
  if (/[\/|]/.test(value)) {
    for (const segment of value.split(/\s*[\/|]\s*/)) {
      if (segment.trim()) addSet(normalizeTokens(segment), 2);
    }
  }

  // Dash-qualified regional feeds: "CTV Two - London/Windsor" → "CTV Two".
  if (/ [-–—] /.test(value)) {
    const head = value.split(/\s+[-–—]\s+/)[0]?.trim();
    if (head) addSet(normalizeTokens(head), 2);
  }

  // Treat "+" (normalized to "plus") as "and" for names like
  // "Crime+ Investigation" vs "Crime and Investigation".
  const base = applyTokenAliases(normalizeTokens(value));
  if (base.includes("plus")) addSet(base.map((token) => (token === "plus" ? "and" : token)), 2);
  // "Starz Kids & Family" vs "Starz Kids HD".
  if (base.length >= 3 && base.at(-2) === "and" && base.at(-1) === "family") {
    addSet(base.slice(0, -2), 2);
  }

  return { keys };
}

interface TargetCandidate {
  channel: EpgChannel;
  idKeys: string[];
  variants: Map<string, number>;
}

interface TargetMatcher {
  byId: Map<string, TargetCandidate>;
  byIdLower: Map<string, TargetCandidate>;
  byName: Map<string, Array<{ candidate: TargetCandidate; score: number }>>;
  /** Targets that already received at least one programme in this source task. */
  locked: Set<string>;
}

function buildTargetMatcher(candidates: EpgChannel[]): TargetMatcher {
  const byId = new Map<string, TargetCandidate>();
  const byIdLower = new Map<string, TargetCandidate>();
  const byName = new Map<string, Array<{ candidate: TargetCandidate; score: number }>>();
  const locked = new Set<string>();

  for (const channel of candidates) {
    const base = channel.epgId.includes("@") ? channel.epgId.slice(0, channel.epgId.indexOf("@")) : channel.epgId;
    const idKeys = [...new Set([channel.epgId, base, ...(EPG_ID_ALIASES[base] ?? [])].filter(Boolean))];
    const variants = new Map<string, number>();
    for (const name of [channel.name, channel.tvgName ?? ""].filter(Boolean)) {
      for (const [key, score] of nameVariants(name).keys) {
        if (score > (variants.get(key) ?? -1)) variants.set(key, score);
      }
    }
    const candidate: TargetCandidate = { channel, idKeys, variants };
    for (const key of idKeys) {
      if (!byId.has(key)) byId.set(key, candidate);
      if (!byIdLower.has(key.toLowerCase())) byIdLower.set(key.toLowerCase(), candidate);
    }
    for (const [key, score] of variants) {
      const list = byName.get(key);
      if (list) list.push({ candidate, score });
      else byName.set(key, [{ candidate, score }]);
    }
  }

  return { byId, byIdLower, byName, locked };
}

/**
 * Match one XMLTV source channel to the still-unmapped target channels. Exact
 * id / base-id matches take priority over normalized display-name keys.
 */
function matchSourceChannelToTargets(channel: SourceChannel, matcher: TargetMatcher): string[] {
  const exact = matcher.byId.get(channel.id) ?? matcher.byIdLower.get(channel.id.toLowerCase());
  if (exact) {
    if (matcher.locked.has(exact.channel.epgId)) return [];
    return [exact.channel.epgId];
  }

  const sourceVariants = new Map<string, number>();
  for (const name of [channel.id, ...channel.names]) {
    const adjusted = name === channel.id ? 5 : 0;
    for (const [key, score] of nameVariants(name).keys) {
      const value = score + adjusted;
      if (value > (sourceVariants.get(key) ?? -1)) sourceVariants.set(key, value);
    }
  }

  const bestByCandidate = new Map<TargetCandidate, number>();
  for (const [key, sourceScore] of sourceVariants) {
    const hits = matcher.byName.get(key);
    if (!hits) continue;
    for (const hit of hits) {
      if (matcher.locked.has(hit.candidate.channel.epgId)) continue;
      const combined = sourceScore + hit.score;
      if (combined > (bestByCandidate.get(hit.candidate) ?? -1)) {
        bestByCandidate.set(hit.candidate, combined);
      }
    }
  }
  if (!bestByCandidate.size) return [];

  // Keep the strongest matches so a weak generic key cannot attach unrelated
  // channels when a more specific name matched. Ties cover duplicate channel
  // names across playlists. Mapping is only locked once a programme is emitted,
  // so a channel definition without listings cannot shadow a later source.
  let top = -1;
  for (const score of bestByCandidate.values()) if (score > top) top = score;
  const out: string[] = [];
  for (const [candidate, score] of bestByCandidate) {
    if (score < top - 1) continue;
    if (matcher.locked.has(candidate.channel.epgId)) continue;
    out.push(candidate.channel.epgId);
  }
  return out;
}

// ---------------------------------------------------------------------------
// XMLTV streaming scan
// ---------------------------------------------------------------------------

const XMLTV_ELEMENT_RE = /<(channel|programme)\b/g;

interface XmltvElement {
  tag: "channel" | "programme";
  block: string;
}

async function* iterXmltvElements(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<XmltvElement> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let totalBytes = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_EPG_DECOMPRESSED_BYTES) {
        throw new Error("EPG source is too large");
      }
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        XMLTV_ELEMENT_RE.lastIndex = 0;
        const match = XMLTV_ELEMENT_RE.exec(buffer);
        if (!match) {
          // Retain a small suffix so a tag split across chunks is not lost.
          if (buffer.length > 64) buffer = buffer.slice(-64);
          break;
        }
        const start = match.index;
        if (start > 0) buffer = buffer.slice(start);
        const tag = match[1] as "channel" | "programme";
        const closeTag = `</${tag}>`;

        // Self-closing element (rare, but valid XMLTV for empty channel tags).
        const openEnd = buffer.indexOf(">");
        if (openEnd === -1) break;
        if (buffer[openEnd - 1] === "/") {
          const block = buffer.slice(0, openEnd + 1);
          buffer = buffer.slice(openEnd + 1);
          yield { tag, block };
          continue;
        }

        const closeIndex = buffer.indexOf(closeTag);
        if (closeIndex === -1) {
          if (buffer.length > 4 * 1024 * 1024) throw new Error("Malformed XMLTV source");
          break;
        }
        const end = closeIndex + closeTag.length;
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end);
        yield { tag, block };
      }
    }

    buffer += decoder.decode();
    if (buffer.length) {
      XMLTV_ELEMENT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = XMLTV_ELEMENT_RE.exec(buffer))) {
        const tag = match[1] as "channel" | "programme";
        const closeTag = `</${tag}>`;
        const closeIndex = buffer.indexOf(closeTag, match.index);
        if (closeIndex === -1) break;
        const end = closeIndex + closeTag.length;
        yield { tag, block: buffer.slice(match.index, end) };
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
}

function attribute(block: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(block);
  if (!match) return null;
  return decodeXmlEntities(match[2] ?? match[3] ?? "");
}

interface SourceChannel {
  id: string;
  names: string[];
}

function parseChannelBlock(block: string): SourceChannel | null {
  const id = attribute(block, "id");
  if (!id) return null;
  const names: string[] = [];
  const re = /<display-name\b[^>]*>([\s\S]*?)<\/display-name>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block))) {
    const value = decodeXmlEntities(match[1]!.trim());
    if (value) names.push(value);
  }
  return { id, names };
}

function parseProgrammeTime(value: string | null): number | null {
  if (!value) return null;
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function rewriteProgrammeChannel(block: string, epgId: string): string | null {
  const replaced = block.replace(/\bchannel\s*=\s*("([^"]*)"|'([^']*)')/i, `channel="${escapeXmlAttribute(epgId)}"`);
  if (replaced === block && !/\bchannel\s*=/i.test(block)) return null;
  return replaced;
}

// ---------------------------------------------------------------------------
// Source fetching
// ---------------------------------------------------------------------------

function isGzip(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

interface FetchedSource {
  stream: ReadableStream<Uint8Array>;
}

async function fetchEpgSource(env: Env, url: string): Promise<FetchedSource> {
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const check = checkHttpUrl(url, allowPrivate);
  if (!check.ok || !check.url) throw new Error(check.error ?? "Invalid EPG source URL");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EPG_SOURCE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(check.url.toString(), {
      method: "GET",
      headers: {
        "user-agent": EPG_FETCH_USER_AGENT,
        accept: "application/xml,application/gzip,application/octet-stream,text/xml,*/*",
      },
      redirect: "follow",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`HTTP ${response.status}`);
  }
  if (!response.body) throw new Error("Empty EPG source");

  const reader = response.body.getReader();
  let prefix: Uint8Array[] = [];
  let prefixBytes = 0;
  let total = 0;
  let done = false;
  while (prefixBytes < 2 && !done) {
    const chunk = await reader.read();
    if (chunk.done) {
      done = true;
      break;
    }
    if (!chunk.value || !chunk.value.byteLength) continue;
    prefix.push(chunk.value);
    prefixBytes += chunk.value.byteLength;
    total += chunk.value.byteLength;
    if (total > MAX_EPG_SOURCE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("EPG source is too large");
    }
  }
  const firstByte = prefix[0]?.[0] ?? 0;
  const secondByte = prefix[0]?.[1] ?? prefix[1]?.[0] ?? 0;
  const gzip = firstByte === 0x1f && secondByte === 0x8b;

  let stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      for (const chunk of prefix) streamController.enqueue(chunk);
      prefix = [];
      if (done) streamController.close();
    },
    async pull(streamController) {
      try {
        while (true) {
          const { value, done: finished } = await reader.read();
          if (finished) {
            streamController.close();
            return;
          }
          if (!value || !value.byteLength) continue;
          total += value.byteLength;
          if (total > MAX_EPG_SOURCE_BYTES) {
            streamController.error(new Error("EPG source is too large"));
            await reader.cancel().catch(() => undefined);
            return;
          }
          streamController.enqueue(value);
          return;
        }
      } catch (error) {
        streamController.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => undefined);
    },
  });
  if (gzip) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  return { stream };
}

// ---------------------------------------------------------------------------
// Guide building
// ---------------------------------------------------------------------------

export interface EpgCompressedBuildResult {
  gzip: Uint8Array;
  stats: EpgStats;
  version: string;
}

/**
 * Build the guide and compress it directly through a streaming gzip
 * CompressionStream. Programmes are written in bounded batches instead of
 * assembling a multi-megabyte XML string first, keeping Worker memory usage
 * low even for the 900-channel DaddyLive guide.
 */
export async function buildEpgGuideCompressed(
  env: Env,
  allChannels: EpgChannel[],
  tasks: EpgSourceTask[],
  options: { nowMs?: number } = {},
): Promise<EpgCompressedBuildResult> {
  const nowMs = options.nowMs ?? Date.now();
  const windowStart = nowMs - EPG_PAST_HOURS * 60 * 60 * 1000;
  const windowEnd = nowMs + EPG_FUTURE_HOURS * 60 * 60 * 1000;

  const targetChannels: EpgChannel[] = [];
  const seenEpgIds = new Set<string>();
  for (const channel of allChannels) {
    if (!channel.epgId || seenEpgIds.has(channel.epgId)) continue;
    seenEpgIds.add(channel.epgId);
    targetChannels.push(channel);
  }

  const mapped = new Set<string>();
  const channelsWithProgrammes = new Set<string>();
  const sourceStats: EpgSourceStats[] = [];
  const generatedAt = new Date(nowMs).toISOString();

  const compression = new CompressionStream("gzip");
  const writer = compression.writable.getWriter();
  const encoder = new TextEncoder();
  const gzipPromise = (async () => {
    const reader = compression.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  })();

  let batch: string[] = [];
  let batchChars = 0;
  const flush = async () => {
    if (!batch.length) return;
    const text = batch.join("");
    batch = [];
    batchChars = 0;
    await writer.write(encoder.encode(text));
  };
  const push = async (text: string) => {
    batch.push(text);
    batchChars += text.length;
    if (batchChars >= 64 * 1024) await flush();
  };
  const pushLine = (line = "") => push(`${line}\n`);

  let programmeCount = 0;

  try {
    await pushLine(`<?xml version="1.0" encoding="UTF-8"?>`);
    await pushLine(`<tv generator-info-name="Vantage IPTV Proxy" generated-at="${generatedAt}">`);
    for (const channel of targetChannels) {
      await pushLine(`  <channel id="${escapeXmlAttribute(channel.epgId)}">`);
      await pushLine(`    <display-name>${escapeXmlText(channel.name)}</display-name>`);
      await pushLine(`  </channel>`);
    }

    for (const task of tasks) {
      const candidates = targetChannels.filter(
        (channel) =>
          !mapped.has(channel.epgId) && task.channels.some((eligible) => eligible.epgId === channel.epgId),
      );
      if (!candidates.length) {
        sourceStats.push({ url: task.url, ok: true, channels: 0, matchedChannels: 0, programmes: 0 });
        continue;
      }

      let sourceChannelsCount = 0;
      const sourceToEpgIds = new Map<string, string[]>();
      const matcher = buildTargetMatcher(candidates);
      const ownerByEpgId = new Map<string, string>();
      let taskProgrammes = 0;

      try {
        const fetched = await fetchEpgSource(env, task.url);
        for await (const element of iterXmltvElements(fetched.stream)) {
          if (element.tag === "channel") {
            const parsed = parseChannelBlock(element.block);
            if (!parsed) continue;
            sourceChannelsCount++;
            const matchedIds = matchSourceChannelToTargets(parsed, matcher);
            if (matchedIds.length) {
              const existing = sourceToEpgIds.get(parsed.id);
              if (existing) {
                for (const id of matchedIds) if (!existing.includes(id)) existing.push(id);
              } else {
                sourceToEpgIds.set(parsed.id, matchedIds);
              }
            }
          } else {
            const sourceChannelId = attribute(element.block, "channel");
            if (!sourceChannelId) continue;
            const epgIds = sourceToEpgIds.get(sourceChannelId);
            if (!epgIds || !epgIds.length) continue;
            const start = parseProgrammeTime(attribute(element.block, "start"));
            const stop = parseProgrammeTime(attribute(element.block, "stop"));
            if (start == null) continue;
            const effectiveStop = stop ?? start + 60 * 60 * 1000;
            if (effectiveStop < windowStart || start > windowEnd) continue;
            for (const epgId of epgIds) {
              const owner = ownerByEpgId.get(epgId);
              if (owner && owner !== sourceChannelId) continue;
              const rewritten = rewriteProgrammeChannel(element.block, epgId);
              if (!rewritten) continue;
              if (!owner) {
                // First source channel that actually yields a programme wins
                // and locks the target for the rest of this source task.
                ownerByEpgId.set(epgId, sourceChannelId);
                matcher.locked.add(epgId);
                mapped.add(epgId);
              }
              await pushLine(`  ${rewritten.trim()}`);
              channelsWithProgrammes.add(epgId);
              programmeCount++;
              taskProgrammes++;
            }
          }
        }
        sourceStats.push({
          url: task.url,
          ok: true,
          channels: sourceChannelsCount,
          matchedChannels: matcher.locked.size,
          programmes: taskProgrammes,
        });
      } catch (error) {
        sourceStats.push({
          url: task.url,
          ok: false,
          error: error instanceof Error ? error.message : "Failed to fetch EPG source",
          channels: sourceChannelsCount,
          matchedChannels: matcher.locked.size,
          programmes: taskProgrammes,
        });
      }
    }

    await pushLine(`</tv>`);
    await flush();
    await writer.close();
  } catch (error) {
    try {
      await writer.abort();
    } catch {
      // ignore
    }
    await gzipPromise.catch(() => undefined);
    throw error;
  }

  const gzip = await gzipPromise;
  const stats: EpgStats = {
    generatedAt,
    totalChannels: targetChannels.length,
    mappedChannels: mapped.size,
    matchedChannels: channelsWithProgrammes.size,
    programmes: programmeCount,
    sources: sourceStats,
  };
  return {
    gzip,
    stats,
    version: computeEpgVersion(tasks, allChannels),
  };
}

/** Convenience wrapper returning plain XML (used by tests/tools). */
export async function buildEpgGuide(
  env: Env,
  allChannels: EpgChannel[],
  tasks: EpgSourceTask[],
  options: { nowMs?: number } = {},
): Promise<EpgBuildResult> {
  const built = await buildEpgGuideCompressed(env, allChannels, tasks, options);
  return {
    xml: await decompressGzipText(built.gzip),
    stats: built.stats,
    version: built.version,
  };
}

// ---------------------------------------------------------------------------
// Response caching (in-memory + Cloudflare Cache API)
// ---------------------------------------------------------------------------

interface EpgCacheEntry {
  xml: string;
  gzip: Uint8Array;
  stats: EpgStats;
  expiresAt: number;
}

const memoryCache = new Map<string, EpgCacheEntry>();
const MEMORY_CACHE_MAX_ENTRIES = 8;
// Guides for large plugin playlists can be tens of megabytes; keep only small
// guides in the per-isolate memory map and leave the big ones to the Cache API.
const MEMORY_CACHE_MAX_CHARS = 2 * 1024 * 1024;

export function resetEpgCache(): void {
  memoryCache.clear();
}

function cacheApi(): Cache | null {
  try {
    if (typeof caches !== "undefined" && "default" in caches && caches.default) return caches.default;
  } catch {
    // Cache API is unavailable in some local runtimes.
  }
  return null;
}

function cacheRequest(scopeKey: string, version: string): Request {
  return new Request(`https://vantage-epg.internal/${encodeURIComponent(scopeKey)}/${version}.xml`, {
    method: "GET",
  });
}

function encodeMeta(stats: EpgStats): string {
  return encodeURIComponent(JSON.stringify(stats));
}

function decodeMeta(value: string | null): EpgStats | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(value)) as EpgStats;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export interface EpgCachedResult {
  /** Plain XML when requested (or built for a plain response), otherwise null. */
  xml: string | null;
  /** Gzipped XML bytes; always present after a build or gzip cache hit. */
  gzip: Uint8Array | null;
  stats: EpgStats;
  cacheHit: boolean;
}

/**
 * Load a generated guide from the in-memory/Cache API cache or build it.
 * `force` skips cache reads (used by the admin refresh endpoint). `wantXml`
 * defaults to true; pass false for gzip clients, HEAD requests and admin
 * refreshes so large guides never need to be decompressed.
 */
export async function loadEpgGuide(
  env: Env,
  scopeKey: string,
  version: string,
  channels: EpgChannel[],
  tasks: EpgSourceTask[],
  options: { force?: boolean; nowMs?: number; wantXml?: boolean } = {},
): Promise<EpgCachedResult> {
  const key = `${scopeKey}\u0000${version}`;
  const now = Date.now();
  const wantXml = options.wantXml !== false;

  if (!options.force) {
    const existing = memoryCache.get(key);
    if (existing && existing.expiresAt > now) {
      return {
        xml: wantXml ? existing.xml : null,
        gzip: existing.gzip,
        stats: existing.stats,
        cacheHit: true,
      };
    }
    const api = cacheApi();
    if (api) {
      try {
        const cached = await api.match(cacheRequest(scopeKey, version));
        if (cached) {
          // We store gzip bytes under application/octet-stream to avoid Cache
          // API/runtime auto-compression surprises. Tolerate plain bodies too.
          const bytes = new Uint8Array(await cached.arrayBuffer());
          const stats = decodeMeta(cached.headers.get("x-epg-meta")) ?? {
            generatedAt: cached.headers.get("x-epg-generated-at") ?? new Date().toISOString(),
            totalChannels: channels.length,
            mappedChannels: Number(cached.headers.get("x-epg-mapped") ?? 0),
            matchedChannels: Number(cached.headers.get("x-epg-matched") ?? 0),
            programmes: Number(cached.headers.get("x-epg-programmes") ?? 0),
            sources: [],
          };
          let xml: string | null = null;
          let gzip: Uint8Array | null = null;
          if (isGzip(bytes)) {
            gzip = bytes;
            if (wantXml) xml = await decompressGzipText(bytes);
          } else {
            const decoded = new TextDecoder().decode(bytes);
            if (wantXml) xml = decoded;
            gzip = await gzipText(decoded);
          }
          if (xml) {
            rememberInMemory(key, xml, gzip, stats, now + EPG_CACHE_TTL_SECONDS * 1000);
          }
          return { xml, gzip, stats, cacheHit: true };
        }
      } catch {
        // Fall through to a fresh build.
      }
    }
  }

  const built = await buildEpgGuideCompressed(env, channels, tasks, { nowMs: options.nowMs });
  const gzip = built.gzip;
  const xml = wantXml ? await decompressGzipText(gzip) : null;
  if (xml) rememberInMemory(key, xml, gzip, built.stats, now + EPG_CACHE_TTL_SECONDS * 1000);

  const api = cacheApi();
  if (api) {
    try {
      const headers = new Headers({
        "content-type": "application/octet-stream",
        "cache-control": `public, max-age=${EPG_CACHE_TTL_SECONDS}`,
        "x-epg-meta": encodeMeta(built.stats),
        "x-epg-generated-at": built.stats.generatedAt,
        "x-epg-mapped": String(built.stats.mappedChannels),
        "x-epg-matched": String(built.stats.matchedChannels),
        "x-epg-programmes": String(built.stats.programmes),
      });
      await api.put(cacheRequest(scopeKey, version), new Response(gzip, { status: 200, headers }));
    } catch {
      // Ignore cache write failures.
    }
  }

  return { xml, gzip, stats: built.stats, cacheHit: false };
}

async function decompressGzipText(bytes: Uint8Array): Promise<string> {
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}

function rememberInMemory(
  key: string,
  xml: string,
  gzip: Uint8Array | null,
  stats: EpgStats,
  expiresAt: number,
): void {
  if (xml.length > MEMORY_CACHE_MAX_CHARS || !gzip) return;
  memoryCache.set(key, { xml, gzip, stats, expiresAt });
  while (memoryCache.size > MEMORY_CACHE_MAX_ENTRIES) {
    const oldest = memoryCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    memoryCache.delete(oldest);
  }
}

export async function gzipText(text: string): Promise<Uint8Array> {
  const stream = new Response(text).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---------------------------------------------------------------------------
// M3U `url-tvg` discovery
// ---------------------------------------------------------------------------

/**
 * Pull EPG URLs from an M3U header `url-tvg` / `x-tvg-url` attribute. Relative
 * URLs resolve against `baseUrl`. The result is not validated against the
 * URL-safety policy; callers should filter with `sanitizeEpgUrls`.
 */
export function extractM3uEpgUrls(text: string, baseUrl: string | null = null): string[] {
  const firstLines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/).slice(0, 20);
  const header = firstLines.find((line) => /^#EXTM3U\b/i.test(line));
  if (!header) return [];
  const out: string[] = [];
  const attrRe = /\b(?:url-tvg|x-tvg-url|tvg-url)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(header))) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (!value) continue;
    for (const token of value.split(/[,\s]+/)) {
      const raw = token.trim();
      if (!raw) continue;
      try {
        const resolved = baseUrl ? new URL(raw, baseUrl).toString() : new URL(raw).toString();
        out.push(resolved);
      } catch {
        // ignore invalid URLs
      }
    }
  }
  return dedupeStrings(out).slice(0, MAX_EPG_SOURCES);
}

/** Parse EPG URLs stored as JSON in D1 (defensive). */
export function parseStoredEpgUrls(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const value of parsed) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed || trimmed.length > 1500) continue;
      out.push(trimmed);
      if (out.length >= MAX_EPG_SOURCES) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Validate and normalize admin-supplied EPG source URLs. */
export function sanitizeEpgUrls(
  raw: unknown,
  allowPrivate: boolean,
): { ok: true; urls: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, urls: [] };
  if (!Array.isArray(raw)) return { ok: false, error: "epgUrls must be an array of http(s) URLs" };
  if (raw.length > MAX_EPG_SOURCES) {
    return { ok: false, error: `A playlist can have at most ${MAX_EPG_SOURCES} EPG sources` };
  }
  const urls: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, error: "Each EPG source must be a string URL" };
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > 1500) return { ok: false, error: "EPG source URL must be 1500 characters or fewer" };
    const check = checkHttpUrl(trimmed, allowPrivate);
    if (!check.ok || !check.url) {
      return { ok: false, error: `Invalid EPG source URL: ${check.error ?? "invalid URL"}` };
    }
    urls.push(check.url.toString());
  }
  return { ok: true, urls: dedupeStrings(urls) };
}
