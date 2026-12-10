import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Persistence } from "../dist/persistence.js";

function databaseFile(t) {
  const directory = mkdtempSync(join(tmpdir(), "drop-migrations-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return join(directory, "test.sqlite");
}

function inspect(path, inspectDatabase) {
  const raw = new DatabaseSync(path);
  try {
    inspectDatabase(raw);
  } finally {
    raw.close();
  }
}

test("fresh and repeated migrations preserve identity, data, receipts and schema integrity", (t) => {
  const path = databaseFile(t);
  let db = new Persistence(path);
  let snapshot;
  let receipt;
  let command;
  try {
    const { storeId } = db.getStoreState();
    assert.deepEqual(db.getSnapshot(), { storeId, cursor: 0, entities: [] });
    command = {
      storeId, mutationId: randomUUID(), id: randomUUID(), type: "item", op: "put", baseRev: 0,
      data: { text: "Migration sentinel", folderId: null, attachmentId: null, favorite: true, title: "Keep" }
    };
    receipt = db.applyMutation(command);
    snapshot = db.getSnapshot();
  } finally {
    db.close();
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    db = new Persistence(path);
    try {
      assert.deepEqual(db.getSnapshot(), snapshot);
      assert.deepEqual(db.applyMutation(command), receipt);
      assert.equal(db.getStorageUsage().favorites, 1);
    } finally {
      db.close();
    }
    inspect(path, (raw) => {
      assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 3);
      assert.equal(raw.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM store").get().count, 1);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM receipts").get().count, 1);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM changes").get().count, 1);
    });
  }
});

function testLegacyUpgrade(version, t) {
  const path = databaseFile(t);
  const storeId = randomUUID();
  const folderId = randomUUID();
  const itemId = randomUUID();
  inspect(path, (raw) => {
    // Frozen historical DDL, not generated from the migration under test.
    raw.exec(readFileSync(new URL("./fixtures/schema-v1.sql", import.meta.url), "utf8"));
    if (version === 2) {
      raw.exec("ALTER TABLE folders ADD COLUMN color_json TEXT; ALTER TABLE favorites ADD COLUMN title_json TEXT; PRAGMA user_version = 2;");
    }
    raw.prepare("INSERT INTO store VALUES (1, ?, 0, 0)").run(storeId);
    raw.prepare("INSERT INTO folders (id, rev, deleted, name_json) VALUES (?, 1, 0, ?)").run(folderId, JSON.stringify("Legacy folder"));
    raw.prepare("INSERT INTO items VALUES (?, 1, 0, ?, ?, NULL)").run(itemId, JSON.stringify("Legacy\0text"), folderId);
    raw.prepare("INSERT INTO favorites (item_id, item_deleted) VALUES (?, 0)").run(itemId);
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = new Persistence(path);
    try {
      assert.deepEqual(db.getSnapshot(), {
        storeId, cursor: 0, entities: [
          { type: "folder", id: folderId, rev: 1, deleted: false, data: { name: "Legacy folder" } },
          { type: "item", id: itemId, rev: 1, deleted: false, data: {
            text: "Legacy\0text", folderId, attachmentId: null, favorite: true
          } }
        ]
      });
      assert.deepEqual(db.listFavorites({}), db.getSnapshot().entities.filter(({ type }) => type === "item"));
      assert.deepEqual(db.listFavorites({ folderId, content: "Legacy" }).map(({ id }) => id), [itemId]);
    } finally {
      db.close();
    }
  }
  const db = new Persistence(path);
  try {
    db.applyMutation({
      storeId, mutationId: randomUUID(), id: folderId, type: "folder", op: "put", baseRev: 1,
      data: { name: "Upgraded folder", color: "#123456" }
    });
    const edited = db.applyMutation({
      storeId, mutationId: randomUUID(), id: itemId, type: "item", op: "put", baseRev: 1,
      data: { text: "Updated legacy", folderId, attachmentId: null, favorite: true, title: "New title" }
    });
    assert.equal(edited.change.entities[0].data.title, "New title");
    assert.ok(edited.change.entities[0].data.updatedAt);
    assert.equal(db.listFolders()[0].data.color, "#123456");
  } finally {
    db.close();
  }
  inspect(path, (raw) => {
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 3);
    assert.equal(raw.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
  });
}

for (const version of [1, 2]) {
  test(`version-${version} database upgrades without losing legacy entities, then supports current writes`, (t) => {
    testLegacyUpgrade(version, t);
  });
}

test("failed migration rolls back schema additions and leaves its prior version intact", (t) => {
  const path = databaseFile(t);
  inspect(path, (raw) => {
    raw.exec(readFileSync(new URL("./fixtures/schema-v1.sql", import.meta.url), "utf8"));
    raw.prepare("INSERT INTO store VALUES (1, ?, 0, 0)").run(randomUUID());
    // Make the second statement in migration 2 fail after its first ALTER succeeds.
    raw.exec("ALTER TABLE favorites ADD COLUMN title_json TEXT");
  });
  assert.throws(() => new Persistence(path), /duplicate column name: title_json/);
  inspect(path, (raw) => {
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 1);
    assert.equal(raw.prepare("PRAGMA table_info(folders)").all().some(({ name }) => name === "color_json"), false);
    assert.equal(raw.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  });
});
