-- Historical v1 schema. Test fixture only; never imported by the application.
CREATE TABLE store (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  store_id TEXT NOT NULL UNIQUE,
  cursor INTEGER NOT NULL CHECK (cursor BETWEEN 0 AND 9007199254740991),
  retained_after INTEGER NOT NULL CHECK (retained_after BETWEEN 0 AND cursor)
) STRICT;
CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  name_json TEXT,
  CHECK ((name_json IS NULL) = deleted),
  UNIQUE (id, deleted)
) STRICT;
CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  meta_json TEXT,
  blob_key TEXT,
  CHECK ((meta_json IS NULL) = deleted AND (blob_key IS NULL) = deleted),
  UNIQUE (id, deleted)
) STRICT;
CREATE TABLE items (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL CHECK (rev BETWEEN 1 AND 9007199254740991),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  text_json TEXT,
  folder_id TEXT,
  attachment_id TEXT UNIQUE,
  CHECK ((text_json IS NULL) = deleted),
  CHECK (deleted = 0 OR (folder_id IS NULL AND attachment_id IS NULL)),
  UNIQUE (id, deleted),
  FOREIGN KEY (folder_id, deleted) REFERENCES folders(id, deleted),
  FOREIGN KEY (attachment_id, deleted) REFERENCES attachments(id, deleted)
) STRICT;
CREATE INDEX items_folder ON items(folder_id, deleted);
CREATE TABLE favorites (
  item_id TEXT PRIMARY KEY,
  item_deleted INTEGER NOT NULL DEFAULT 0 CHECK (item_deleted = 0),
  FOREIGN KEY (item_id, item_deleted) REFERENCES items(id, deleted)
) STRICT;
CREATE TABLE uploads (
  id TEXT PRIMARY KEY,
  meta_json TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  staged_at INTEGER NOT NULL
) STRICT;
CREATE INDEX uploads_staged_at ON uploads(staged_at);
CREATE INDEX uploads_blob_key ON uploads(blob_key);
CREATE INDEX attachments_blob_key ON attachments(blob_key);
CREATE TABLE changes (
  cursor INTEGER PRIMARY KEY CHECK (cursor BETWEEN 1 AND 9007199254740991),
  mutation_id TEXT NOT NULL UNIQUE,
  entities_json TEXT NOT NULL
) STRICT;
CREATE TABLE receipts (
  mutation_id TEXT PRIMARY KEY,
  request_json TEXT NOT NULL,
  result_json TEXT NOT NULL
) STRICT;
PRAGMA user_version = 1;
