// Instance configuration export/import.
//
// The exported JSON contains every playlist (including pasted M3U source text
// and per-playlist EPG sources), every channel with its enabled state and
// region override, and the combined-feed capability key. Environment secrets
// (ADMIN_PASSWORD, SESSION_SECRET, solver token) and the signing secret are
// intentionally not exported.

import {
  getAllFeedKey,
  listAllChannels,
  listPlaylists,
  looksLikeFeedKey,
  newFeedKey,
  setSettingValue,
  type ChannelRow,
  type PlaylistRow,
} from "./db";
import type { Env } from "./env";
import { MAX_CHANNELS, MAX_PLAYLIST_BYTES } from "./env";
import { sanitizeEpgUrls } from "./epg";
import { checkHttpUrl, nowIso } from "./http";
import { getPlugin, parsePluginUrl, validatePluginOptions, PluginConfigError } from "./plugins";
import {
  DEFAULT_REGION,
  isRegionId,
  normalizeFallbackRegions,
  parseStoredFallbacks,
  type RegionId,
} from "./regions";

export const INSTANCE_CONFIG_FORMAT = "vantage-instance-config";
export const INSTANCE_CONFIG_VERSION = 1;
export const MAX_IMPORT_PLAYLISTS = 200;
export const MAX_IMPORT_CHANNELS = 20_000;

export interface InstanceConfigChannel {
  id: string;
  name: string;
  groupTitle: string;
  tvgId: string | null;
  tvgName: string | null;
  tvgLogo: string | null;
  sourceUrl: string;
  regionOverride: RegionId | null;
  enabled: boolean;
  userAgent: string | null;
  referer: string | null;
}

export interface InstanceConfigPlaylist {
  id: string;
  name: string;
  feedKey: string;
  sourceType: "url" | "text" | "plugin";
  sourceUrl: string | null;
  sourceText: string | null;
  pluginId: string | null;
  pluginOptions: Record<string, string>;
  region: RegionId;
  fallbackRegions: RegionId[];
  userAgent: string | null;
  referer: string | null;
  epgUrls: string[];
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt: string | null;
  lastError: string | null;
  lastEgressRegion: string | null;
  lastEgressColo: string | null;
  channels: InstanceConfigChannel[];
}

export interface InstanceConfig {
  format: typeof INSTANCE_CONFIG_FORMAT;
  version: typeof INSTANCE_CONFIG_VERSION;
  exportedAt: string;
  settings: {
    allFeedKey: string | null;
  };
  playlists: InstanceConfigPlaylist[];
}

export class InstanceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceConfigError";
  }
}

function parseStoredPluginOptionsObject(row: PlaylistRow): Record<string, string> {
  if (!row.plugin_options) return {};
  try {
    const parsed = JSON.parse(row.plugin_options) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function parseStoredEpgUrlsArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string");
  } catch {
    return [];
  }
}

function exportChannel(channel: ChannelRow): InstanceConfigChannel {
  return {
    id: channel.id,
    name: channel.name,
    groupTitle: channel.group_title,
    tvgId: channel.tvg_id,
    tvgName: channel.tvg_name,
    tvgLogo: channel.tvg_logo,
    sourceUrl: channel.source_url,
    regionOverride: isRegionId(channel.region_override) ? channel.region_override : null,
    enabled: channel.enabled !== 0,
    userAgent: channel.user_agent,
    referer: channel.referer,
  };
}

export async function exportInstanceConfig(env: Env): Promise<InstanceConfig> {
  const rows = await listPlaylists(env.DB);
  const playlists: InstanceConfigPlaylist[] = [];
  for (const row of rows) {
    const channels = await listAllChannels(env.DB, row.id);
    const pluginId = row.plugin_id || null;
    playlists.push({
      id: row.id,
      name: row.name,
      feedKey: row.feed_key,
      sourceType: pluginId ? "plugin" : row.source_type,
      sourceUrl: pluginId ? null : row.source_url,
      sourceText: pluginId ? null : row.source_text,
      pluginId,
      pluginOptions: pluginId ? parseStoredPluginOptionsObject(row) : {},
      region: isRegionId(row.region) ? row.region : DEFAULT_REGION,
      fallbackRegions: parseStoredFallbacks(row.fallback_regions, isRegionId(row.region) ? row.region : DEFAULT_REGION),
      userAgent: row.user_agent,
      referer: row.referer,
      epgUrls: parseStoredEpgUrlsArray(row.epg_urls),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastRefreshedAt: row.last_refreshed_at,
      lastError: row.last_error,
      lastEgressRegion: row.last_egress_region,
      lastEgressColo: row.last_egress_colo,
      channels: channels.map(exportChannel),
    });
  }
  return {
    format: INSTANCE_CONFIG_FORMAT,
    version: INSTANCE_CONFIG_VERSION,
    exportedAt: nowIso(),
    settings: {
      allFeedKey: await getAllFeedKey(env.DB),
    },
    playlists,
  };
}

