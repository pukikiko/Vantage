import { parseStoredEpgUrls } from "./epg";
import { toBase64Url } from "./http";
import type { ParsedChannel } from "./m3u";
import {
  DEFAULT_REGION,
  isRegionId,
  parseStoredFallbacks,
  type RegionId,
} from "./regions";

export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    feed_key TEXT NOT NULL UNIQUE,
    source_type TEXT NOT NULL CHECK (source_type IN ('url', 'text')),
    source_url TEXT,
    source_text TEXT,
    region TEXT NOT NULL,
    fallback_regions TEXT NOT NULL DEFAULT '[]',
    user_agent TEXT,
    referer TEXT,
    channel_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_refreshed_at TEXT,
    last_error TEXT,
    last_egress_region TEXT,
    last_egress_colo TEXT,
    plugin_id TEXT,
    plugin_options TEXT,
    epg_urls TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    group_title TEXT NOT NULL DEFAULT '',
    tvg_id TEXT,
    tvg_name TEXT,
    tvg_logo TEXT,
    source_url TEXT NOT NULL,
    region_override TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    user_agent TEXT,
    referer TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_channels_playlist_position ON channels(playlist_id, position)`,
  `CREATE INDEX IF NOT EXISTS idx_channels_playlist_group ON channels(playlist_id, group_title)`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS egress_nodes (
    name TEXT PRIMARY KEY,
    hint TEXT NOT NULL,
    shard INTEGER NOT NULL,
    colo TEXT,
    country TEXT,
    latency_ms INTEGER,
    status TEXT NOT NULL DEFAULT 'probing',
    created_at TEXT NOT NULL,
    last_probed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_egress_nodes_hint_country ON egress_nodes(hint, country)`,
];

const schemaReady = new WeakSet<D1Database>();
const schemaInflight = new WeakMap<D1Database, Promise<void>>();

/**
 * Create tables on first use and apply additive column changes to existing
 * databases. Doing this lazily means a fresh deploy works immediately after
 * Wrangler provisions D1, without a separate migration step. Concurrent first
 * requests share one initialization promise so column migrations never race.
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady.has(db)) return;
  let pending = schemaInflight.get(db);
  if (!pending) {
    pending = initSchema(db).catch((error) => {
      schemaInflight.delete(db);
      throw error;
    });
    schemaInflight.set(db, pending);
  }
  await pending;
}

async function initSchema(db: D1Database): Promise<void> {
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));

  // Existing databases created before channel enable/disable need the column
  // added in place. Existing channels default to enabled.
  const columns = await db.prepare("PRAGMA table_info(channels)").all<{ name: string }>();
  const hasEnabled = (columns.results ?? []).some((column) => column.name === "enabled");
  if (!hasEnabled) {
    await db.prepare("ALTER TABLE channels ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1").run();
  }

  // Plugin-backed playlists store their plugin id and JSON options on the
  // playlist row. Additive columns keep existing databases working.
  const playlistColumns = await db.prepare("PRAGMA table_info(playlists)").all<{ name: string }>();
  const playlistColumnNames = new Set((playlistColumns.results ?? []).map((column) => column.name));
  if (!playlistColumnNames.has("plugin_id")) {
    await db.prepare("ALTER TABLE playlists ADD COLUMN plugin_id TEXT").run();
  }
  if (!playlistColumnNames.has("plugin_options")) {
    await db.prepare("ALTER TABLE playlists ADD COLUMN plugin_options TEXT").run();
  }
  if (!playlistColumnNames.has("epg_urls")) {
    await db.prepare("ALTER TABLE playlists ADD COLUMN epg_urls TEXT").run();
  }

  schemaReady.add(db);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** 256-bit capability key used in player-facing feed and relay URLs. */
