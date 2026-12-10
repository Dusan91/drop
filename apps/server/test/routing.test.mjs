import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { get } from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { apiErrorSchema, socketEventSchema } from "@drop/contracts";
import { createApp } from "../dist/app.js";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const externalOrigin = "https://drop.example";
const host = "drop.example";
const headers = { host, origin: externalOrigin };

function connectEvents(app, onInit) {
  return app.injectWS("/api/v1/events", { headers, rawHeaders: ["Host", host, "Origin", externalOrigin] }, { onInit });
}

test("production serves the frontend, SPA routes, and API from one origin", async (t) => {
  const app = await createApp({ webRoot, externalOrigin });
  t.after(() => app.close());
  const read = (url) => app.inject({ url, headers: { host } });

  const home = await read("/");
  assert.equal(home.statusCode, 200);
  assert.match(home.headers["content-type"], /^text\/html/);
  const shell = home.body;
  assert.match(shell, /<div id="root">/);

  const policy = home.headers["content-security-policy"];
  for (const directive of ["script-src 'self'", "connect-src 'self' wss://drop.example", "object-src 'none'",
    "base-uri 'none'", "frame-ancestors 'none'"]) {
    assert.ok(policy.split("; ").includes(directive), policy);
  }
  for (const path of ["/index.html", "/favorites", "/quick-drop", "/folders/example", "/drops/example", "/settings?tab=theme"]) {
    const response = await read(path);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body, shell);
    assert.equal(response.headers["content-security-policy"], policy);
  }

  const assets = [...shell.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.equal(assets.length, 2);
  for (const asset of assets) {
    const response = await read(asset);
    assert.equal(response.statusCode, 200);
    assert.doesNotMatch(response.headers["content-type"], /^text\/html/);
    assert.ok(response.rawPayload.byteLength > 0);
  }

  const health = await read("/api/v1/health");
  assert.deepEqual(health.json(), { status: "ok" });

  for (const path of ["/api", "/api/v1/unknown", "/api/v1/events", "/assets/missing.js"]) {
    const response = await app.inject({ url: path, headers: { host, accept: "text/html" } });
    assert.equal(response.statusCode, 404);
    assert.equal(apiErrorSchema.parse(response.json()).error.code, "not_found");
  }
});

test("malformed bodies and read queries are rejected without a committed change", async (t) => {
  const app = await createApp({ externalOrigin });
  t.after(() => app.close());
  const before = app.persistence.getSnapshot();
  const command = JSON.stringify({
    storeId: before.storeId, mutationId: randomUUID(), id: randomUUID(),
    type: "item", op: "put", baseRev: 0,
    data: { text: "valid", favorite: false, attachmentId: null, folderId: null }
  });
  for (const payload of [
    command.replace('"text":"valid"', '"text":"other","t\\u0065xt":"valid"'),
    Buffer.concat([Buffer.from(command.slice(0, command.indexOf("valid"))), Buffer.of(0xff),
      Buffer.from(command.slice(command.indexOf("valid") + 5))]),
    command.replace('"text":"valid"', `"text":${"[".repeat(17)}"valid"${"]".repeat(17)}`)
  ]) {
    const response = await app.inject({
      method: "POST", url: "/api/v1/mutations", headers: { ...headers, "content-type": "application/json" }, payload
    });
    assert.equal(response.statusCode, 400, response.body);
  }
  for (const path of ["health?extra=1", "folders?extra=1", "storage/stats?extra=1",
    "favorites?title=%FF", "favorites?title=A&%74itle=B"]) {
    const response = await app.inject({ url: `/api/v1/${path}`, headers });
    assert.equal(response.statusCode, 400, response.body);
  }
  assert.deepEqual(app.persistence.getSnapshot(), before);
});

test("production serves the manifest, install icons, and service worker", async (t) => {
  const app = await createApp({ webRoot, externalOrigin });
  t.after(() => app.close());
  const read = (url) => app.inject({ url, headers: { host } });

  const manifestResponse = await read("/manifest.webmanifest");
  assert.equal(manifestResponse.statusCode, 200);
  assert.match(manifestResponse.headers["content-type"], /^application\/(?:manifest\+json|json)\b/);
  const manifest = manifestResponse.json();
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");

  for (const { src, sizes } of [...manifest.icons, { src: "/icons/apple-touch-icon.png", sizes: "180x180" }]) {
    const iconResponse = await read(src);
    assert.equal(iconResponse.statusCode, 200);
    assert.equal(iconResponse.headers["content-type"], "image/png");
    const png = iconResponse.rawPayload;
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, sizes);
  }

  const worker = await read("/sw.js");
  assert.equal(worker.statusCode, 200);
  assert.match(worker.headers["content-type"], /javascript/);
  assert.match(worker.body, /"\/assets\/[^"]+\.js"/);
});