// ---------------------------------------------------------------------------
// Import validation + apply
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(
  value: unknown,
  label: string,
  { max = 500, allowEmpty = false }: { max?: number; allowEmpty?: boolean } = {},
): string {
  if (typeof value !== "string") throw new InstanceConfigError(`${label} must be a string`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!allowEmpty && !cleaned) throw new InstanceConfigError(`${label} cannot be empty`);
  if (cleaned.length > max) throw new InstanceConfigError(`${label} must be ${max} characters or fewer`);
  return cleaned;
}

function optionalString(value: unknown, label: string, max = 500): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new InstanceConfigError(`${label} must be a string or null`);
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length > max) throw new InstanceConfigError(`${label} must be ${max} characters or fewer`);
  return cleaned;
}

function optionalReferer(value: unknown, label: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new InstanceConfigError(`${label} must be a string or null`);
  const cleaned = value.replace(/[\r\n\u0000]+/g, "").trim();
  if (!cleaned) return null;
  if (cleaned.length > 1500) throw new InstanceConfigError(`${label} must be 1500 characters or fewer`);
  try {
    const url = new URL(cleaned);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
  } catch {
    throw new InstanceConfigError(`${label} must be a valid http:// or https:// URL`);
  }
  return cleaned;
}

function optionalIsoDate(value: unknown, label: string, fallback: string | null): string | null {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw new InstanceConfigError(`${label} must be a string or null`);
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new InstanceConfigError(`${label} must be a valid ISO timestamp`);
  return date.toISOString();
}

interface ValidatedPlaylist {
  id: string;
  name: string;
  feedKey: string;
  sourceType: "url" | "text";
  sourceUrl: string | null;
  sourceText: string | null;
  pluginId: string | null;
  pluginOptions: Record<string, string>;
  region: RegionId;
  fallbackRegions: RegionId[];
  userAgent: string | null;
  referer: string | null;
  epgUrls: string[];
  createdAt: string;
  updatedAt: string;
  lastRefreshedAt: string | null;
  lastError: string | null;
  lastEgressRegion: string | null;
  lastEgressColo: string | null;
  channels: ValidatedChannel[];
}

interface ValidatedChannel {
  id: string;
  name: string;
  groupTitle: string;
  tvgId: string | null;
  tvgName: string | null;
  tvgLogo: string | null;
  sourceUrl: string;
  regionOverride: RegionId | null;
  enabled: boolean;
  userAgent: string | null;
  referer: string | null;
}

export interface ImportResult {
  playlists: number;
  channels: number;
  allFeedKey: string;
}

