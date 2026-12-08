import { fileMetaSchema, mutationSchema } from "@drop/contracts";
import type { Change, Entity, Mutation, Snapshot } from "@drop/contracts";
import { canRetry, editBase, entityKey, outboxFailures, project, referencedFile } from "./sync-model";
import type { Attachment, Edit, OutboxEntry, Replica } from "./sync-model";

const stores = ["store", "entities", "outbox", "files"] as const;
type Stores = Record<typeof stores[number], IDBObjectStore>;
let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("drop-shared", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("store");
      db.createObjectStore("entities");
      db.createObjectStore("outbox", { keyPath: "sequence", autoIncrement: true });
      db.createObjectStore("files");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        database = undefined;
      };
      db.onclose = () => { database = undefined; };
      resolve(db);
    };
  }).catch((error: unknown) => {
    database = undefined;
    throw error;
  });
  return database;
}

// Run writes inside the last read's success callback, while the transaction is active.
async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (tables: Stores, done: (value: T) => void, abort: (error: unknown) => void) => void
) {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([...stores], mode, mode === "readwrite" ? { durability: "strict" } : undefined);
    const tables = Object.fromEntries(stores.map((name) => [name, tx.objectStore(name)])) as Stores;
    let result: T;
    let failure: unknown;
    function abort(error: unknown) {
      failure = error;
      tx.abort();
    }
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure ?? tx.error);
    try {
      operation(tables, (value) => { result = value; }, abort);
    } catch (error) {
      abort(error);
    }
  });
}

function withReplica(tables: Stores, abort: (error: unknown) => void, use: (replica: Replica) => void) {
  const store = tables.store.get("active");
  const confirmed = tables.entities.getAll();
  const outbox = tables.outbox.getAll();
  outbox.onsuccess = () => {
    try {
      use({ store: store.result, confirmed: confirmed.result, outbox: outbox.result });
    } catch (error) {
      abort(error);
    }
  };
}

export function readReplica() {
  return transaction<Replica>("readonly", (tables, done, abort) => withReplica(tables, abort, done));
}

export class QueueError extends Error {}

export function persistEdit(storeId: string, edit: Edit, attachment?: Attachment, { replaces, expectedBase }: {
  replaces?: string;
  expectedBase?: string;
} = {}) {
  return transaction<Mutation>("readwrite", (tables, done, abort) => withReplica(tables, abort, (replica) => {
    if (replica.store?.storeId !== storeId) throw new QueueError("The library changed. Review your draft and try again.");
    if (replaces) {
      const failure = outboxFailures(replica).get(replaces);
      if (!failure || canRetry(failure.code) || replica.outbox.some((entry) => entry.replaces === replaces)) {
        throw new QueueError("This draft can’t be replaced. Review its recovery options.");
      }
    }
    const parsed = mutationSchema.safeParse({ ...edit, storeId, mutationId: crypto.randomUUID() });
    if (!parsed.success) throw new QueueError("This edit is invalid. Check the fields and try again.");
    const mutation = parsed.data;
    const { entities, sources } = project(replica);
    const key = entityKey(mutation);
    const base = entities.get(key) ?? null;
    if (mutation.baseRev !== (base?.rev ?? 0) || base?.deleted || (!base && mutation.op === "delete") ||
      (expectedBase !== undefined && expectedBase !== editBase(base, sources.get(key)))) {
      throw new QueueError("This entry changed. Review the latest version before saving your draft.");
    }
    const dependencies = new Set(sources.get(key));
    if (mutation.type === "item" && mutation.op === "put" && mutation.data.folderId) {
      const folderKey = entityKey({ type: "folder", id: mutation.data.folderId });
      const folder = entities.get(folderKey);
      if (!folder || folder.deleted) throw new QueueError("Choose an available folder before saving.");
      if (!replica.confirmed.some((entity) => entityKey(entity) === folderKey && !entity.deleted)) {
        for (const pending of sources.get(folderKey) ?? []) dependencies.add(pending);
      }
    }
    if (attachment && (referencedFile(mutation) !== attachment.id ||
      entities.has(entityKey({ type: "attachment", id: attachment.id })))) {
      throw new QueueError("Use a new attachment ID for a new file.");
    }
    if (attachment && (!fileMetaSchema.safeParse(attachment.meta).success || attachment.blob.size !== attachment.meta.size)) {
      throw new QueueError("The attachment is invalid. Select the file again before saving.");
    }
    const fileId = referencedFile(mutation);
    const file = fileId ? entities.get(entityKey({ type: "attachment", id: fileId })) : undefined;
    tables.outbox.add({
      mutation, base, dependencies: [...dependencies], replaces,
      attachment: attachment && { id: attachment.id, meta: attachment.meta },
      fileMeta: attachment?.meta ?? (file?.type === "attachment" && !file.deleted ? file.data : undefined)
    } satisfies Omit<OutboxEntry, "sequence">);
    if (attachment) tables.files.add(attachment.blob, [storeId, attachment.id]);
    done(mutation);
  }));
}

