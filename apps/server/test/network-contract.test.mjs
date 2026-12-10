import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MAX_ATTACHMENT_BYTES, changesResponseSchema, mutationResponseSchema, snapshotSchema, socketEventSchema } from "@drop/contracts";
import { createApp } from "../dist/app.js";

const externalOrigin = "https://drop.example";
const headers = { host: "drop.example", origin: externalOrigin };
const itemData = (overrides = {}) => ({
  text: "A Drop", folderId: null, favorite: false, attachmentId: null, ...overrides
});
const fixedId = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

// Real HTTP requests, SQLite files and private upload directories; no seeded app data.
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "drop-network-contract-"));
  const databasePath = join(directory, "test.sqlite");
  let app;
  let address;
  t.after(async () => {
    try {
      if (app) await app.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  const start = async () => {
    app = await createApp({ databasePath, externalOrigin });
    address = await app.listen({ host: "127.0.0.1", port: 0 });
  };
  await start();
  const send = (method, path, payload, extraHeaders = {}) => new Promise((resolve, reject) => {
    const body = payload === undefined ? undefined
      : Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
    const connection = request(address + "/api/v1" + path, {
      method, signal: t.signal,
      headers: {
        ...headers,
        ...(body ? { "content-type": "application/json", "content-length": body.length } : {}),
        ...extraHeaders
      }
    }, (response) => {
      const chunks = [];
      response.on("error", reject);
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const bytes = Buffer.concat(chunks);
        resolve({
          status: response.statusCode, bytes,
          json: () => JSON.parse(bytes.toString())
        });
      });
    });
    connection.on("error", reject);
    connection.end(body);
  });
  const get = async (path) => {
    const response = await send("GET", path);
    assert.equal(response.status, 200, response.bytes.toString());
    return response.json();
  };
  const snapshot = async () => snapshotSchema.parse(await get("/snapshot"));
  const { storeId } = await snapshot();
  const command = (type, id, baseRev, data) => ({
    storeId, mutationId: randomUUID(), type, id, baseRev, data,
    op: data === null ? "delete" : "put"
  });
  const mutate = (command) => send("POST", "/mutations", command);
  const commit = async (command) => {
    const response = await mutate(command);
    assert.equal(response.status, 200, response.bytes.toString());
    return mutationResponseSchema.parse(response.json());
  };
  const upload = (id, bytes, overrides = {}) => {
    const meta = {
      name: "note.txt", mediaType: "text/plain", size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), ...overrides
    };
    const boundary = "drop-network-contract";
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify(meta)}\r\n`
        + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ignored"\r\n`
        + "Content-Type: application/octet-stream\r\n\r\n"),
      bytes, Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    return send("PUT", `/uploads/${id}?storeId=${storeId}`, payload, {
      "content-type": `multipart/form-data; boundary=${boundary}`
    });
  };
  const changes = async (after, limit = 1) => changesResponseSchema.parse(
    await get(`/changes?storeId=${storeId}&after=${after}&limit=${limit}`)
  );
  const restart = async () => {
    await app.close();
    app = undefined;
    await start();
  };
  const socket = async () => {
    let ready;
    const client = await app.injectWS("/api/v1/events", {
      headers, rawHeaders: ["Host", headers.host, "Origin", externalOrigin]
    }, { onInit: (client) => { ready = once(client, "message", { signal: t.signal }); } });
    const event = socketEventSchema.parse(JSON.parse((await ready)[0].toString()));
    assert.deepEqual(event, { event: "ready", storeId, cursor: (await snapshot()).cursor });
    return client;
  };
  return {
    get app() { return app; }, databasePath, blobRoot: `${databasePath}.attachments`,
    storeId, send, get, snapshot, command, mutate, commit, upload, changes, restart, socket
  };
}

function assertError(response, status, code) {
  assert.equal(response.status, status, response.bytes.toString());
  const { error } = response.json();
  assert.equal(error.code, code);
  assert.equal(error.retryable, false);
  return error;
}