function validateChannel(raw: unknown, playlistLabel: string, allowPrivate: boolean): ValidatedChannel {
  if (!isRecord(raw)) throw new InstanceConfigError(`${playlistLabel}: each channel must be an object`);
  const id = requireString(raw.id, `${playlistLabel}: channel id`, { max: 128 });
  const name = requireString(raw.name, `${playlistLabel}: channel ${id} name`, { max: 300 });
  const groupTitle = typeof raw.groupTitle === "string" ? raw.groupTitle.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 160) : "";
  const tvgId = optionalString(raw.tvgId, `${playlistLabel}: channel ${id} tvgId`, 200);
  const tvgName = optionalString(raw.tvgName, `${playlistLabel}: channel ${id} tvgName`, 300);
  const tvgLogo = optionalString(raw.tvgLogo, `${playlistLabel}: channel ${id} tvgLogo`, 1000);

  if (typeof raw.sourceUrl !== "string" || !raw.sourceUrl.trim()) {
    throw new InstanceConfigError(`${playlistLabel}: channel ${id} is missing sourceUrl`);
  }
  const sourceUrl = raw.sourceUrl.trim();
  if (sourceUrl.startsWith("plugin://")) {
    const locator = parsePluginUrl(sourceUrl);
    if (!locator || !getPlugin(locator.pluginId)?.stream) {
      throw new InstanceConfigError(`${playlistLabel}: channel ${id} has an invalid plugin URL`);
    }
  } else {
    const check = checkHttpUrl(sourceUrl, allowPrivate);
    if (!check.ok || !check.url) {
      throw new InstanceConfigError(`${playlistLabel}: channel ${id} sourceUrl is invalid: ${check.error ?? "invalid URL"}`);
    }
  }

  let regionOverride: RegionId | null = null;
  if (raw.regionOverride !== undefined && raw.regionOverride !== null && raw.regionOverride !== "") {
    if (!isRegionId(raw.regionOverride)) {
      throw new InstanceConfigError(`${playlistLabel}: channel ${id} has an invalid regionOverride`);
    }
    regionOverride = raw.regionOverride;
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new InstanceConfigError(`${playlistLabel}: channel ${id} enabled must be true or false`);
  }
  return {
    id,
    name,
    groupTitle,
    tvgId,
    tvgName,
    tvgLogo,
    sourceUrl,
    regionOverride,
    enabled: raw.enabled !== false,
    userAgent: optionalString(raw.userAgent, `${playlistLabel}: channel ${id} userAgent`, 500),
    referer: optionalReferer(raw.referer, `${playlistLabel}: channel ${id} referer`),
  };
}