function pruneFiles(tables: Stores, pending: OutboxEntry[], retain: (storeId: string, id: string) => boolean) {
  const protectedKeys = new Set(pending.flatMap(({ mutation }) => {
    const id = referencedFile(mutation);
    return id ? [`${mutation.storeId}:${id}`] : [];
  }));
  const keys = tables.files.getAllKeys();
  keys.onsuccess = () => {
    for (const key of keys.result as [string, string][]) {
      const [storeId, id] = key;
      if (!protectedKeys.has(`${storeId}:${id}`) && !retain(storeId, id)) tables.files.delete(key);
    }
  };
}

function reconcile(tables: Stores, outbox: OutboxEntry[], storeId: string, cursor: number, ids: Set<string>) {
  const acknowledged = outbox.filter((entry) => entry.mutation.storeId === storeId &&
    (ids.has(entry.mutation.mutationId) || (entry.acknowledgedAt ?? Infinity) <= cursor));
  const retired = new Set(acknowledged.map(({ mutation }) => mutation.mutationId));
  const byId = new Map(outbox.map((entry) => [entry.mutation.mutationId, entry]));
  const replaced = new Set<string>();
  for (const entry of acknowledged) {
    let original = entry.replaces;
    while (original && !replaced.has(original)) {
      replaced.add(original);
      original = byId.get(original)?.replaces;
    }
  }
  return outbox.filter((entry) => {
    if (retired.has(entry.mutation.mutationId) || replaced.has(entry.mutation.mutationId)) {
      tables.outbox.delete(entry.sequence);
      return false;
    }
    if (!entry.failure && entry.dependencies.some((id) => replaced.has(id))) {
      entry.failure = { code: "dependency_failed", message: "An earlier edit was replaced. Review this draft before applying it." };
      tables.outbox.put(entry);
    }
    return true;
  });
}

export function installSnapshot(snapshot: Snapshot) {
  return transaction<void>("readwrite", (tables, done, abort) => withReplica(tables, abort, ({ outbox }) => {
    const { storeId, cursor, entities } = snapshot;
    tables.entities.clear();
    for (const entity of entities) tables.entities.put(entity, entityKey(entity));
    tables.store.put({ storeId, cursor }, "active");
    const pending = reconcile(tables, outbox, storeId, cursor, new Set());
    const live = new Set(entities.filter((entity) => entity.type === "attachment").map(({ id }) => id));
    pruneFiles(tables, pending, (scope, id) => scope === storeId && live.has(id));
    done();
  }));
}

