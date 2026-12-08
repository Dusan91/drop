import assert from "node:assert/strict";
import test from "node:test";
import { filterFavorites, putDrop } from "../src/favorites-model.ts";
import { project } from "../src/sync-model.ts";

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
