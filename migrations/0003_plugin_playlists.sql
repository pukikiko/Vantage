-- Plugin-backed playlists: plugin id plus validated JSON options.
-- Existing URL and pasted playlists keep NULL in both columns.
ALTER TABLE playlists ADD COLUMN plugin_id TEXT;
ALTER TABLE playlists ADD COLUMN plugin_options TEXT;
