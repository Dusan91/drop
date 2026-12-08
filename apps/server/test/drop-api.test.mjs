import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { MAX_ATTACHMENT_BYTES, mutationResponseSchema, snapshotSchema } from "@drop/contracts";
import { createApp } from "../dist/app.js";

const boundary = "drop-test-boundary";
const contentType = `multipart/form-data; boundary=${boundary}`;
const externalOrigin = "https://drop.example.com";
const headers = { host: "drop.example.com", origin: externalOrigin };
const exec = promisify(execFile);

function metadata(bytes, name = "résumé (2026).pdf", mediaType = "application/pdf") {
  return { name, mediaType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function multipart(meta, bytes) {
  const prefix = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify(meta)}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ignored"\r\n`
    + "Content-Type: application/octet-stream\r\n\r\n"
  );
  return [prefix, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)];
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "drop-api-"));
  const databasePath = join(directory, "test.sqlite");
  const blobRoot = `${databasePath}.attachments`;
  const webRoot = join(directory, "public");
  await mkdir(webRoot);
  let app = await createApp({ databasePath, externalOrigin, webRoot });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true });
  });

  const get = (url) => app.inject({ url, headers });
  const snapshot = async () => snapshotSchema.parse((await get("/api/v1/snapshot")).json());
  const { storeId } = await snapshot();
  const uploadPath = (id) => `/api/v1/uploads/${id}?storeId=${storeId}`;
  const download = (id) => get(`/api/v1/attachments/${id}/content?storeId=${storeId}`);
  const upload = (id, meta, bytes) => app.inject({
    method: "PUT", url: uploadPath(id), headers: { ...headers, "content-type": contentType },
    payload: Buffer.concat(multipart(meta, bytes))
  });
  const mutate = (payload) => app.inject({ method: "POST", url: "/api/v1/mutations", headers, payload });
  const command = (data) => ({ storeId, id: randomUUID(), mutationId: randomUUID(), type: "item", op: "put", baseRev: 0, data });
  const restart = async () => {
    await app.close();
    app = await createApp({ databasePath, externalOrigin, webRoot });
  };

  return { get app() { return app; }, get, databasePath, blobRoot, webRoot, storeId, snapshot, uploadPath, upload, download, mutate, command, restart };
}

test("timeline mutations preserve text, original author, server timestamps and exact receipts", async (t) => {
  const api = await fixture(t);
  const data = { text: "A link: https://example.com\n```js\nconst n = 1;\n```", folderId: null, favorite: false, attachmentId: null };
  const create = { ...api.command(data), authorDeviceLabel: "Office laptop" };
  const response = await api.mutate(create);
  assert.equal(response.statusCode, 200, response.body);
  const first = mutationResponseSchema.parse(response.json());
  const stored = first.change.entities[0].data;
  assert.equal(stored.authorDeviceLabel, "Office laptop");
  assert.equal(stored.text, data.text);
  assert.equal(stored.createdAt, stored.updatedAt);

  const edit = {
    ...create, mutationId: randomUUID(), baseRev: 1, authorDeviceLabel: "Phone",
    data: { ...data, text: "https://example.org" }
  };
  const edited = mutationResponseSchema.parse((await api.mutate(edit)).json()).change.entities[0];
  assert.equal(edited.data.authorDeviceLabel, "Office laptop");
  assert.equal(edited.data.createdAt, stored.createdAt);
  assert.ok(edited.data.updatedAt >= stored.updatedAt);
  assert.equal(edited.data.text, edit.data.text);
  assert.deepEqual((await api.mutate(create)).json(), first);
  assert.deepEqual((await api.snapshot()).entities, [edited]);
  const page = await api.get(`/api/v1/changes?storeId=${api.storeId}&after=1&limit=1`);
  assert.deepEqual(page.json().changes[0].entities, [edited]);
});

test("verified stages survive restart, retry without extra blobs, and become unavailable after deletion", async (t) => {
  const api = await fixture(t);
  const id = randomUUID();
  const bytes = Buffer.from("%PDF-1.7\n");
  const meta = metadata(bytes);
  const responses = await Promise.all([api.upload(id, meta, bytes), api.upload(id, meta, bytes)]);
  for (const response of responses) {
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { attachmentId: id, meta });
  }
  const keys = await readdir(api.blobRoot);
  assert.equal(keys.length, 1);
  assert.ok(!keys[0].includes(id));
  await symlink(join(api.blobRoot, keys[0]), join(api.webRoot, "upload.pdf"));
  assert.equal((await api.get("/upload.pdf")).statusCode, 404);
  assert.equal((await api.download(id)).statusCode, 404);
  assert.equal((await api.snapshot()).cursor, 0);
  await writeFile(join(api.blobRoot, `${randomUUID()}.blob`), "unreferenced");
  await api.restart();
  assert.deepEqual(await readdir(api.blobRoot), keys);

  const create = api.command({ text: "", folderId: null, favorite: false, attachmentId: id });
  assert.equal((await api.mutate(create)).statusCode, 200);
  assert.equal((await api.upload(id, meta, bytes)).statusCode, 200);
  const download = await api.download(id);
  assert.equal(download.statusCode, 200);
  assert.deepEqual(download.rawPayload, bytes);
  assert.equal(download.headers["content-type"], "application/octet-stream");
  assert.equal(download.headers["x-content-type-options"], "nosniff");
  assert.equal(download.headers["cross-origin-resource-policy"], "same-origin");
  assert.equal(download.headers["cache-control"], "no-store");
  assert.equal(download.headers["content-disposition"], "attachment; filename=\"attachment\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%282026%29.pdf");
  assert.equal((await api.upload(id, { ...meta, name: "other.pdf" }, bytes)).statusCode, 409);
  const { data, ...target } = create;
  const deletion = { ...target, mutationId: randomUUID(), baseRev: 1, op: "delete", data: null };
  assert.equal((await api.mutate(deletion)).statusCode, 200);
  assert.equal((await api.download(id)).statusCode, 404);
  assert.equal((await api.upload(id, meta, bytes)).statusCode, 409);
  assert.deepEqual(await readdir(api.blobRoot), []);
});

