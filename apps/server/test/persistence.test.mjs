import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { changesResponseSchema, mutationResponseSchema, snapshotSchema } from "@drop/contracts";
import { createApp } from "../dist/app.js";
import { Persistence } from "../dist/persistence.js";

const meta = { name: "file.txt", mediaType: "text/plain", size: 3, sha256: "a".repeat(64) };
const hasCode = (code) => (error) => error.body?.error.code === code;

function databaseFile(t) {
  const directory = mkdtempSync(join(tmpdir(), "drop-persistence-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  return join(directory, "test.sqlite");
}

test("shared mutations preserve receipts, revisions, relationships and cursor boundaries across restart", async (t) => {
  const databasePath = databaseFile(t);
  const app = await createApp({ databasePath, externalOrigin: "https://drop.example" });
  const db = app.persistence;
  const { storeId } = db.getStoreState();
  const folderId = randomUUID();
  const itemId = randomUUID();
  const attachmentId = randomUUID();
  const folder = { storeId, id: folderId, type: "folder" };
  const item = { storeId, id: itemId, type: "item" };
  const newMutation = (target, baseRev, data) => ({
    ...target, mutationId: randomUUID(), baseRev, data, op: data === null ? "delete" : "put"
  });

  db.applyMutation(newMutation(folder, 0, { name: "Notes" }));
  db.stageUpload(storeId, attachmentId, meta, "blob-1");
  assert.equal(db.getStoreState().cursor, 1);
  assert.equal(db.getStorageUsage().stagedUploadBytes, 3);
  assert.equal(db.getLiveAttachment(storeId, attachmentId), null);

  const create = newMutation(item, 0, { text: "a\0b", folderId, favorite: true, attachmentId });
  const result = mutationResponseSchema.parse(db.applyMutation(create));
  const retry = { ...create, data: { favorite: true, attachmentId, folderId, text: "a\0b" } };
  assert.deepEqual(db.applyMutation(retry), result);
  assert.throws(() => db.applyMutation({ ...create, data: { ...create.data, favorite: false } }), hasCode("id_reused"));
  assert.throws(() => db.applyMutation(newMutation({ ...item, id: randomUUID() }, 0, create.data)), hasCode("attachment_in_use"));
  assert.equal(db.getStoreState().cursor, 2);
  assert.deepEqual(db.getLiveAttachment(storeId, attachmentId), { meta, blobKey: "blob-1" });

  db.applyMutation(newMutation(item, 1, { ...create.data, text: "revised" }));
  assert.equal(db.getStorageUsage().favorites, 1);
  assert.equal(db.getStorageUsage().liveAttachmentBytes, 3);
  assert.equal(db.getStorageUsage().stagedUploads, 0);
  assert.equal(snapshotSchema.parse(db.getSnapshot()).entities.find(({ id }) => id === itemId).rev, 2);
  const page = changesResponseSchema.parse(db.getChanges(storeId, 1, 1));
  assert.deepEqual(page, { storeId, nextCursor: 2, changes: [result.change], hasMore: true });

  const deletion = db.applyMutation(newMutation(item, 2, null));
  assert.deepEqual(deletion.change.entities.map(({ type, rev, deleted }) => [type, rev, deleted]), [
    ["item", 3, true], ["attachment", 2, true]
  ]);
  assert.throws(() => db.applyMutation(newMutation(item, 0, create.data)), hasCode("revision_conflict"));
  assert.throws(() => db.stageUpload(storeId, attachmentId, meta, "blob-2"), hasCode("id_reused"));
  assert.equal(db.isBlobReferenced("blob-1"), false);
  assert.equal(db.getStorageUsage().favorites, 0);
  db.pruneChangesThrough(3);
  await app.close();
  assert.throws(() => db.getStoreState());

  const reopened = new Persistence(databasePath);
  try {
    assert.deepEqual(reopened.getSnapshot(), {
      storeId, cursor: 4, entities: [{ type: "folder", id: folderId, rev: 1, deleted: false, data: { name: "Notes" } }]
    });
    assert.deepEqual(reopened.applyMutation(retry), result);
    assert.throws(() => reopened.getChanges(storeId, 2), hasCode("snapshot_required"));
    assert.throws(() => reopened.getChanges(storeId, 5), hasCode("snapshot_required"));
    assert.throws(() => reopened.getChanges(randomUUID(), 4), hasCode("snapshot_required"));
    assert.deepEqual(reopened.getChanges(storeId, 3).changes, [deletion.change]);
  } finally {
    reopened.close();
  }
});

test("a failed receipt insert rolls back the item, favorite, attachment, cursor and event", (t) => {
  const path = databaseFile(t);
  const db = new Persistence(path);
  const raw = new DatabaseSync(path);
  try {
    raw.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'rejected'); END;");
    const { storeId } = db.getStoreState();
    const attachmentId = randomUUID();
    const mutation = {
      storeId, mutationId: randomUUID(), id: randomUUID(), type: "item", baseRev: 0, op: "put",
      data: { text: "note", folderId: null, favorite: true, attachmentId }
    };
    db.stageUpload(storeId, attachmentId, meta, "blob-1");

    assert.throws(() => db.applyMutation(mutation), /rejected/);
    assert.deepEqual(db.getSnapshot(), { storeId, cursor: 0, entities: [] });
    assert.deepEqual(db.getChanges(storeId, 0).changes, []);
    assert.equal(raw.prepare("SELECT count(*) AS count FROM changes").get().count, 0);
    assert.equal(db.getStorageUsage().favorites, 0);
    assert.equal(db.getStorageUsage().stagedUploads, 1);

    raw.exec("DROP TRIGGER reject_receipt;");
    assert.equal(db.applyMutation(mutation).change.cursor, 1);
    assert.throws(() => raw.prepare("INSERT INTO favorites(item_id) VALUES (?)").run(mutation.id), /UNIQUE/);
    assert.throws(() => raw.prepare("INSERT INTO favorites(item_id) VALUES (?)").run(randomUUID()), /FOREIGN KEY/);
  } finally {
    raw.close();
    db.close();
  }
});

test("an expired stage can be replaced and a failed attachment replacement preserves the live file", (t) => {
  const db = new Persistence(":memory:");
  t.after(() => db.close());
  const { storeId } = db.getStoreState();
  const attachmentId = randomUUID();
  const replacementId = randomUUID();
  const create = {
    storeId, id: randomUUID(), mutationId: randomUUID(), type: "item", op: "put", baseRev: 0,
    data: { text: "", folderId: null, favorite: false, attachmentId }
  };
  const expiresAt = 86_400_000;
  db.stageUpload(storeId, attachmentId, meta, "original", 0);
  db.applyMutation(create, expiresAt - 1);
  db.stageUpload(storeId, replacementId, meta, "expired", 0);

  const replace = { ...create, mutationId: randomUUID(), baseRev: 1, data: { ...create.data, attachmentId: replacementId } };
  assert.throws(() => db.applyMutation(replace, expiresAt), hasCode("upload_required"));
  assert.equal(db.getLiveAttachment(storeId, attachmentId).blobKey, "original");
  assert.equal(db.getStoreState().cursor, 1);

  db.stageUpload(storeId, replacementId, meta, "replacement", expiresAt);
  assert.equal(db.isBlobReferenced("expired"), false);
  assert.deepEqual(db.applyMutation(replace, expiresAt).change.entities.map(({ id, deleted }) => [id, deleted]), [
    [create.id, false], [replacementId, false], [attachmentId, true]
  ]);
  assert.equal(db.getLiveAttachment(storeId, replacementId).blobKey, "replacement");
  assert.equal(db.getLiveAttachment(storeId, attachmentId), null);
});

test("startup rejects a newer database schema without changing its version", async (t) => {
  const databasePath = databaseFile(t);
  const raw = new DatabaseSync(databasePath);
  try {
    raw.exec("PRAGMA user_version = 99");
    await assert.rejects(
      createApp({ databasePath, externalOrigin: "https://drop.example" }),
      /Unsupported DROP database schema version: 99/
    );
    assert.equal(raw.prepare("PRAGMA user_version").get().user_version, 99);
  } finally {
    raw.close();
  }
});