function validatePlaylist(raw: unknown, allowPrivate: boolean, now: string): ValidatedPlaylist {
  if (!isRecord(raw)) throw new InstanceConfigError("Each playlist must be an object");
  const id = requireString(raw.id, "playlist id", { max: 128 });
  const label = `Playlist "${id}"`;
  const name = requireString(raw.name, `${label} name`, { max: 100 });
  const rawFeedKey = raw.feedKey;
  let feedKey: string;
  if (rawFeedKey === undefined || rawFeedKey === null || rawFeedKey === "") {
    feedKey = newFeedKey();
  } else if (typeof rawFeedKey === "string" && looksLikeFeedKey(rawFeedKey.trim())) {
    feedKey = rawFeedKey.trim();
  } else {
    throw new InstanceConfigError(`${label} feedKey is invalid`);
  }

  const regionRaw = raw.region === undefined || raw.region === null || raw.region === "" ? DEFAULT_REGION : raw.region;
  if (!isRegionId(regionRaw)) throw new InstanceConfigError(`${label} has an invalid region`);
  const region: RegionId = regionRaw;
  const fallbackRegions = normalizeFallbackRegions(raw.fallbackRegions, region);
  if (fallbackRegions === null) throw new InstanceConfigError(`${label} has invalid fallbackRegions`);

  const userAgent = optionalString(raw.userAgent, `${label} userAgent`, 500);
  const referer = optionalReferer(raw.referer, `${label} referer`);

  const epgResult = sanitizeEpgUrls(Array.isArray(raw.epgUrls) ? raw.epgUrls : [], allowPrivate);
  if (!epgResult.ok) throw new InstanceConfigError(`${label}: ${epgResult.error}`);
  const epgUrls = epgResult.urls;

  const rawPluginId = raw.pluginId;
  let pluginId: string | null = null;
  let pluginOptions: Record<string, string> = {};
  let sourceType: "url" | "text";
  let sourceUrl: string | null = null;
  let sourceText: string | null = null;

  if (rawPluginId !== undefined && rawPluginId !== null && rawPluginId !== "") {
    if (typeof rawPluginId !== "string") throw new InstanceConfigError(`${label} pluginId must be a string or null`);
    const plugin = getPlugin(rawPluginId.trim());
    if (!plugin) throw new InstanceConfigError(`${label} references unknown plugin "${rawPluginId}"`);
    if (!plugin.listChannels) throw new InstanceConfigError(`${label} plugin ${plugin.meta.name} does not provide channels`);
    try {
      pluginOptions = validatePluginOptions(plugin, raw.pluginOptions ?? {}, allowPrivate);
    } catch (error) {
      if (error instanceof PluginConfigError) throw new InstanceConfigError(`${label}: ${error.message}`);
      throw error;
    }
    pluginId = plugin.meta.id;
    sourceType = "url";
    sourceUrl = `plugin://${pluginId}`;
  } else if (raw.sourceType === "text") {
    if (typeof raw.sourceText !== "string" || !raw.sourceText.trim()) {
      throw new InstanceConfigError(`${label} is missing sourceText`);
    }
    if (new TextEncoder().encode(raw.sourceText).byteLength > MAX_PLAYLIST_BYTES) {
      throw new InstanceConfigError(`${label} sourceText is larger than the 5 MB limit`);
    }
    sourceType = "text";
    sourceText = raw.sourceText;
  } else if (raw.sourceType === "url") {
    if (typeof raw.sourceUrl !== "string" || !raw.sourceUrl.trim()) {
      throw new InstanceConfigError(`${label} is missing sourceUrl`);
    }
    const check = checkHttpUrl(raw.sourceUrl.trim(), allowPrivate);
    if (!check.ok || !check.url) {
      throw new InstanceConfigError(`${label} sourceUrl is invalid: ${check.error ?? "invalid URL"}`);
    }
    sourceType = "url";
    sourceUrl = check.url.toString();
  } else {
    throw new InstanceConfigError(`${label} sourceType must be "url", "text" or "plugin"`);
  }

  if (pluginId) {
    // Plugin playlists don't use playlist-level request headers.
    sourceText = null;
  }

  if (!Array.isArray(raw.channels)) throw new InstanceConfigError(`${label} channels must be an array`);
  if (raw.channels.length > MAX_CHANNELS) {
    throw new InstanceConfigError(`${label} has too many channels (limit ${MAX_CHANNELS})`);
  }
  const channels = raw.channels.map((item) => validateChannel(item, label, allowPrivate));

  const createdAt = optionalIsoDate(raw.createdAt, `${label} createdAt`, now) ?? now;
  const updatedAt = optionalIsoDate(raw.updatedAt, `${label} updatedAt`, now) ?? now;
  const lastRefreshedAt = optionalIsoDate(raw.lastRefreshedAt, `${label} lastRefreshedAt`, null);

  return {
    id,
    name,
    feedKey,
    sourceType,
    sourceUrl,
    sourceText,
    pluginId,
    pluginOptions,
    region,
    fallbackRegions,
    userAgent: pluginId ? null : userAgent,
    referer: pluginId ? null : referer,
    epgUrls,
    createdAt,
    updatedAt,
    lastRefreshedAt,
    lastError: optionalString(raw.lastError, `${label} lastError`, 1000),
    lastEgressRegion: optionalString(raw.lastEgressRegion, `${label} lastEgressRegion`, 40),
    lastEgressColo: optionalString(raw.lastEgressColo, `${label} lastEgressColo`, 40),
    channels,
  };
}

export function validateInstanceConfig(
  raw: unknown,
  allowPrivate: boolean,
  now = nowIso(),
): { playlists: ValidatedPlaylist[]; allFeedKey: string } {
  if (!isRecord(raw)) throw new InstanceConfigError("Config must be a JSON object");
  if (raw.format !== INSTANCE_CONFIG_FORMAT) {
    throw new InstanceConfigError(`Unsupported config format (expected "${INSTANCE_CONFIG_FORMAT}")`);
  }
  if (raw.version !== INSTANCE_CONFIG_VERSION) {
    throw new InstanceConfigError(
      `Unsupported config version ${String(raw.version)} (expected ${INSTANCE_CONFIG_VERSION})`,
    );
  }
  if (!Array.isArray(raw.playlists)) throw new InstanceConfigError("playlists must be an array");
  if (raw.playlists.length > MAX_IMPORT_PLAYLISTS) {
    throw new InstanceConfigError(`Too many playlists (limit ${MAX_IMPORT_PLAYLISTS})`);
  }
  const playlists = raw.playlists.map((item) => validatePlaylist(item, allowPrivate, now));

  const playlistIds = new Set<string>();
  const feedKeys = new Set<string>();
  const channelIds = new Set<string>();
  let totalChannels = 0;
  for (const playlist of playlists) {
    if (playlistIds.has(playlist.id)) throw new InstanceConfigError(`Duplicate playlist id "${playlist.id}"`);
    playlistIds.add(playlist.id);
    if (feedKeys.has(playlist.feedKey)) throw new InstanceConfigError(`Duplicate playlist feedKey`);
    feedKeys.add(playlist.feedKey);
    totalChannels += playlist.channels.length;
    if (totalChannels > MAX_IMPORT_CHANNELS) {
      throw new InstanceConfigError(`Too many channels overall (limit ${MAX_IMPORT_CHANNELS})`);
    }
    for (const channel of playlist.channels) {
      if (channelIds.has(channel.id)) throw new InstanceConfigError(`Duplicate channel id "${channel.id}"`);
      channelIds.add(channel.id);
    }
  }

  let allFeedKey: string;
  if (isRecord(raw.settings) && raw.settings.allFeedKey !== undefined && raw.settings.allFeedKey !== null) {
    if (typeof raw.settings.allFeedKey !== "string" || !looksLikeFeedKey(raw.settings.allFeedKey.trim())) {
      throw new InstanceConfigError("settings.allFeedKey is invalid");
    }
    allFeedKey = raw.settings.allFeedKey.trim();
  } else {
    allFeedKey = newFeedKey();
  }
  return { playlists, allFeedKey };
}