test("concurrent duplicate retries commit once and stale revisions cannot overwrite or resurrect a Drop", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const id = randomUUID();
  const create = api.command("item", id, 0, itemData());
  const receipts = await Promise.all(Array.from({ length: 8 }, () => api.commit(create)));
  for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
  assert.equal((await api.snapshot()).cursor, 1);
  assert.equal((await api.changes(0, 500)).changes.length, 1);

  const edits = ["Device A", "Device B"].map((text) => api.command("item", id, 1, itemData({ text })));
  const responses = await Promise.all(edits.map(api.mutate));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
  const winner = responses.find(({ status }) => status === 200).json().change.entities[0];
  const conflict = assertError(responses.find(({ status }) => status === 409), 409, "revision_conflict");
  assert.deepEqual(conflict.details.current, winner);
  assert.equal(winner.rev, 2);
  assert.equal((await api.snapshot()).cursor, 2);

  const deletion = api.command("item", id, 2, null);
  const deleted = await api.commit(deletion);
  const tombstone = { type: "item", id, rev: 3, deleted: true, data: null };
  assert.deepEqual(deleted.change.entities, [tombstone]);
  for (const baseRev of [0, 1, 2, 3]) {
    const error = assertError(await api.mutate(api.command("item", id, baseRev, itemData())), 409, "revision_conflict");
    assert.deepEqual(error.details.current, tombstone);
  }
  await api.restart();
  assert.deepEqual(await api.commit(create), receipts[0]);
  assert.deepEqual(await api.commit(deletion), deleted);
  assertError(await api.mutate({ ...create, data: itemData({ text: "Changed retry" }) }), 409, "id_reused");
  assert.deepEqual(await api.snapshot(), { storeId: api.storeId, cursor: 3, entities: [] });
  assert.deepEqual((await api.changes(0, 500)).changes.map(({ cursor }) => cursor), [1, 2, 3]);
});

test("edit-versus-delete races serialize without lost revisions in either ordering", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  for (const deleteFirst of [true, false]) {
    const id = randomUUID();
    await api.commit(api.command("item", id, 0, itemData()));
    const edit = api.command("item", id, 1, itemData({ text: "Edited elsewhere" }));
    const deletion = api.command("item", id, 1, null);
    const [accepted, rejected] = deleteFirst ? [deletion, edit] : [edit, deletion];
    const receipt = await api.commit(accepted);
    const error = assertError(await api.mutate(rejected), 409, "revision_conflict");
    assert.deepEqual(error.details.current, receipt.change.entities[0]);
    if (!deleteFirst) {
      await api.commit(api.command("item", id, 2, null));
      assert.deepEqual(await api.commit(edit), receipt);
      assertError(await api.mutate({ ...edit, mutationId: randomUUID() }), 409, "revision_conflict");
    }
  }
  assert.deepEqual((await api.snapshot()).entities, []);
});

test("reconnect drains contiguous replay during new commits and snapshot fallback preserves retry receipts", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const first = await api.commit(api.command("folder", randomUUID(), 0, { name: "Before disconnect" }));
  const disconnected = await api.socket();
  const closed = once(disconnected, "close", { signal: t.signal });
  disconnected.close();
  await closed;
  const second = await api.commit(api.command("item", randomUUID(), 0, itemData()));
  // No socket receives this final hint; persisted REST history is authoritative.
  await api.restart();
  const client = await api.socket();
  const firstPage = await api.changes(0);
  assert.deepEqual(firstPage, {
    storeId: api.storeId, changes: [first.change], nextCursor: 1, hasMore: true
  });
  const hint = once(client, "message", { signal: t.signal });
  const thirdCommand = api.command("folder", randomUUID(), 0, { name: "During replay" });
  const third = await api.commit(thirdCommand);
  assert.deepEqual(socketEventSchema.parse(JSON.parse((await hint)[0].toString())), {
    event: "changed", storeId: api.storeId, cursor: 3
  });
  const secondPage = await api.changes(firstPage.nextCursor);
  assert.deepEqual(secondPage.changes, [second.change]);
  assert.equal(secondPage.hasMore, true);
  const thirdPage = await api.changes(secondPage.nextCursor);
  assert.deepEqual(thirdPage.changes, [third.change]);
  assert.equal(thirdPage.hasMore, false);
  assert.deepEqual(await api.changes(thirdPage.nextCursor), {
    storeId: api.storeId, changes: [], nextCursor: 3, hasMore: false
  });

  // Retention is maintenance, not a public write route; all observations use HTTP.
  api.app.persistence.pruneChangesThrough(2);
  for (const path of [
    `/changes?storeId=${api.storeId}&after=1`,
    `/changes?storeId=${api.storeId}&after=4`,
    `/changes?storeId=${randomUUID()}&after=3`
  ]) {
    const error = assertError(await api.send("GET", path), 410, "snapshot_required");
    assert.deepEqual(error.details, { storeId: api.storeId });
  }
  assert.deepEqual((await api.changes(2)).changes, [third.change]);
  const snapshot = await api.snapshot();
  assert.equal(snapshot.cursor, 3);
  assert.deepEqual(new Set(snapshot.entities.map(({ id }) => id)),
    new Set([first, second, third].flatMap(({ change }) => change.entities.map(({ id }) => id))));
  await api.restart();
  assert.deepEqual(await api.commit(thirdCommand), third);
  const fourth = await api.commit(api.command("item", randomUUID(), 0, itemData({ text: "After snapshot" })));
  assert.deepEqual((await api.changes(snapshot.cursor)).changes, [fourth.change]);
});

