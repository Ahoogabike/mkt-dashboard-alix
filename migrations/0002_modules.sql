-- Tools plugged in at runtime (from the dashboard's "Manage tools" page or the MCP connector).
-- The Worker also creates this table on first use.
CREATE TABLE IF NOT EXISTS modules (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon        TEXT NOT NULL DEFAULT 'grid',
  kind        TEXT NOT NULL DEFAULT 'html',   -- 'html' (page stored here) or 'url' (external page in a frame)
  html        TEXT,
  url         TEXT,
  source      TEXT,                           -- where it came from, e.g. the claude.ai artifact link
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT
);