export function newFeedKey(): string {
  return `fk_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

const FEED_KEY_RE = /^fk_[A-Za-z0-9_-]{20,64}$/;

export function looksLikeFeedKey(value: string | null | undefined): value is string {
  return typeof value === "string" && FEED_KEY_RE.test(value);
}

// ---------------------------------------------------------------------------
// Row types
// ---------------------------------------------------------------------------

export interface PlaylistRow {
  id: string;
  name: string;
  feed_key: string;
  source_type: "url" | "text";
  source_url: string | null;
  source_text: string | null;
  region: string;
  fallback_regions: string;
  user_agent: string | null;
  referer: string | null;
  channel_count: number;
  created_at: string;
  updated_at: string;
  last_refreshed_at: string | null;
  last_error: string | null;
  last_egress_region: string | null;
  last_egress_colo: string | null;
  plugin_id: string | null;
  plugin_options: string | null;
  epg_urls: string | null;
}

export interface ChannelRow {
  id: string;
  playlist_id: string;
  position: number;
  name: string;
  group_title: string;
  tvg_id: string | null;
  tvg_name: string | null;
  tvg_logo: string | null;
  source_url: string;
  region_override: string | null;
  enabled: number;
  user_agent: string | null;
  referer: string | null;
}

export interface ChannelContextRow extends ChannelRow {
  playlist_region: string;
  playlist_fallback_regions: string;
  playlist_user_agent: string | null;
  playlist_referer: string | null;
  playlist_feed_key: string;
  playlist_plugin_id: string | null;
  playlist_plugin_options: string | null;
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function normalizePlaylistRegion(row: Pick<PlaylistRow, "region">): RegionId {
  return isRegionId(row.region) ? row.region : DEFAULT_REGION;
}

export function normalizeChannelOverride(value: string | null | undefined): RegionId | null {
  return isRegionId(value) ? value : null;
}

export function playlistToJson(row: PlaylistRow) {
  const region = normalizePlaylistRegion(row);
  const pluginId = row.plugin_id || null;
  let pluginOptions: Record<string, string> = {};
  if (pluginId && row.plugin_options) {
    try {
      const parsed = JSON.parse(row.plugin_options) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string") pluginOptions[key] = value;
        }
      }
    } catch {
      pluginOptions = {};
    }
  }
  return {
    id: row.id,
    name: row.name,
    feedKey: row.feed_key,
    sourceType: pluginId ? ("plugin" as const) : row.source_type,
    sourceUrl: pluginId ? null : row.source_url,
    pluginId,
    pluginOptions: pluginId ? pluginOptions : null,
    epgUrls: parseStoredEpgUrls(row.epg_urls),
    region,
    fallbackRegions: parseStoredFallbacks(row.fallback_regions, region),
    userAgent: row.user_agent,
    referer: row.referer,
    channelCount: row.channel_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRefreshedAt: row.last_refreshed_at,
    lastError: row.last_error,
    lastEgressRegion: row.last_egress_region,
    lastEgressColo: row.last_egress_colo,
  };
}

export type PlaylistJson = ReturnType<typeof playlistToJson>;

export function channelToJson(row: ChannelRow, playlistRegion: RegionId) {
  const override = normalizeChannelOverride(row.region_override);
  return {
    id: row.id,
    playlistId: row.playlist_id,
    position: row.position,
    name: row.name,
    groupTitle: row.group_title,
    tvgId: row.tvg_id,
    tvgName: row.tvg_name,
    tvgLogo: row.tvg_logo,
    sourceUrl: row.source_url,
    regionOverride: override,
    effectiveRegion: override ?? playlistRegion,
    enabled: row.enabled !== 0,
  };
}

export type ChannelJson = ReturnType<typeof channelToJson>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function getPlaylist(db: D1Database, id: string): Promise<PlaylistRow | null> {
  return await db.prepare("SELECT * FROM playlists WHERE id = ?").bind(id).first<PlaylistRow>();
}

/** Feed routes resolve a playlist solely from its unguessable feed key. */
export async function getPlaylistByFeedKey(db: D1Database, feedKey: string): Promise<PlaylistRow | null> {
  if (!looksLikeFeedKey(feedKey)) return null;
  return await db.prepare("SELECT * FROM playlists WHERE feed_key = ?").bind(feedKey).first<PlaylistRow>();
}

export async function listPlaylists(db: D1Database): Promise<PlaylistRow[]> {
  const result = await db
    .prepare("SELECT * FROM playlists ORDER BY created_at DESC, name COLLATE NOCASE ASC")
    .all<PlaylistRow>();
  return result.results ?? [];
}

export async function listAllChannels(db: D1Database, playlistId: string): Promise<ChannelRow[]> {
  const result = await db
    .prepare("SELECT * FROM channels WHERE playlist_id = ? ORDER BY position ASC")
    .bind(playlistId)
    .all<ChannelRow>();
  return result.results ?? [];
}

export async function getGroups(db: D1Database, playlistId: string) {
  const result = await db
    .prepare(
      `SELECT group_title AS name, COUNT(*) AS count
       FROM channels WHERE playlist_id = ?
       GROUP BY group_title
       ORDER BY count DESC, name COLLATE NOCASE ASC`,
    )
    .bind(playlistId)
    .all<{ name: string; count: number }>();
  return result.results ?? [];
}

export interface ChannelPageOptions {
  search?: string;
  group?: string;
  limit: number;
  offset: number;
}

export interface ChannelBulkOptions {
  search?: string;
  group?: string;
}

export interface ChannelPage {
  items: ChannelRow[];
  total: number;
  limit: number;
  offset: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/** Shared playlist + filter WHERE clause for channel listing and bulk updates. */
function channelFilter(playlistId: string, options: ChannelBulkOptions): { where: string; binds: unknown[] } {
  const clauses = ["playlist_id = ?"];
  const binds: unknown[] = [playlistId];

  if (options.group) {
    clauses.push("group_title = ?");
    binds.push(options.group);
  }
  const search = options.search?.trim();
  if (search) {
    const pattern = `%${escapeLike(search)}%`;
    clauses.push("(name LIKE ? ESCAPE '\\' OR COALESCE(tvg_name, '') LIKE ? ESCAPE '\\')");
    binds.push(pattern, pattern);
  }

  return { where: clauses.join(" AND "), binds };
}

export async function getChannelPage(
  db: D1Database,
  playlistId: string,
  options: ChannelPageOptions,
): Promise<ChannelPage> {
  const { where, binds } = channelFilter(playlistId, options);
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS count FROM channels WHERE ${where}`)
    .bind(...binds)
    .first<{ count: number }>();
  const rows = await db
    .prepare(`SELECT * FROM channels WHERE ${where} ORDER BY position ASC LIMIT ? OFFSET ?`)
    .bind(...binds, options.limit, options.offset)
    .all<ChannelRow>();

  return {
    items: rows.results ?? [],
    total: Number(countRow?.count ?? 0),
    limit: options.limit,
    offset: options.offset,
  };
}