test("attachment edits, failed replacement, replacement and detachment have atomic public lifecycles", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const originalId = randomUUID();
  const replacementId = randomUUID();
  const bytes = Buffer.from("original");
  assert.equal((await api.upload(originalId, bytes)).status, 200);
  const id = randomUUID();
  const data = itemData({ attachmentId: originalId });
  await api.commit(api.command("item", id, 0, data));
  await api.commit(api.command("item", id, 1, { ...data, text: "Text edit", favorite: true }));
  const download = (attachmentId) => api.send("GET", `/attachments/${attachmentId}/content?storeId=${api.storeId}`);
  assert.deepEqual((await download(originalId)).bytes, bytes);
  const replace = api.command("item", id, 2, { ...data, attachmentId: replacementId });
  const before = await api.snapshot();
  assertError(await api.mutate(replace), 409, "upload_required");
  assert.deepEqual(await api.snapshot(), before);
  assert.deepEqual((await download(originalId)).bytes, bytes);
  assertError(await api.mutate(api.command("item", randomUUID(), 0, data)), 409, "attachment_in_use");

  const replacement = Buffer.from("replacement");
  assert.equal((await api.upload(replacementId, replacement)).status, 200);
  const receipt = await api.commit(replace);
  assert.deepEqual(receipt.change.entities.map(({ type, id, rev, deleted }) => [type, id, rev, deleted]), [
    ["item", id, 3, false], ["attachment", replacementId, 1, false], ["attachment", originalId, 2, true]
  ]);
  assert.deepEqual((await api.changes(2)).changes, [receipt.change]);
  assertError(await download(originalId), 404, "not_found");
  assert.deepEqual((await download(replacementId)).bytes, replacement);
  assert.equal((await readdir(api.blobRoot)).length, 1);
  const detached = await api.commit(api.command("item", id, 3, itemData({ text: "Kept text" })));
  assert.deepEqual(detached.change.entities[1], {
    type: "attachment", id: replacementId, rev: 2, deleted: true, data: null
  });
  assertError(await download(replacementId), 404, "not_found");
  assert.deepEqual(await readdir(api.blobRoot), []);
  await api.restart();
  assert.deepEqual(await api.commit(replace), receipt);
  assert.deepEqual((await api.snapshot()).entities, [detached.change.entities[0]]);
  assert.deepEqual(await api.get("/storage/stats"), {
    liveDrops: 1, folders: 0, favorites: 0, liveAttachments: 0,
    liveAttachmentBytes: 0, stagedUploads: 0, stagedUploadBytes: 0
  });
});

test("expired stages and crash-orphaned blobs are removed at restart without deleting live bytes", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const liveId = randomUUID();
  const expiredId = randomUUID();
  const bytes = Buffer.from("keep");
  assert.equal((await api.upload(liveId, bytes)).status, 200);
  await api.commit(api.command("item", randomUUID(), 0, itemData({ attachmentId: liveId })));
  assert.equal((await api.upload(expiredId, Buffer.from("expire"))).status, 200);
  const raw = new DatabaseSync(api.databasePath);
  try {
    raw.prepare("UPDATE uploads SET staged_at = 0 WHERE id = ?").run(expiredId);
  } finally {
    raw.close();
  }
  await writeFile(join(api.blobRoot, `${randomUUID()}.blob`), "crash orphan");
  assert.equal((await readdir(api.blobRoot)).length, 3);
  await api.restart();
  assert.equal((await readdir(api.blobRoot)).length, 1);
  assert.equal((await api.get("/storage/stats")).stagedUploads, 0);
  const response = await api.send("GET", `/attachments/${liveId}/content?storeId=${api.storeId}`);
  assert.equal(response.status, 200);
  assert.deepEqual(response.bytes, bytes);
  assert.equal((await api.upload(expiredId, Buffer.from("restaged"))).status, 200);
  assert.equal((await api.get("/storage/stats")).stagedUploads, 1);
});

