-- Vantage IPTV Proxy schema.
-- The Worker also creates these tables lazily on first use (see src/db.ts), so
-- running this migration manually is optional. It is kept in sync for teams
-- that prefer applying D1 migrations explicitly.

CREATE TABLE IF NOT EXISTS playlists (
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
);

CREATE TABLE IF NOT EXISTS channels (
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
);

CREATE INDEX IF NOT EXISTS idx_channels_playlist_position ON channels(playlist_id, position);
CREATE INDEX IF NOT EXISTS idx_channels_playlist_group ON channels(playlist_id, group_title);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Pool of probed Durable Object relay nodes used by country-targeted regions
-- (jp / kr). Each row records where an apac-ne relay actually landed.
CREATE TABLE IF NOT EXISTS egress_nodes (
  name TEXT PRIMARY KEY,
  hint TEXT NOT NULL,
  shard INTEGER NOT NULL,
  colo TEXT,
  country TEXT,
  latency_ms INTEGER,
  status TEXT NOT NULL DEFAULT 'probing',
  created_at TEXT NOT NULL,
  last_probed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_egress_nodes_hint_country ON egress_nodes(hint, country);