export async function importInstanceConfig(
  env: Env,
  raw: unknown,
): Promise<ImportResult> {
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS === "true";
  const { playlists, allFeedKey } = validateInstanceConfig(raw, allowPrivate);

  const deleteStatements = [
    env.DB.prepare("DELETE FROM channels"),
    env.DB.prepare("DELETE FROM playlists"),
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'plugin:%'"),
    env.DB.prepare("DELETE FROM settings WHERE key LIKE 'epg:status:%'"),
  ];
  await env.DB.batch(deleteStatements);

  const playlistStatements = playlists.map((playlist) =>
    env.DB.prepare(
      `INSERT INTO playlists
        (id, name, feed_key, source_type, source_url, source_text, region, fallback_regions, user_agent, referer,
         channel_count, created_at, updated_at, last_refreshed_at, last_error, last_egress_region, last_egress_colo,
         plugin_id, plugin_options, epg_urls)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      playlist.id,
      playlist.name,
      playlist.feedKey,
      playlist.sourceType,
      playlist.sourceUrl,
      playlist.sourceText,
      playlist.region,
      JSON.stringify(playlist.fallbackRegions),
      playlist.userAgent,
      playlist.referer,
      playlist.channels.length,
      playlist.createdAt,
      playlist.updatedAt,
      playlist.lastRefreshedAt,
      playlist.lastError,
      playlist.lastEgressRegion,
      playlist.lastEgressColo,
      playlist.pluginId,
      playlist.pluginId ? JSON.stringify(playlist.pluginOptions) : null,
      playlist.epgUrls.length ? JSON.stringify(playlist.epgUrls) : null,
    ),
  );
  if (playlistStatements.length) await env.DB.batch(playlistStatements);

  const CHANNEL_INSERT_CHUNK = 200;
  const channelStatements = [];
  for (const playlist of playlists) {
    for (let position = 0; position < playlist.channels.length; position++) {
      const channel = playlist.channels[position]!;
      channelStatements.push(
        env.DB.prepare(
          `INSERT INTO channels
            (id, playlist_id, position, name, group_title, tvg_id, tvg_name, tvg_logo, source_url, region_override, enabled, user_agent, referer)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          channel.id,
          playlist.id,
          position,
          channel.name,
          channel.groupTitle,
          channel.tvgId,
          channel.tvgName,
          channel.tvgLogo,
          channel.sourceUrl,
          channel.regionOverride,
          channel.enabled ? 1 : 0,
          channel.userAgent,
          channel.referer,
        ),
      );
    }
  }
  for (let start = 0; start < channelStatements.length; start += CHANNEL_INSERT_CHUNK) {
    await env.DB.batch(channelStatements.slice(start, start + CHANNEL_INSERT_CHUNK));
  }

  await setSettingValue(env.DB, "all_feed_key", allFeedKey);

  return {
    playlists: playlists.length,
    channels: channelStatements.length,
    allFeedKey,
  };
}
