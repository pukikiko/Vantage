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
    last_egress_colo TEXT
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

/**
 * Create tables on first use. The SQL matches migrations/0001_init.sql; doing it
 * lazily means a fresh deploy works immediately after Wrangler provisions D1.
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaReady.has(db)) return;
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));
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
  user_agent: string | null;
  referer: string | null;
}

export interface ChannelContextRow extends ChannelRow {
  playlist_region: string;
  playlist_fallback_regions: string;
  playlist_user_agent: string | null;
  playlist_referer: string | null;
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
  return {
    id: row.id,
    name: row.name,
    feedKey: row.feed_key,
    sourceType: row.source_type,
    sourceUrl: row.source_url,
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

export interface ChannelPage {
  items: ChannelRow[];
  total: number;
  limit: number;
  offset: number;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

export async function getChannelPage(
  db: D1Database,
  playlistId: string,
  options: ChannelPageOptions,
): Promise<ChannelPage> {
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

  const where = clauses.join(" AND ");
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
              p.referer AS playlist_referer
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
              p.referer AS playlist_referer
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
  (id, playlist_id, position, name, group_title, tvg_id, tvg_name, tvg_logo, source_url, region_override, user_agent, referer)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`;

const INSERT_CHUNK_SIZE = 250;

/** Insert parsed channels for a playlist in batched chunks. Returns inserted count. */
export async function insertParsedChannels(
  db: D1Database,
  playlistId: string,
  channels: ParsedChannel[],
): Promise<number> {
  let position = 0;
  let inserted = 0;
  for (let start = 0; start < channels.length; start += INSERT_CHUNK_SIZE) {
    const chunk = channels.slice(start, start + INSERT_CHUNK_SIZE);
    const statements = chunk.map((channel) => {
      const statement = db
        .prepare(INSERT_CHANNEL_SQL)
        .bind(
          newId("c"),
          playlistId,
          position++,
          channel.name.slice(0, 300),
          channel.groupTitle.slice(0, 160),
          channel.tvgId,
          channel.tvgName,
          channel.tvgLogo,
          channel.url,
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
