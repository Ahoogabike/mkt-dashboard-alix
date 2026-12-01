-- One document store shared by every module, namespaced by module id.
-- path is "collection/id" (or deeper for sub-collections); collection is the path minus its last segment.
CREATE TABLE IF NOT EXISTS docs (
  module      TEXT NOT NULL,
  path        TEXT NOT NULL,
  collection  TEXT NOT NULL,
  id          TEXT NOT NULL,
  data        TEXT NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1,
  updated_at  TEXT NOT NULL,
  updated_by  TEXT,
  PRIMARY KEY (module, path)
);
CREATE INDEX IF NOT EXISTS docs_by_collection ON docs (module, collection, updated_at);

-- Last change per module, so pages can poll cheaply.
CREATE TABLE IF NOT EXISTS module_clock (
  module      TEXT PRIMARY KEY,
  changed_at  TEXT NOT NULL
);