test("real HTTP uploads enforce the inclusive raw byte limit and clean all rejected blobs", { timeout: 15000 }, async (t) => {
  const api = await fixture(t);
  const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES);
  const id = randomUUID();
  assert.equal((await api.upload(id, bytes)).status, 200);
  const retained = await readdir(api.blobRoot);
  assert.equal(retained.length, 1);
  const before = await api.get("/storage/stats");
  assert.deepEqual(before, {
    liveDrops: 0, folders: 0, favorites: 0, liveAttachments: 0,
    liveAttachmentBytes: 0, stagedUploads: 1, stagedUploadBytes: MAX_ATTACHMENT_BYTES
  });
  // Lie about size: enforcement must count the stream, not trust metadata.
  assertError(await api.upload(randomUUID(), Buffer.concat([bytes, Buffer.of(1)]), {
    size: MAX_ATTACHMENT_BYTES
  }), 413, "file_too_large");
  assertError(await api.upload(randomUUID(), Buffer.from("bad digest"), {
    sha256: "0".repeat(64)
  }), 422, "invalid_data");
  assertError(await api.upload(randomUUID(), Buffer.from("bad size"), {
    size: 1
  }), 422, "invalid_data");
  assert.deepEqual(await readdir(api.blobRoot), retained);
  assert.deepEqual(await api.get("/storage/stats"), before);
  assert.deepEqual(await api.snapshot(), { storeId: api.storeId, cursor: 0, entities: [] });
  assert.deepEqual((await api.changes(0)).changes, []);
});

test("Favorite filters are literal AND predicates with stable title/ID ordering across restart", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const folderId = fixedId(90);
  await api.commit(api.command("folder", folderId, 0, { name: "Work" }));
  await api.commit(api.command("folder", fixedId(80), 0, { name: "Work" }));
  const rows = [
    [4, "alpha", folderId, "100%_match"],
    [3, "ALPHA", folderId, "100%_MATCH"],
    [2, null, null, "100%_match"],
    [1, undefined, folderId, "100%_match"],
    [5, "Beta", folderId, "100XXmatch"]
  ];
  for (const [number, title, folder, text] of rows) {
    await api.commit(api.command("item", fixedId(number), 0, itemData({
      favorite: true, folderId: folder, text, ...(title === undefined ? {} : { title })
    })));
  }
  await api.commit(api.command("item", fixedId(6), 0, itemData({ text: "100%_match", folderId })));
  const ids = async (query = "") => (await api.get(`/favorites${query}`)).favorites.map(({ id }) => id);
  const verify = async () => {
    assert.deepEqual(await ids(), [1, 2, 3, 4, 5].map(fixedId));
    assert.deepEqual(await ids(`?folderId=${folderId}&title=AlPhA&content=100%25_match`), [3, 4].map(fixedId));
    assert.deepEqual(await ids("?folderId=all&content=%25_"), [1, 2, 3, 4].map(fixedId));
    assert.deepEqual(await ids("?folderId=uncategorized&content=MATCH"), [fixedId(2)]);
    assert.deepEqual(await ids(`?folderId=${folderId}&title=alpha&content=absent`), []);
    assert.deepEqual((await api.get("/folders")).folders.map(({ id }) => id), [fixedId(80), folderId]);
  };
  await verify();
  await api.restart();
  await verify();
  const removed = await api.commit(api.command("item", fixedId(3), 1, itemData({
    text: "Preserved", folderId, title: "Ignored unless favorite"
  })));
  assert.equal(removed.change.entities[0].data.title, undefined);
  assert.deepEqual(await ids("?title=alpha"), [fixedId(4)]);
  assert.equal((await api.get("/storage/stats")).liveDrops, 6);
});

