import { checkHttpUrl } from "./http";
import { isRegionId, type RegionId } from "./regions";

export interface ParsedChannel {
  name: string;
  groupTitle: string;
  tvgId: string | null;
  tvgName: string | null;
  tvgLogo: string | null;
  url: string;
  userAgent: string | null;
  referer: string | null;
}

export interface ParseResult {
  channels: ParsedChannel[];
  skipped: number;
}

export interface ParseOptions {
  /** URL the playlist was fetched from, used to resolve relative channel URLs. */
  baseUrl?: string | null;
  /** Allow private / localhost channel URLs (local development only). */
  allowPrivateHosts?: boolean;
}

function cleanText(value: string, maxLength: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function cleanAttribute(value: string, maxLength: number): string {
  return cleanText(value, maxLength).replace(/"/g, "'");
}

function splitExtinf(body: string): { attrs: Record<string, string>; title: string } {
  let comma = -1;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const char = body[i]!;
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ",") {
      comma = i;
      break;
    }
  }
  const attrPart = comma === -1 ? body : body.slice(0, comma);
  const title = comma === -1 ? "" : body.slice(comma + 1).trim();
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s,]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrPart))) {
    const key = match[1]!.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = value.trim();
  }
  return { attrs, title };
}

function nameFromUrl(url: URL): string {
  const segments = url.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  if (last) {
    try {
      const decoded = decodeURIComponent(last);
      if (decoded && decoded.length <= 80) return decoded;
    } catch {
      // fall through to hostname
    }
  }
  return url.hostname;
}

/**
 * Parse an extended M3U / M3U8 playlist into channel records.
 *
 * Supports:
 *  - #EXTINF attributes: tvg-id, tvg-name, tvg-logo, group-title
 *  - #EXTGRP
 *  - #EXTVLCOPT:http-user-agent / http-referrer (and #EXTHTTP JSON)
 *  - relative stream URLs when a base URL is known
 */