test("raw upload limit is inclusive and malformed or interrupted streams leave no stage", async (t) => {
  const api = await fixture(t);
  const bytes = Buffer.alloc(MAX_ATTACHMENT_BYTES);
  const image = metadata(bytes, "image.png", "image/png");
  const accepted = await api.upload(randomUUID(), image, bytes);
  assert.equal(accepted.statusCode, 200, accepted.body);
  const oversized = await api.upload(randomUUID(), image, Buffer.concat([bytes, Buffer.of(1)]));
  assert.equal(oversized.statusCode, 413, oversized.body);
  assert.equal(oversized.json().error.code, "file_too_large");

  const small = Buffer.from("abc");
  const meta = metadata(small);
  assert.equal((await api.upload(randomUUID(), { ...meta, sha256: "0".repeat(64) }, small)).statusCode, 422);
  assert.equal((await api.upload(randomUUID(), { ...meta, name: "bad/name" }, small)).statusCode, 422);
  const [prefix, , suffix] = multipart(meta, small);
  const duplicate = await api.app.inject({
    method: "PUT", url: api.uploadPath(randomUUID()),
    headers: { ...headers, "content-type": contentType },
    payload: Buffer.concat([Buffer.from(prefix.toString().replace('"size":3', '"size":0,"size":3')), small, suffix])
  });
  assert.equal(duplicate.statusCode, 422, duplicate.body);
  const badMeta = Buffer.from(prefix.toString().replace('name="meta"\r\n\r\n', 'name="meta"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'));
  badMeta[badMeta.indexOf("résumé")] = 0xff;
  const invalidEncoding = await api.app.inject({
    method: "PUT", url: api.uploadPath(randomUUID()), headers: { ...headers, "content-type": contentType },
    payload: Buffer.concat([badMeta, small, suffix])
  });
  assert.equal(invalidEncoding.statusCode, 422, invalidEncoding.body);
  const incomplete = await api.app.inject({
    method: "PUT", url: api.uploadPath(randomUUID()),
    headers: { ...headers, "content-type": contentType },
    payload: Buffer.concat(multipart(meta, small).slice(0, 2))
  });
  assert.equal(incomplete.statusCode, 400, incomplete.body);

  const retained = await readdir(api.blobRoot);
  assert.equal(retained.length, 1);
  const address = await api.app.listen({ host: "127.0.0.1", port: 0 });
  const connection = request(address + api.uploadPath(randomUUID()), {
    method: "PUT", headers: { ...headers, "content-type": contentType }
  });
  connection.on("error", () => {});
  try {
    connection.write(multipart(meta, small)[0]);
    connection.write(Buffer.alloc(65_536));
    for (let i = 0; i < 100 && (await readdir(api.blobRoot)).length === 1; i++) await setTimeout(10);
    assert.equal((await readdir(api.blobRoot)).length, 2);
    const modulePath = new URL("../dist/app.js", import.meta.url).href;
    const options = JSON.stringify({ databasePath: api.databasePath, externalOrigin, webRoot: api.webRoot });
    await assert.rejects(exec(process.execPath, ["--input-type=module", "-e",
      `await (await import(${JSON.stringify(modulePath)})).createApp(${options})`]), /store is already in use/);
    assert.equal((await readdir(api.blobRoot)).length, 2);
  } finally {
    connection.destroy();
  }
  for (let i = 0; i < 100 && (await readdir(api.blobRoot)).length !== 1; i++) await setTimeout(10);
  assert.deepEqual(await readdir(api.blobRoot), retained);
  assert.equal(api.app.persistence.getStorageUsage().stagedUploads, 1);
});

