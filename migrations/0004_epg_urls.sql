-- Per-playlist XMLTV EPG source URLs (JSON array). NULL/empty means auto-select
-- the built-in sources (DaddyLive, Japan, South Korea) or none for other lists.
ALTER TABLE playlists ADD COLUMN epg_urls TEXT;