export function parseM3U(text: string, options: ParseOptions = {}): ParseResult {
  const allowPrivate = options.allowPrivateHosts === true;
  let base: URL | null = null;
  if (options.baseUrl) {
    try {
      base = new URL(options.baseUrl);
    } catch {
      base = null;
    }
  }

  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  const channels: ParsedChannel[] = [];
  let skipped = 0;

  interface PendingExtInf {
    name: string;
    groupTitle: string;
    tvgId: string | null;
    tvgName: string | null;
    tvgLogo: string | null;
  }
  let pending: PendingExtInf | null = null;
  let pendingGroup = "";
  let pendingUserAgent: string | null = null;
  let pendingReferer: string | null = null;

  const resetPending = () => {
    pending = null;
    pendingGroup = "";
    pendingUserAgent = null;
    pendingReferer = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#")) {
      const upper = line.toUpperCase();
      if (upper.startsWith("#EXTINF")) {
        const colon = line.indexOf(":");
        const body = colon === -1 ? "" : line.slice(colon + 1);
        const { attrs, title } = splitExtinf(body);
        const tvgName = attrs["tvg-name"] ? cleanText(attrs["tvg-name"], 300) : null;
        const displayName = cleanText(title, 300) || tvgName || "";
        pending = {
          name: displayName,
          groupTitle: attrs["group-title"] ? cleanText(attrs["group-title"], 160) : "",
          tvgId: attrs["tvg-id"] ? cleanText(attrs["tvg-id"], 200) : null,
          tvgName,
          tvgLogo: attrs["tvg-logo"] ? cleanText(attrs["tvg-logo"], 1000) : null,
        };
        // Some providers (including iptv-org lists) put per-stream header hints
        // directly on #EXTINF as http-referrer / http-user-agent attributes.
        const attrUa = attrs["http-user-agent"];
        const attrRef = attrs["http-referrer"] ?? attrs["http-referer"];
        if (attrUa) pendingUserAgent = cleanText(attrUa, 400);
        if (attrRef) pendingReferer = cleanText(attrRef, 1000);
      } else if (upper.startsWith("#EXTGRP:")) {
        pendingGroup = cleanText(line.slice(line.indexOf(":") + 1), 160);
      } else if (upper.startsWith("#EXTVLCOPT:")) {
        const opt = line.slice(line.indexOf(":") + 1);
        const eq = opt.indexOf("=");
        if (eq > 0) {
          const key = opt.slice(0, eq).trim().toLowerCase();
          const value = opt.slice(eq + 1).trim();
          if (key === "http-user-agent" && value) pendingUserAgent = cleanText(value, 400);
          if ((key === "http-referrer" || key === "http-referer") && value) pendingReferer = cleanText(value, 1000);
        }
      } else if (upper.startsWith("#EXTHTTP:")) {
        try {
          const parsed = JSON.parse(line.slice(line.indexOf(":") + 1)) as Record<string, unknown>;
          const ua = parsed["User-Agent"] ?? parsed["user-agent"];
          const ref = parsed["Referer"] ?? parsed["referer"] ?? parsed["Referrer"];
          if (typeof ua === "string" && ua.trim()) pendingUserAgent = cleanText(ua, 400);
          if (typeof ref === "string" && ref.trim()) pendingReferer = cleanText(ref, 1000);
        } catch {
          // Ignore malformed #EXTHTTP metadata.
        }
      }
      continue;
    }

    // Non-comment line: stream URL.
    let resolved: URL;
    try {
      resolved = base ? new URL(line, base) : new URL(line);
    } catch {
      skipped++;
      continue;
    }
    const check = checkHttpUrl(resolved.toString(), allowPrivate);
    if (!check.ok || !check.url) {
      skipped++;
      resetPending();
      continue;
    }

    const p = pending as PendingExtInf | null;
    const name = p?.name || p?.tvgName || nameFromUrl(check.url);
    const channel: ParsedChannel = {
      name: cleanText(name || "Unnamed channel", 300),
      groupTitle: p?.groupTitle || pendingGroup || "",
      tvgId: p?.tvgId ?? null,
      tvgName: p?.tvgName ?? null,
      tvgLogo: p?.tvgLogo ?? null,
      url: check.url.toString(),
      userAgent: pendingUserAgent,
      referer: pendingReferer,
    };
    channels.push(channel);
    resetPending();
  }

  return { channels, skipped };
}

export function looksLikeHtml(text: string): boolean {
  return /^\s*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>])/i.test(text);
}

/** Turn an upstream playlist URL into a reasonable default playlist name. */
export function suggestPlaylistName(url?: string | null): string {
  if (url) {
    try {
      const parsed = new URL(url);
      const segments = parsed.pathname.split("/").filter(Boolean);
      const last = segments[segments.length - 1] ?? "";
      let base = last;
      try {
        base = decodeURIComponent(last);
      } catch {
        // keep raw segment
      }
      base = base
        .replace(/\.(m3u8?|txt|php|asp|aspx|json)$/i, "")
        .replace(/[_+]+/g, " ")
        .replace(/-+/g, " ")
        .trim();
      if (
        base &&
        base.length <= 60 &&
        !/^(get|index|playlist|playlists|api|download|list|tv|live|stream|m3u|m3u8|channels|countries|country)$/i.test(base)
      ) {
        return base.replace(/\b[a-z]/g, (char) => char.toUpperCase()).slice(0, 100);
      }
      return parsed.hostname.replace(/^www\./i, "").slice(0, 100) || "My playlist";
    } catch {
      // fall through
    }
  }
  return "My playlist";
}

export function suggestNameFromContent(text: string): string {
  const match = /^#PLAYLIST\s*:\s*(.+)$/im.exec(text);
  if (match?.[1]) {
    const name = cleanText(match[1], 100);
    if (name) return name;
  }
  return "Pasted playlist";
}

// ---------------------------------------------------------------------------
// Output M3U generation (for external players)
// ---------------------------------------------------------------------------