test("the events socket requires the configured authority, origin and exact upgrade route", { timeout: 5000 }, async (t) => {
  const app = await createApp({ webRoot, externalOrigin });
  t.after(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  const socket = await connectEvents(app);
  const closed = once(socket, "close");
  socket.close();
  await closed;

  const upgrade = (path, admissionHeaders, key = randomBytes(16).toString("base64")) => {
    const request = get(`${origin}${path}`, {
      signal: t.signal,
      headers: [
        ...admissionHeaders, "Connection", "Upgrade", "Upgrade", "websocket",
        "Sec-WebSocket-Version", "13", "Sec-WebSocket-Key", key
      ]
    });
    return new Promise((resolve, reject) => {
      request.once("error", (error) => reject(new Error(`Upgrade to ${path} failed (${admissionHeaders.join(" ")})`, { cause: error })));
      request.once("response", (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      request.once("upgrade", (response, connection) => {
        connection.destroy();
        resolve(response.statusCode);
      });
    });
  };
  const approved = ["Host", "DROP.example:443", "Origin", "https://DROP.example:443"];
  assert.equal(await upgrade("/api/v1/events", approved), 101);
  assert.equal(await upgrade("/api/v1/events", approved, "invalid"), 400);
  assert.equal(await upgrade("/api/v1/events/", approved), 404);
  assert.equal(await upgrade("/api/v1/health", approved), 404);
  assert.equal(await upgrade("/api/v1/events", ["Host", host]), 403);
  assert.equal(await upgrade("/api/v1/events", [...approved, "Origin", externalOrigin]), 403);
  assert.equal(await upgrade("/api/v1/events", [...approved, "Host", host]), 403);
  assert.equal(await upgrade("/api/v1/events", ["Host", host, "Origin", "wss://drop.example"]), 403);
  assert.equal(await upgrade("/api/v1/events", [
    "Host", "foreign.example", "Origin", externalOrigin, "X-Forwarded-Host", host
  ]), 403);
});

test("request guards reject ambiguous authorities and require Origin before REST writes", async (t) => {
  const app = await createApp({ externalOrigin, webRoot });
  t.after(() => app.close());
  const read = (url, headers) => app.inject({ url, headers });
  assert.equal((await read("/api/v1/snapshot", { host: "DROP.example:443" })).statusCode, 200);
  assert.equal((await read("/api/v1/snapshot", { host, origin: "https://DROP.EXAMPLE:443" })).statusCode, 200);
  for (const authority of ["drop.example:80", "drop.example.", "drop.example.evil", "user@drop.example", `${host}, ${host}`]) {
    assert.equal((await read("/", { host: authority, "x-forwarded-host": host })).statusCode, 403);
    assert.equal((await read("/api/v1/unknown", { host: authority })).statusCode, 403);
  }
  for (const origin of ["https://foreign.example", "null", "http://drop.example", `${externalOrigin}/`, `${externalOrigin}, ${externalOrigin}`]) {
    const response = await read("/api/v1/snapshot", { host, origin });
    assert.equal(response.statusCode, 403);
    assert.equal(response.headers["access-control-allow-origin"], undefined);
  }

  for (const [method, url] of [["POST", "/api/v1/mutations"], ["PUT", `/api/v1/uploads/${randomUUID()}`]]) {
    const rejected = await app.inject({
      method, url, headers: { host, "content-type": "application/json", referer: externalOrigin }, payload: "{"
    });
    assert.equal(rejected.statusCode, 403);
  }
  assert.equal(app.persistence.getStoreState().cursor, 0);
});

test("the socket pings idle clients, drops missed pongs, and closes on application data", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const app = await createApp({ externalOrigin });
  t.after(() => app.close());
  await app.ready();
  const socket = await connectEvents(app);
  const peer = [...app.websocketServer.clients][0];
  socket.once("ping", (data) => socket.pong(data));
  const pong = once(peer, "pong");
  t.mock.timers.tick(30_000);
  await pong;
  assert.equal(socket.readyState, socket.OPEN);

  const dropped = once(peer, "close");
  t.mock.timers.tick(30_000);
  t.mock.timers.tick(30_000);
  await dropped;

  const sender = await connectEvents(app);
  const rejected = once(sender, "close");
  sender.send("unexpected");
  const [code] = await rejected;
  assert.equal(code, 1008);
});

test("resume covers commits during replay and recovers from unreplayable cursors", { timeout: 5000 }, async (t) => {
  const app = await createApp({ externalOrigin });
  t.after(() => app.close());
  const { storeId } = app.persistence.getStoreState();
  const commit = async (name) => {
    const response = await app.inject({
      method: "POST", url: "/api/v1/mutations", headers,
      payload: { storeId, mutationId: randomUUID(), type: "folder", id: randomUUID(), baseRev: 0, op: "put", data: { name } }
    });
    assert.equal(response.statusCode, 200, response.body);
    return response.json().change;
  };
  const changes = (after, id = storeId) => app.inject({
    url: `/api/v1/changes?storeId=${id}&after=${after}&limit=1`, headers
  });

  const first = await commit("Before disconnect");
  const second = await commit("While disconnected");
  let ready;
  const socket = await connectEvents(app, (client) => { ready = once(client, "message"); });
  assert.deepEqual(JSON.parse((await ready)[0].toString()), { event: "ready", storeId, cursor: 2 });
  const page = (await changes(0)).json();
  assert.deepEqual(page, { storeId, changes: [first], nextCursor: 1, hasMore: true });

  const hint = once(socket, "message");
  const third = await commit("While replaying");
  assert.deepEqual(JSON.parse((await hint)[0].toString()), { event: "changed", storeId, cursor: 3 });
  const secondPage = (await changes(page.nextCursor)).json();
  assert.deepEqual(secondPage, { storeId, changes: [second], nextCursor: 2, hasMore: true });
  assert.deepEqual((await changes(secondPage.nextCursor)).json(), {
    storeId, changes: [third], nextCursor: 3, hasMore: false
  });

  app.persistence.pruneChangesThrough(2);
  for (const unavailable of [await changes(1), await changes(4), await changes(3, randomUUID())]) {
    assert.equal(unavailable.statusCode, 410);
    assert.equal(unavailable.json().error.code, "snapshot_required");
    assert.deepEqual(unavailable.json().error.details, { storeId });
  }
  const snapshot = (await app.inject({ url: "/api/v1/snapshot", headers })).json();
  assert.equal(snapshot.storeId, storeId);
  assert.equal(snapshot.cursor, 3);
  assert.deepEqual(new Set(snapshot.entities), new Set([first, second, third].flatMap((change) => change.entities)));
  const fourth = await commit("After snapshot");
  assert.deepEqual((await changes(snapshot.cursor)).json().changes, [fourth]);
});

test("Favorites and folder changes preserve Drops and replay as committed sync events", { timeout: 5000 }, async () => {
  const app = await createApp({ externalOrigin });
  await app.ready();
  let readyMessage;
  const socket = await connectEvents(app, (client) => { readyMessage = once(client, "message"); });
  try {
    const [ready] = await readyMessage;
    const { storeId } = socketEventSchema.parse(JSON.parse(ready.toString()));
    assert.deepEqual(JSON.parse(ready.toString()), { event: "ready", storeId, cursor: 0 });

    const folderId = randomUUID();
    const attachmentId = randomUUID();
    app.persistence.stageUpload(storeId, attachmentId, {
      name: "note.txt", mediaType: "text/plain", size: 3, sha256: "a".repeat(64)
    }, "test-blob");
    const request = (method, path, payload) => app.inject({
      method, url: `/api/v1${path}`, headers, payload
    });
    const getJson = async (path) => {
      const response = await request("GET", path);
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const mutation = (type, id, baseRev, data) => ({
      storeId, mutationId: randomUUID(), type, id, baseRev, data, op: data === null ? "delete" : "put"
    });
    const commit = async (command) => {
      const response = await request("POST", "/mutations", command);
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const events = [];
    const finalEvent = new Promise((resolve) => {
      socket.on("message", (data) => {
        const event = socketEventSchema.parse(JSON.parse(data.toString()));
        events.push(event);
        if (event.cursor === 8) resolve();
      });
    });
    const createFolder = mutation("folder", folderId, 0, { name: "Ideas", color: "#22aa66" });
    assert.equal((await commit(createFolder)).change.cursor, 1);
    await commit(mutation("folder", folderId, 1, { name: "Work", color: "#abcdef" }));
    assert.deepEqual((await getJson("/folders")).folders[0].data, { name: "Work", color: "#abcdef" });

    const firstId = "00000000-0000-4000-8000-000000000001";
    const secondId = "00000000-0000-4000-8000-000000000002";
    const firstData = { text: "A 100% note", folderId: null, attachmentId, favorite: false };
    await commit(mutation("item", firstId, 0, firstData));
    const mark = mutation("item", firstId, 1, { ...firstData, folderId, favorite: true, title: "Note" });
    const marked = await commit(mark);
    assert.deepEqual(await commit(mark), marked);
    await commit(mutation("item", secondId, 0, {
      text: "A 100% note", folderId: null, attachmentId: null, favorite: true, title: "NOTE"
    }));
    const fileOnlyId = randomUUID();
    const fileOnly = mutation("item", fileOnlyId, 0, { ...firstData, text: "", favorite: true });
    const rejected = await request("POST", "/mutations", fileOnly);
    assert.equal(rejected.statusCode, 409);
    assert.equal(apiErrorSchema.parse(rejected.json()).error.code, "attachment_in_use");
    const empty = await request("POST", "/mutations", {
      ...fileOnly, data: { ...fileOnly.data, attachmentId: null }
    });
    assert.equal(empty.statusCode, 422);
    assert.equal(apiErrorSchema.parse(empty.json()).error.details.field, "data.text");
    const ordinaryId = randomUUID();
    await commit(mutation("item", ordinaryId, 0, {
      text: "Ordinary Drop", folderId, attachmentId: null, favorite: false
    }));

    const favoriteIds = async (query = "") => (await getJson(`/favorites${query}`)).favorites.map(({ id }) => id);
    assert.deepEqual(await favoriteIds("?folderId=all"), [firstId, secondId]);
    assert.deepEqual(await favoriteIds(`?folderId=${folderId}&title=NOTE&content=100%25`), [firstId]);
    assert.deepEqual(await favoriteIds(`?folderId=${folderId}&title=NOTE&content=missing`), []);
    assert.deepEqual(await favoriteIds("?folderId=uncategorized"), [secondId]);
    assert.equal((await request("GET", "/favorites?folderId=all&folderId=all")).statusCode, 400);

    const deletion = await commit(mutation("folder", folderId, 2, null));
    const moved = deletion.change.entities.find(({ id }) => id === firstId);
    assert.deepEqual(moved, {
      ...marked.change.entities[0], rev: 3,
      data: { ...marked.change.entities[0].data, folderId: null }
    });
    assert.equal(deletion.change.entities.find(({ id }) => id === ordinaryId).data.folderId, null);
    assert.deepEqual(deletion.change.entities.at(-1), { id: folderId, type: "folder", rev: 3, deleted: true, data: null });
    assert.deepEqual(await favoriteIds("?folderId=uncategorized&title=note&content=100%25"), [firstId, secondId]);
    assert.deepEqual((await getJson(`/changes?storeId=${storeId}&after=6`)).changes, [deletion.change]);

    const removed = await commit(mutation("item", firstId, 3, {
      ...firstData, title: "Note"
    }));
    await finalEvent;
    assert.deepEqual(events, Array.from({ length: 8 }, (_, index) => ({
      event: "changed", storeId, cursor: index + 1
    })));
    assert.deepEqual(await favoriteIds(), [secondId]);
    const { entities } = await getJson("/snapshot");
    const original = entities.find(({ id }) => id === firstId);
    assert.deepEqual(original, removed.change.entities[0]);
    assert.equal(original.data.text, firstData.text);
    assert.equal(original.data.attachmentId, attachmentId);
    assert.equal(original.data.favorite, false);
    assert.equal(original.data.title, undefined);
    assert.ok(entities.some(({ id }) => id === attachmentId));
    assert.deepEqual(await getJson("/storage/stats"), {
      liveDrops: 3, folders: 0, favorites: 1, liveAttachments: 1,
      liveAttachmentBytes: 3, stagedUploads: 0, stagedUploadBytes: 0
    });
  } finally {
    socket.close();
    await app.close();
  }
});