test("file-only Favorites survive retries, restart, and unavailable file bytes", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const saved = await api.commit(api.command("item", randomUUID(), 0, itemData({ favorite: true, title: "Saved" })));
  const savedFavorite = saved.change.entities[0];
  const attachmentId = randomUUID();
  const id = randomUUID();
  const bytes = Buffer.from("file content");
  const data = itemData({ text: "", attachmentId });
  const starred = { ...data, favorite: true };
  assertError(await api.mutate(api.command("item", id, 0, starred)), 409, "upload_required");
  assert.equal((await api.upload(attachmentId, bytes)).status, 200);
  await api.commit(api.command("item", id, 0, data));
  const star = api.command("item", id, 1, starred);
  const foreignOrigin = { origin: "https://other.example" };
  assertError(await api.send("GET", "/favorites", undefined, foreignOrigin), 403, "forbidden");
  assertError(await api.send("POST", "/mutations", star, foreignOrigin), 403, "forbidden");
  assertError(await api.mutate({ ...star, storeId: randomUUID() }), 410, "snapshot_required");
  const marked = await api.commit(star);
  assert.deepEqual(await api.commit(star), marked);
  assertError(await api.mutate({ ...star, mutationId: randomUUID() }), 409, "revision_conflict");

  await api.restart();
  assert.deepEqual(await api.commit(star), marked);
  const fileFavorite = marked.change.entities[0];
  assert.equal(fileFavorite.data.text, "");
  assert.equal(fileFavorite.data.favorite, true);
  assert.equal(fileFavorite.data.attachmentId, attachmentId);
  assert.deepEqual((await api.get("/favorites")).favorites, [fileFavorite, savedFavorite]);
  assert.deepEqual((await api.get("/favorites?title=note.txt")).favorites, []);
  assert.deepEqual((await api.get("/favorites?content=file%20content")).favorites, []);
  assert.deepEqual(await api.get("/storage/stats"), {
    liveDrops: 2, folders: 0, favorites: 2, liveAttachments: 1,
    liveAttachmentBytes: bytes.length, stagedUploads: 0, stagedUploadBytes: 0
  });
  const downloadPath = `/attachments/${attachmentId}/content?storeId=`;
  assertError(await api.send("GET", downloadPath + randomUUID()), 410, "snapshot_required");
  assert.deepEqual((await api.send("GET", downloadPath + api.storeId)).bytes, bytes);

  const [blob] = await readdir(api.blobRoot);
  await rm(join(api.blobRoot, blob));
  assert.notEqual((await api.send("GET", downloadPath + api.storeId)).status, 200);
  assert.deepEqual((await api.get("/favorites")).favorites, [fileFavorite, savedFavorite]);
  const unstar = api.command("item", id, 2, { ...data, title: null });
  const removed = await api.commit(unstar);
  assert.deepEqual(await api.commit(unstar), removed);
  assert.equal(removed.change.entities[0].data.favorite, false);
  assert.equal(removed.change.entities[0].data.attachmentId, attachmentId);
  assert.deepEqual((await api.get("/favorites")).favorites, [savedFavorite]);

  await api.commit(api.command("item", id, 3, starred));
  await api.commit(api.command("item", id, 4, null));
  assert.deepEqual((await api.get("/favorites")).favorites, [savedFavorite]);
  assertError(await api.send("GET", downloadPath + api.storeId), 404, "not_found");
});

