-- The recovery tool reads vault, items and meta. See "Storage" in docs/SPEC.md before changing them.

CREATE TABLE vault (            -- one row
  id INTEGER PRIMARY KEY CHECK (id = 1),
  vault_id TEXT NOT NULL,
  kdf TEXT NOT NULL,            -- Kdf as JSON
  verifier BLOB NOT NULL,
  wrapped_vault_key TEXT NOT NULL, -- Envelope as JSON
  seq INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  seq INTEGER NOT NULL UNIQUE,
  deleted INTEGER NOT NULL,
  envelope TEXT,                -- Envelope as JSON; NULL for a deletion made before deletions were signed
  updated_at TEXT NOT NULL
);
CREATE INDEX items_live ON items (id) WHERE deleted = 0;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash BLOB NOT NULL UNIQUE,
  device_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('schema_version', '1');