export interface OutputChannel {
  id: string;
  name: string;
  groupTitle: string;
  tvgId: string | null;
  tvgName: string | null;
  tvgLogo: string | null;
  regionOverride: string | null;
}

export interface BuildOutputOptions {
  origin: string;
  /** Per-playlist feed key embedded in every player-facing URL. */
  feedKey: string;
  playlistRegion: RegionId;
  channels: OutputChannel[];
  /** XMLTV guide URL advertised via `#EXTM3U url-tvg="..."`. */
  epgUrl?: string | null;
  /** When set, every channel is forced through this region. */
  regionOverride?: RegionId | null;
}

function appendChannelLines(
  lines: string[],
  origin: string,
  feedKey: string,
  playlistRegion: RegionId,
  channel: OutputChannel,
  regionOverride: RegionId | null | undefined,
): void {
  const region: RegionId = regionOverride
    ? regionOverride
    : isRegionId(channel.regionOverride)
      ? channel.regionOverride
      : playlistRegion;

  const params = new URLSearchParams();
  params.set("region", region);
  const streamUrl = `${origin}/f/${encodeURIComponent(feedKey)}/s/${encodeURIComponent(channel.id)}?${params.toString()}`;

  const attrs: string[] = [];
  // Always emit a tvg-id: channels without one use their stable Vantage id so
  // the proxied XMLTV guide still has a valid id to match against.
  attrs.push(`tvg-id="${cleanAttribute(channel.tvgId || channel.id, 200)}"`);
  attrs.push(`tvg-name="${cleanAttribute(channel.tvgName || channel.name, 300)}"`);
  if (channel.tvgLogo) attrs.push(`tvg-logo="${cleanAttribute(channel.tvgLogo, 1000)}"`);
  if (channel.groupTitle) attrs.push(`group-title="${cleanAttribute(channel.groupTitle, 160)}"`);

  lines.push(`#EXTINF:-1 ${attrs.join(" ")},${cleanText(channel.name, 300)}`);
  lines.push(streamUrl);
}

function extM3uHeader(epgUrl: string | null | undefined): string {
  if (!epgUrl) return "#EXTM3U";
  return `#EXTM3U url-tvg="${cleanAttribute(epgUrl, 2000)}"`;
}

export function buildOutputM3U(options: BuildOutputOptions): string {
  const { origin, feedKey, playlistRegion, channels, epgUrl, regionOverride } = options;
  const lines: string[] = [extM3uHeader(epgUrl)];
  for (const channel of channels) {
    appendChannelLines(lines, origin, feedKey, playlistRegion, channel, regionOverride);
  }
  lines.push("");
  return lines.join("\n");
}

export interface CombinedOutputChannel extends OutputChannel {
  /** Feed key of the playlist this channel belongs to. */
  playlistFeedKey: string;
  /** Default egress region of the playlist this channel belongs to. */
  playlistRegion: RegionId;
}

export interface BuildCombinedOutputOptions {
  origin: string;
  channels: CombinedOutputChannel[];
  /** XMLTV guide URL advertised via `#EXTM3U url-tvg="..."`. */
  epgUrl?: string | null;
  /** When set, every channel across every playlist is forced through this region. */
  regionOverride?: RegionId | null;
}

/** One big M3U across every enabled channel of every ingested playlist. */
export function buildCombinedOutputM3U(options: BuildCombinedOutputOptions): string {
  const { origin, channels, epgUrl, regionOverride } = options;
  const lines: string[] = [extM3uHeader(epgUrl)];
  for (const channel of channels) {
    appendChannelLines(lines, origin, channel.playlistFeedKey, channel.playlistRegion, channel, regionOverride);
  }
  lines.push("");
  return lines.join("\n");
}

export function sanitizeDownloadFilename(name: string): string {
  const cleaned = name
    .replace(/[^\w\-. ]+/g, "")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || "playlist";
}