/** Enable or disable every channel in a playlist matching the search/group filter. */
export async function setChannelsEnabled(
  db: D1Database,
  playlistId: string,
  options: ChannelBulkOptions & { enabled: boolean },
): Promise<number> {
  const { where, binds } = channelFilter(playlistId, options);
  const result = await db
    .prepare(`UPDATE channels SET enabled = ? WHERE ${where}`)
    .bind(options.enabled ? 1 : 0, ...binds)
    .run();
  return Number(result.meta.changes ?? 0);
}

export async function getChannelWithPlaylist(
  db: D1Database,
  playlistId: string,
  channelId: string,
): Promise<ChannelContextRow | null> {
  return await db
    .prepare(
      `SELECT c.*,
              p.region AS playlist_region,
              p.fallback_regions AS playlist_fallback_regions,
              p.user_agent AS playlist_user_agent,
              p.referer AS playlist_referer,
              p.feed_key AS playlist_feed_key,
              p.plugin_id AS playlist_plugin_id,
              p.plugin_options AS playlist_plugin_options
       FROM channels c
       JOIN playlists p ON p.id = c.playlist_id
       WHERE c.playlist_id = ? AND c.id = ?`,
    )
    .bind(playlistId, channelId)
    .first<ChannelContextRow>();
}

export async function getChannelById(db: D1Database, channelId: string): Promise<ChannelContextRow | null> {
  return await db
    .prepare(
      `SELECT c.*,
              p.region AS playlist_region,
              p.fallback_regions AS playlist_fallback_regions,
              p.user_agent AS playlist_user_agent,
              p.referer AS playlist_referer,
              p.feed_key AS playlist_feed_key,
              p.plugin_id AS playlist_plugin_id,
              p.plugin_options AS playlist_plugin_options
       FROM channels c
       JOIN playlists p ON p.id = c.playlist_id
       WHERE c.id = ?`,
    )
    .bind(channelId)
    .first<ChannelContextRow>();
}

// ---------------------------------------------------------------------------
// Channel writes
// ---------------------------------------------------------------------------

