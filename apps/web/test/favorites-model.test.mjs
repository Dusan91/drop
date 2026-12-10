import assert from "node:assert/strict";
import test from "node:test";
import { filterFavorites, putDrop } from "../src/favorites-model.ts";
import { entityKey, project } from "../src/sync-model.ts";

const folder = { type: "folder", id: "folder", rev: 1, deleted: false, data: { name: "Project" } };
const item = {
  type: "item", id: "item", rev: 2, deleted: false,
  data: {
    title: "Checklist", text: "Run [Smoke] checks", favorite: true, folderId: folder.id,
    attachmentId: "file", authorDeviceLabel: "Mac", createdAt: "2026-12-07T00:00:00Z"
  }
};
const filters = { folder: folder.id, title: "LIST", content: "[smoke]", sort: "title-asc" };

test("Favorites combine exact folder, case-insensitive title and literal content filters", () => {
  const sibling = (id, changes) => ({ ...item, id, data: { ...item.data, ...changes } });
  const entities = [
    sibling("wrong-folder", { folderId: null }),
    sibling("wrong-title", { title: null }),
    sibling("wrong-content", { text: "Run smoke checks" }),
    sibling("not-favorite", { favorite: false }),
    sibling("second-match", { title: "List of checks" }),
    item
  ];
  assert.deepEqual(filterFavorites(entities, filters).map(({ id }) => id), ["item", "second-match"]);
  assert.deepEqual(filterFavorites(entities, { ...filters, sort: "title-desc" }).map(({ id }) => id), ["second-match", "item"]);
});

test("a queued folder deletion moves the Favorite into Uncategorized without removing the Drop", () => {
  const store = { storeId: "store", cursor: 1 };
  const outbox = [{
    sequence: 1, base: folder, dependencies: [],
    mutation: { storeId: store.storeId, mutationId: "delete", type: "folder", id: folder.id, baseRev: 1, op: "delete", data: null }
  }];
  const { entities } = project({ store, confirmed: [folder, item], outbox });
  assert.deepEqual(filterFavorites(entities.values(), filters), []);
  const [unfiled] = filterFavorites(entities.values(), { ...filters, folder: "uncategorized" });
  assert.equal(unfiled.id, item.id);
  assert.equal(unfiled.data.attachmentId, item.data.attachmentId);
});

test("removing a Favorite updates the original revision and keeps its content, folder and attachment", () => {
  assert.deepEqual(putDrop(item, { favorite: false, title: null }), {
    type: "item", op: "put", id: item.id, baseRev: item.rev,
    data: { text: item.data.text, attachmentId: "file", folderId: folder.id, favorite: false, title: null }
  });
});

test("a queued file-only star appears in Favorites and a rejected star restores the original Drop", () => {
  const store = { storeId: "store", cursor: 1 };
  const fileDrop = { ...item, data: { ...item.data, title: null, text: " ", favorite: false } };
  const star = {
    sequence: 1, base: fileDrop, dependencies: [],
    mutation: { ...putDrop(fileDrop, { favorite: true }), storeId: store.storeId, mutationId: "star-file" }
  };
  const replica = { store, confirmed: [folder, fileDrop], outbox: [star] };
  const visible = project(replica).entities;
  const all = { ...filters, folder: "all", title: "", content: "" };
  const [favorite] = filterFavorites(visible.values(), all);
  assert.equal(favorite, visible.get(entityKey(fileDrop)));
  assert.equal(favorite.data.text, fileDrop.data.text);
  assert.equal(favorite.data.attachmentId, fileDrop.data.attachmentId);
  assert.equal(favorite.data.title, null);

  const failed = project({
    ...replica, outbox: [{ ...star, failure: { code: "revision_conflict", message: "Stale" } }]
  }).entities;
  assert.equal(failed.get(entityKey(fileDrop)), fileDrop);
  assert.deepEqual(filterFavorites(failed.values(), all), []);
});

test("repeated file stars stay a single card and a failed removal preserves the Favorite", () => {
  const store = { storeId: "store", cursor: 1 };
  const fileDrop = { ...item, data: { ...item.data, text: "", title: null } };
  const entry = (mutationId, changes, base = fileDrop, sequence = 1) => ({
    sequence, base, dependencies: [],
    mutation: { ...putDrop(base, changes), storeId: store.storeId, mutationId }
  });
  const filters = { folder: "all", title: "", content: "", sort: "title-asc" };
  const repeated = project({
    store, confirmed: [fileDrop],
    outbox: [entry("star-1", { favorite: true }), entry("star-2", { favorite: true }, fileDrop, 2)]
  });
  assert.equal(filterFavorites(repeated.entities.values(), filters).length, 1);
  assert.equal(repeated.entities.get(entityKey(fileDrop)).data.attachmentId, "file");

  const removal = entry("unstar", { favorite: false, title: null });
  const replica = { store, confirmed: [fileDrop], outbox: [removal] };
  assert.deepEqual(filterFavorites(project(replica).entities.values(), filters), []);
  for (const code of ["revision_conflict", "forbidden", "storage_full"]) {
    const failed = project({
      ...replica, outbox: [{ ...removal, failure: { code, message: "Rejected" } }]
    });
    assert.deepEqual(filterFavorites(failed.entities.values(), filters), [fileDrop]);
    assert.equal(failed.entities.get(entityKey(fileDrop)), fileDrop);
  }
});