test("file Favorites retain membership through label edits, moves, failed updates and replacement", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  const id = randomUUID();
  const originalId = randomUUID();
  const replacementId = randomUUID();
  const folderId = randomUUID();
  const bytes = Buffer.from("original favorite");
  assert.equal((await api.upload(originalId, bytes, { name: "original.txt" })).status, 200);
  let data = itemData({ text: "", attachmentId: originalId, favorite: true });
  await api.commit(api.command("item", id, 0, data));
  const download = (attachmentId) => api.send("GET", `/attachments/${attachmentId}/content?storeId=${api.storeId}`);
  const favorites = async () => (await api.get("/favorites")).favorites;

  await api.commit(api.command("folder", folderId, 0, { name: "Before rename" }));
  data = { ...data, title: "Favorite label", folderId };
  await api.commit(api.command("item", id, 1, data));
  await api.commit(api.command("folder", folderId, 1, { name: "After rename" }));
  const [moved] = await favorites();
  assert.equal(moved.data.text, "");
  assert.equal(moved.data.folderId, folderId);
  assert.equal(moved.data.title, "Favorite label");
  assert.equal((await api.snapshot()).entities.find((entity) => entity.id === originalId).data.name, "original.txt");
  assert.deepEqual((await download(originalId)).bytes, bytes);

  const before = await api.snapshot();
  const replace = api.command("item", id, 2, { ...data, attachmentId: replacementId });
  assertError(await api.mutate(replace), 409, "upload_required");
  assert.equal((await api.mutate(api.command("item", id, 2, { ...data, attachmentId: null }))).status, 422);
  assertError(await api.mutate(api.command("item", id, 1, { ...data, favorite: false })), 409, "revision_conflict");
  assert.deepEqual(await api.snapshot(), before);
  assert.deepEqual(await favorites(), [moved]);
  assert.deepEqual((await download(originalId)).bytes, bytes);

  const replacementBytes = Buffer.from("new favorite bytes");
  assert.equal((await api.upload(replacementId, replacementBytes, { name: "renamed.txt" })).status, 200);
  const replaced = await api.commit(replace);
  assert.deepEqual(await api.commit(replace), replaced);
  assert.equal((await favorites()).length, 1);
  assert.equal((await favorites())[0].data.attachmentId, replacementId);
  assertError(await download(originalId), 404, "not_found");
  assert.deepEqual((await download(replacementId)).bytes, replacementBytes);
  await api.restart();
  assert.deepEqual(await favorites(), [replaced.change.entities[0]]);
  assert.deepEqual((await download(replacementId)).bytes, replacementBytes);

  await api.commit(api.command("folder", folderId, 2, null));
  const [unfiled] = await favorites();
  assert.equal(unfiled.data.folderId, null);
  assert.equal(unfiled.data.favorite, true);
  assert.equal(unfiled.data.attachmentId, replacementId);
  const detached = await api.commit(api.command("item", id, unfiled.rev, {
    ...data, folderId: null, text: "Retained note", attachmentId: null
  }));
  assert.deepEqual(await favorites(), [detached.change.entities[0]]);
  assertError(await download(replacementId), 404, "not_found");
});

test("folder deletion and moves preserve live Drops for both commit orderings", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  for (const moveFirst of [true, false]) {
    const folderId = randomUUID();
    const id = randomUUID();
    await api.commit(api.command("folder", folderId, 0, { name: "Destination" }));
    await api.commit(api.command("item", id, 0, itemData({ favorite: true, title: "Keep" })));
    const move = api.command("item", id, 1, itemData({ favorite: true, title: "Keep", folderId }));
    if (moveFirst) {
      await api.commit(move);
      const deletion = await api.commit(api.command("folder", folderId, 1, null));
      assert.deepEqual(deletion.change.entities.map(({ type, id, rev, deleted }) => [type, id, rev, deleted]), [
        ["item", id, 3, false], ["folder", folderId, 2, true]
      ]);
      assert.equal(deletion.change.entities[0].data.folderId, null);
    } else {
      await api.commit(api.command("folder", folderId, 1, null));
      assertError(await api.mutate(move), 409, "folder_missing");
    }
    const item = (await api.snapshot()).entities.find((entity) => entity.id === id);
    assert.equal(item.deleted, false);
    assert.equal(item.data.folderId, null);
    assert.equal(item.data.favorite, true);
    assert.equal(item.data.title, "Keep");
    assert.ok((await api.get("/favorites?folderId=uncategorized")).favorites.some((entity) => entity.id === id));
  }
});

test("snapshot timeline sorts by creation time then ID, not edit time or insertion order", { timeout: 10000 }, async (t) => {
  const api = await fixture(t);
  for (const number of [3, 2, 1]) {
    await api.commit(api.command("item", fixedId(number), 0, itemData()));
  }
  // Force a timestamp tie without sleeping or depending on clock resolution.
  const raw = new DatabaseSync(api.databasePath);
  try {
    raw.prepare("UPDATE items SET created_at = ?, updated_at = ?").run(
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"
    );
    raw.prepare("UPDATE items SET created_at = ? WHERE id = ?").run(
      "2026-01-02T00:00:00.000Z", fixedId(3)
    );
  } finally {
    raw.close();
  }
  await api.commit(api.command("item", fixedId(2), 1, itemData({ text: "Latest edit, older creation" })));
  const ids = async () => (await api.snapshot()).entities.filter(({ type }) => type === "item").map(({ id }) => id);
  assert.deepEqual(await ids(), [3, 1, 2].map(fixedId));
  await api.restart();
  assert.deepEqual(await ids(), [3, 1, 2].map(fixedId));
});