test("streaming framing rejection and disconnects release the staged object reservation", { timeout: 5000 }, async (t) => {
  const api = await fixture(t);
  const address = await api.app.listen({ host: "127.0.0.1", port: 0 });
  assert.equal(api.app.server.maxConnections, 128);
  assert.equal(api.app.server.requestTimeout, 120_000);
  const incomplete = request(address + api.uploadPath(randomUUID()), {
    method: "PUT", headers: { ...headers, "content-type": contentType }
  });
  t.after(() => incomplete.destroy());
  const rejected = new Promise((resolve, reject) => {
    incomplete.on("error", reject);
    incomplete.once("response", (response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  incomplete.write(Buffer.alloc(49_000, "x"));
  assert.equal(await rejected, 413); // Never send the boundary or finish the request.
  incomplete.destroy();
  assert.deepEqual(await readdir(api.blobRoot), []);

  const empty = Buffer.alloc(0);
  const meta = metadata(empty);
  for (let n = 0; n < 999; n++) {
    api.app.persistence.stageUpload(api.storeId, randomUUID(), meta, `${randomUUID()}.blob`);
  }
  const pending = request(address + api.uploadPath(randomUUID()), {
    method: "PUT", headers: { ...headers, "content-type": contentType }
  });
  pending.on("error", () => {});
  try {
    const [prefix] = multipart(meta, empty);
    pending.write(prefix);
    pending.write(Buffer.alloc(64));
    for (let i = 0; i < 100 && (await readdir(api.blobRoot)).length === 0; i++) await setTimeout(10);
    assert.equal((await readdir(api.blobRoot)).length, 1);
    assert.equal((await api.upload(randomUUID(), meta, empty)).statusCode, 507);
  } finally {
    pending.destroy();
  }
  for (let i = 0; i < 100 && (await readdir(api.blobRoot)).length; i++) await setTimeout(10);
  const lastId = randomUUID();
  assert.equal((await api.upload(lastId, meta, empty)).statusCode, 200);
  assert.equal((await api.upload(randomUUID(), meta, empty)).statusCode, 507);
  assert.equal((await api.upload(lastId, meta, empty)).statusCode, 200);
  assert.equal(api.app.persistence.getStorageUsage().stagedUploads, 1000);
});

test("private storage is checked before opening SQLite, and blob symlinks cannot redirect downloads", async (t) => {
  const api = await fixture(t);
  const sentinel = join(api.webRoot, "sentinel");
  const bytes = Buffer.from("keep private");
  await writeFile(sentinel, bytes);
  await assert.rejects(createApp({ databasePath: join(api.webRoot, "new", "drop.sqlite"), externalOrigin, webRoot: api.webRoot }),
    /separate from the public asset tree/);
  const unsafe = `${api.databasePath}.other`;
  await symlink(sentinel, `${unsafe}-wal`);
  await assert.rejects(createApp({ databasePath: unsafe, externalOrigin, webRoot: api.webRoot }), /database or sidecar/);
  assert.deepEqual(await readdir(api.webRoot), ["sentinel"]);
  const id = randomUUID();
  assert.equal((await api.upload(id, metadata(bytes), bytes)).statusCode, 200);
  const create = api.command({ text: "", folderId: null, favorite: false, attachmentId: id });
  assert.equal((await api.mutate(create)).statusCode, 200);
  const [blob] = await readdir(api.blobRoot);
  await unlink(join(api.blobRoot, blob));
  await symlink(sentinel, join(api.blobRoot, blob));
  const blocked = await api.download(id);
  assert.equal(blocked.statusCode, 500, blocked.body);
  assert.equal((await api.mutate({ ...create, op: "delete", data: null, baseRev: 1, mutationId: randomUUID() })).statusCode, 200);
  assert.deepEqual(await readFile(sentinel), bytes);
  assert.deepEqual(await readdir(api.blobRoot), []);
});

test("offline restore changes replica identity and preserves live data and bytes", async (t) => {
  const api = await fixture(t);
  const oldId = api.storeId;
  const bytes = Buffer.from("restored file");
  const attachmentId = randomUUID();
  assert.equal((await api.upload(attachmentId, metadata(bytes), bytes)).statusCode, 200);
  const command = api.command({ text: "Keep this Drop", folderId: null, favorite: false, attachmentId });
  assert.equal((await api.mutate(command)).statusCode, 200);
  const before = await api.snapshot();
  const cli = ["dist/rotate-restored-store.js"];
  const config = { cwd: new URL("../", import.meta.url), env: { ...process.env, DROP_DATABASE_PATH: api.databasePath } };
  await assert.rejects(exec(process.execPath, cli, config), /store is already in use/);
  await api.app.close();
  await exec(process.execPath, cli, config);
  await api.restart();
  const restored = await api.snapshot();
  assert.notEqual(restored.storeId, oldId);
  assert.equal(restored.cursor, 0);
  assert.deepEqual(restored.entities, before.entities);
  assert.equal((await api.get(`/api/v1/changes?storeId=${oldId}&after=${before.cursor}`)).json().error.code, "snapshot_required");
  assert.equal((await api.mutate(command)).json().error.code, "snapshot_required");
  assert.deepEqual((await api.get(`/api/v1/attachments/${attachmentId}/content?storeId=${restored.storeId}`)).rawPayload, bytes);
});
