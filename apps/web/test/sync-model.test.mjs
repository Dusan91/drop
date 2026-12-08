import assert from "node:assert/strict";
import test from "node:test";
import { entityKey, outboxFailures, project } from "../src/sync-model.ts";

const store = { storeId: "store", cursor: 12 };
const folder = { id: "folder", type: "folder", rev: 1, deleted: false, data: { name: "Folder" } };
const item = {
  id: "item", type: "item", rev: 2, deleted: false,
  data: { text: "Confirmed text", attachmentId: null, folderId: folder.id, favorite: false }
};

const favorite = {
  sequence: 1, base: item, dependencies: [],
  mutation: {
    storeId: store.storeId, mutationId: "favorite", type: "item", id: item.id, baseRev: item.rev,
    op: "put", data: { ...item.data, favorite: true }
  }
};
const deleteFolder = {
  sequence: 2, base: folder, dependencies: [],
  mutation: {
    storeId: store.storeId, mutationId: "delete-folder", type: "folder", id: folder.id, baseRev: folder.rev,
    op: "delete", data: null
  }
};

test("the offline overlay keeps both sources of an item changed by a pending folder deletion", () => {
  const replica = { store, confirmed: [folder, item], outbox: [favorite, deleteFolder] };
  const { entities, sources } = project(replica);
  const effective = entities.get(entityKey(item));
  assert.equal(effective.rev, 4);
  assert.equal(effective.data.folderId, null);
  assert.equal(effective.data.favorite, true);
  assert.deepEqual(sources.get(entityKey(item)), ["favorite", "delete-folder"]);
  assert.equal(entities.get(entityKey(folder)).deleted, true);
  assert.equal(item.data.folderId, folder.id);
});

test("failed edits and their dependents don’t override newer authoritative data", () => {
  const remote = { ...item, rev: 3, data: { ...item.data, text: "Remote text" } };
  const conflicted = { ...favorite, failure: { code: "revision_conflict", message: "Stale", current: remote } };
  const dependent = {
    ...favorite, sequence: 2, dependencies: ["favorite"],
    mutation: { ...favorite.mutation, mutationId: "dependent", baseRev: 3 }
  };
  const replica = { store, confirmed: [folder, remote], outbox: [conflicted, dependent] };
  assert.equal(outboxFailures(replica).get("dependent").code, "dependency_failed");
  assert.deepEqual(project(replica).entities.get(entityKey(item)), remote);

  replica.store = { storeId: "other-store", cursor: 0 };
  assert.equal(outboxFailures(replica).get("favorite").code, "store_changed");
  assert.equal(outboxFailures(replica).get("dependent").code, "store_changed");
  assert.equal(project(replica).sources.size, 0);
});