const INSERT_CHANNEL_SQL = `INSERT INTO channels
  (id, playlist_id, position, name, group_title, tvg_id, tvg_name, tvg_logo, source_url, region_override, enabled, user_agent, referer)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const INSERT_CHUNK_SIZE = 250;

export interface ChannelInitialState {
  /** Preserve an existing channel id across a refresh when unchanged. */
  id?: string;
  enabled?: boolean;
  regionOverride?: string | null;
}

/**
 * Insert parsed channels for a playlist in batched chunks. Returns inserted count.
 * `states` (optional, parallel to `channels`) preserves id / enabled / region
 * override for channels that already existed before a refresh.
 */
export async function insertParsedChannels(
  db: D1Database,
  playlistId: string,
  channels: ParsedChannel[],
  states?: Array<ChannelInitialState | undefined>,
): Promise<number> {
  let position = 0;
  let inserted = 0;
  for (let start = 0; start < channels.length; start += INSERT_CHUNK_SIZE) {
    const chunk = channels.slice(start, start + INSERT_CHUNK_SIZE);
    const statements = chunk.map((channel, offset) => {
      const state = states?.[start + offset];
      const statement = db
        .prepare(INSERT_CHANNEL_SQL)
        .bind(
          state?.id || newId("c"),
          playlistId,
          position++,
          channel.name.slice(0, 300),
          channel.groupTitle.slice(0, 160),
          channel.tvgId,
          channel.tvgName,
          channel.tvgLogo,
          channel.url,
          normalizeChannelOverride(state?.regionOverride) ?? null,
          state?.enabled === false ? 0 : 1,
          channel.userAgent,
          channel.referer,
        );
      inserted++;
      return statement;
    });
    await db.batch(statements);
  }
  return inserted;
}

export async function deleteChannelsForPlaylist(db: D1Database, playlistId: string): Promise<void> {
  await db.prepare("DELETE FROM channels WHERE playlist_id = ?").bind(playlistId).run();
}

export async function countChannels(db: D1Database, playlistId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS count FROM channels WHERE playlist_id = ?")
    .bind(playlistId)
    .first<{ count: number }>();
  return Number(row?.count ?? 0);
}

// ---------------------------------------------------------------------------
// Combined "all playlists" feed
// ---------------------------------------------------------------------------

const ALL_FEED_KEY_SETTING = "all_feed_key";

export interface CombinedChannelRow {
  id: string;
  name: string;
  group_title: string;
  tvg_id: string | null;
  tvg_name: string | null;
  tvg_logo: string | null;
  region_override: string | null;
  playlist_id: string;
  playlist_name: string;
  playlist_feed_key: string;
  playlist_region: string;
  playlist_plugin_id: string | null;
  playlist_epg_urls: string | null;
  playlist_source_url: string | null;
}

/** Every enabled channel across all playlists, ordered by playlist name then position. */
export async function listEnabledChannelsForAll(db: D1Database): Promise<CombinedChannelRow[]> {
  const result = await db
    .prepare(
      `SELECT c.id, c.name, c.group_title, c.tvg_id, c.tvg_name, c.tvg_logo, c.region_override,
              p.id AS playlist_id, p.name AS playlist_name, p.feed_key AS playlist_feed_key,
              p.region AS playlist_region, p.plugin_id AS playlist_plugin_id,
              p.epg_urls AS playlist_epg_urls, p.source_url AS playlist_source_url
       FROM channels c
       JOIN playlists p ON p.id = c.playlist_id
       WHERE c.enabled = 1
       ORDER BY p.name COLLATE NOCASE ASC, p.created_at ASC, c.position ASC`,
    )
    .all<CombinedChannelRow>();
  return result.results ?? [];
}

export interface AllFeedStats {
  enabledChannels: number;
  totalChannels: number;
  playlists: number;
}

export async function getAllFeedStats(db: D1Database): Promise<AllFeedStats> {
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM channels WHERE enabled = 1) AS enabled_channels,
              (SELECT COUNT(*) FROM channels) AS total_channels,
              (SELECT COUNT(*) FROM playlists) AS playlists`,
    )
    .first<{ enabled_channels: number; total_channels: number; playlists: number }>();
  return {
    enabledChannels: Number(row?.enabled_channels ?? 0),
    totalChannels: Number(row?.total_channels ?? 0),
    playlists: Number(row?.playlists ?? 0),
  };
}

export async function getAllFeedKey(db: D1Database): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(ALL_FEED_KEY_SETTING)
    .first<{ value: string }>();
  return looksLikeFeedKey(row?.value) ? row!.value : null;
}

/** Lazily create the global combined-feed capability key. */
export async function getOrCreateAllFeedKey(db: D1Database): Promise<string> {
  const existing = await getAllFeedKey(db);
  if (existing) return existing;
  const generated = newFeedKey();
  await db
    .prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)")
    .bind(ALL_FEED_KEY_SETTING, generated)
    .run();
  return (await getAllFeedKey(db)) ?? generated;
}

/** Rotate the combined-feed key. Stream URLs already handed out keep using each playlist's own feed key. */
export async function rotateAllFeedKey(db: D1Database): Promise<string> {
  const generated = newFeedKey();
  await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(ALL_FEED_KEY_SETTING, generated)
    .run();
  return generated;
}

// ---------------------------------------------------------------------------
// Generic settings helpers (used for EPG status entries, signed-secret, etc.)
// ---------------------------------------------------------------------------

export async function getSettingValue(db: D1Database, key: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value ?? null;
}

export async function setSettingValue(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .bind(key, value)
    .run();
}

export async function deleteSettingValue(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM settings WHERE key = ?").bind(key).run();
}
