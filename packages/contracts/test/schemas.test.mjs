import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  MAX_ATTACHMENT_BYTES,
  cursorSchema,
  fileMetaSchema,
  folderDataSchema,
  itemDataSchema,
  mutationSchema
} from "../dist/index.js";

test("attachment validation enforces the inclusive byte limit", () => {
  const meta = {
    name: "file.bin",
    mediaType: "application/octet-stream",
    size: MAX_ATTACHMENT_BYTES,
    sha256: "a".repeat(64)
  };
  assert.deepEqual(fileMetaSchema.parse(meta), meta);
  assert.equal(fileMetaSchema.safeParse({ ...meta, size: MAX_ATTACHMENT_BYTES + 1 }).success, false);
  assert.equal(fileMetaSchema.safeParse({ ...meta, name: "nested/file.bin" }).success, false);
});

test("attachment-only Drops can be Favorites, but empty Drops cannot", () => {
  const mutation = {
    storeId: randomUUID(), mutationId: randomUUID(), id: randomUUID(), baseRev: 0,
    type: "item", op: "put",
    data: { text: " ", favorite: false, folderId: null, attachmentId: randomUUID() }
  };
  assert.equal(mutationSchema.safeParse(mutation).success, true);
  const favorite = { ...mutation.data, favorite: true };
  assert.equal(mutationSchema.safeParse({ ...mutation, data: favorite }).success, true);
  assert.equal(mutationSchema.safeParse({ ...mutation, data: { ...favorite, attachmentId: null } }).success, false);
});

test("shared schemas count code points and reject unknown or invalid data", () => {
  assert.equal(folderDataSchema.safeParse({ name: "😀".repeat(255) }).success, true);
  assert.equal(folderDataSchema.safeParse({ name: "😀".repeat(256) }).success, false);
  assert.equal(folderDataSchema.safeParse({ name: "Folder", extra: true }).success, false);
  assert.equal(itemDataSchema.safeParse({ text: " ", favorite: false, folderId: null, attachmentId: null }).success, false);
  assert.equal(cursorSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success, false);
});