export function applyChanges(store: NonNullable<Replica["store"]>, changes: Change[], nextCursor: number) {
  return transaction<void>("readwrite", (tables, done, abort) => withReplica(tables, abort, (replica) => {
    if (replica.store?.storeId !== store.storeId || replica.store.cursor !== store.cursor) {
      throw new Error("The cached cursor changed during synchronization.");
    }
    let cursor = store.cursor;
    const ids = new Set<string>();
    const liveFiles = new Set(replica.confirmed.filter(({ type, deleted }) => type === "attachment" && !deleted)
      .map(({ id }) => id));
    for (const change of changes) {
      if (change.cursor <= store.cursor) continue;
      if (change.cursor !== cursor + 1) throw new Error("The server returned a gap in the change history.");
      for (const entity of change.entities) {
        tables.entities.put(entity, entityKey(entity));
        if (entity.type === "attachment") {
          if (entity.deleted) liveFiles.delete(entity.id);
          else liveFiles.add(entity.id);
        }
      }
      cursor = change.cursor;
      ids.add(change.mutationId);
    }
    if (cursor !== nextCursor) throw new Error("The server returned an invalid cursor.");
    tables.store.put({ storeId: store.storeId, cursor }, "active");
    const pending = reconcile(tables, replica.outbox, store.storeId, cursor, ids);
    pruneFiles(tables, pending, (scope, id) => scope === store.storeId && liveFiles.has(id));
    done();
  }));
}

export function saveEntry(entry: OutboxEntry) {
  return transaction<void>("readwrite", (tables, done, abort) => withReplica(tables, abort, (replica) => {
    if (!replica.outbox.some(({ sequence }) => sequence === entry.sequence)) throw new Error("Missing queued edit.");
    if (replica.store?.storeId === entry.mutation.storeId && (entry.acknowledgedAt ?? Infinity) <= replica.store.cursor) {
      const remaining = reconcile(tables, replica.outbox, replica.store.storeId, replica.store.cursor,
        new Set([entry.mutation.mutationId]));
      const live = new Set(replica.confirmed.filter(({ type, deleted }) => type === "attachment" && !deleted)
        .map(({ id }) => id));
      pruneFiles(tables, remaining, (scope, id) => scope === replica.store?.storeId && live.has(id));
    } else {
      tables.outbox.put(entry);
    }
    done();
  }));
}

export function discardFailed(mutationId: string) {
  return transaction<void>("readwrite", (tables, done, abort) => withReplica(tables, abort, (replica) => {
    const entry = replica.outbox.find(({ mutation }) => mutation.mutationId === mutationId);
    const failures = outboxFailures(replica);
    const original = entry?.replaces && failures.get(entry.replaces);
    if (!entry || !(failures.has(mutationId) || (original && canRetry(original.code) && !entry.attempted))) return done();
    if (replica.outbox.some((candidate) => candidate.replaces === mutationId)) {
      throw new QueueError("Resolve the recovery edit before discarding this draft.");
    }
    const discarded = new Set([mutationId]);
    const pending = replica.outbox.filter((candidate) => {
      if (!discarded.has(candidate.mutation.mutationId) &&
        !candidate.dependencies.some((id) => discarded.has(id))) return true;
      discarded.add(candidate.mutation.mutationId);
      tables.outbox.delete(candidate.sequence);
      return false;
    });
    const live = new Set(replica.confirmed.filter(({ type, deleted }) => type === "attachment" && !deleted)
      .map(({ id }) => id));
    pruneFiles(tables, pending, (scope, id) => scope === replica.store?.storeId && live.has(id));
    done();
  }));
}

export function retryFailed(mutationId: string) {
  return transaction<void>("readwrite", (tables, done, abort) => withReplica(tables, abort, (replica) => {
    const entry = replica.outbox.find(({ mutation }) => mutation.mutationId === mutationId);
    if (entry?.mutation.storeId === replica.store?.storeId && entry?.failure && canRetry(entry.failure.code)) {
      tables.outbox.put({ ...entry, failure: undefined });
    }
    done();
  }));
}

export function readFile(storeId: string, id: string) {
  return transaction<Blob | undefined>("readonly", (tables, done) => {
    const request = tables.files.get([storeId, id]);
    request.onsuccess = () => done(request.result);
  });
}

export function cacheFile(storeId: string, id: string, blob: Blob) {
  return transaction<void>("readwrite", (tables, done) => {
    const store = tables.store.get("active");
    const entity = tables.entities.get(entityKey({ type: "attachment", id }));
    entity.onsuccess = () => {
      const current: Entity | undefined = entity.result;
      if (store.result?.storeId === storeId && current && !current.deleted) tables.files.put(blob, [storeId, id]);
      done();
    };
  });
}
