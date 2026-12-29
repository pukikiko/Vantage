-- Per-channel enable/disable state. Existing rows default to enabled.
ALTER TABLE channels ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
