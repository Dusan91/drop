import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  ApiError, ChangesResponse, Entity, FavoritesQuery, FileMeta, Id, Mutation, MutationResponse, Snapshot
} from "@drop/contracts";
import { migrate, transaction } from "./migrations.ts";

const uploadLifetime = 24 * 60 * 60 * 1000;

type StoreRow = { store_id: Id; cursor: number; retained_after: number };
type EntityRow = { id: Id; rev: number; deleted: 0 | 1 };
type FolderRow = EntityRow & { name_json: string; color_json: string | null };
type ItemRow = EntityRow & {
  text_json: string;
  folder_id: Id | null;
  attachment_id: Id | null;
  favorite: number;
  title_json: string | null;
  author_device_label_json: string | null;
  created_at: string | null;
  updated_at: string | null;
};
type AttachmentRow = EntityRow & { meta_json: string; blob_key: string };
type UploadRow = { meta_json: string; blob_key: string };
type BlobRecord = { meta: FileMeta; blobKey: string };
type StorageUsage = {
  liveDrops: number;
  folders: number;
  favorites: number;
  liveAttachments: number;
  liveAttachmentBytes: number;
  stagedUploads: number;
  stagedUploadBytes: number;
};

type LiveEntity = Snapshot["entities"][number];
type ItemEntity = Extract<LiveEntity, { type: "item" }>;
type FolderEntity = Extract<LiveEntity, { type: "folder" }>;

export class PersistenceError extends Error {
  readonly status: number;
  readonly body: ApiError;

  constructor(status: number, code: string, message: string, details: ApiError["error"]["details"] = {}) {
    super(message);
    this.status = status;
    this.body = { error: { code, message, retryable: status === 503, details } };
  }
}

const selectItems = `
  SELECT items.*, (favorites.item_id IS NOT NULL) AS favorite, favorites.title_json
  FROM items LEFT JOIN favorites ON favorites.item_id = items.id
`;

function folderEntity(row: FolderRow): FolderEntity {
  return {
    type: "folder", id: row.id, rev: row.rev, deleted: false,
    data: {
      name: JSON.parse(row.name_json),
      ...(row.color_json === null ? {} : { color: JSON.parse(row.color_json) })
    }
  };
}

function itemEntity(row: ItemRow): ItemEntity {
  return {
    type: "item", id: row.id, rev: row.rev, deleted: false,
    data: {
      text: JSON.parse(row.text_json), folderId: row.folder_id,
      favorite: row.favorite === 1, attachmentId: row.attachment_id,
      ...(row.title_json === null ? {} : { title: JSON.parse(row.title_json) }),
      ...(row.author_device_label_json === null ? {} : { authorDeviceLabel: JSON.parse(row.author_device_label_json) }),
      ...(row.created_at === null ? {} : { createdAt: row.created_at }),
      ...(row.updated_at === null ? {} : { updatedAt: row.updated_at })
    }
  };
}

export class Persistence {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
      migrate(db);
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  close(): void {
    this.db.close();
  }

  rotateRestoredStore(): Id {
    return transaction(this.db, "write", () => {
      const id = randomUUID();
      this.db.exec("DELETE FROM changes; DELETE FROM receipts; DELETE FROM uploads;");
      this.db.prepare("UPDATE store SET store_id = ?, cursor = 0, retained_after = 0 WHERE singleton = 1").run(id);
      return id;
    });
  }

  getStoreState(): { storeId: Id; cursor: number } {
    const store = this.readStore();
    return { storeId: store.store_id, cursor: store.cursor };
  }

  listFolders(): FolderEntity[] {
    const rows = this.db.prepare("SELECT * FROM folders WHERE deleted = 0 ORDER BY id").all() as FolderRow[];
    return rows.map(folderEntity);
  }

  listFavorites({ folderId = "all", title = "", content = "" }: FavoritesQuery): ItemEntity[] {
    const titleNeedle = title.toLowerCase();
    const contentNeedle = content.toLowerCase();
    const rows = this.db.prepare(`
      ${selectItems}
      WHERE items.deleted = 0 AND favorites.item_id IS NOT NULL
        AND (? = 'all' OR items.folder_id IS ?)
      ORDER BY items.id
    `).all(folderId, folderId === "uncategorized" ? null : folderId) as ItemRow[];
    return rows.map(itemEntity)
      .filter(({ data }) => (data.title ?? "").toLowerCase().includes(titleNeedle)
        && data.text.toLowerCase().includes(contentNeedle))
      .sort((left, right) => {
        const a = (left.data.title ?? "").toLowerCase();
        const b = (right.data.title ?? "").toLowerCase();
        return a < b ? -1 : a > b ? 1 : 0;
      });
  }

  getSnapshot(): Snapshot {
    return transaction(this.db, "read", () => {
      const { storeId, cursor } = this.getStoreState();
      const items = this.db.prepare(`
        ${selectItems} WHERE items.deleted = 0 ORDER BY items.created_at DESC, items.id
      `).all() as ItemRow[];
      const attachments = this.db.prepare("SELECT * FROM attachments WHERE deleted = 0 ORDER BY id").all() as AttachmentRow[];
      return {
        storeId, cursor,
        entities: [
          ...this.listFolders(),
          ...items.map(itemEntity),
          ...attachments.map((row) => ({
            type: "attachment" as const, id: row.id, rev: row.rev, deleted: false as const,
            data: JSON.parse(row.meta_json)
          }))
        ]
      };
    });
  }

  getChanges(storeId: Id, after: number, limit = 100): ChangesResponse {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new PersistenceError(400, "invalid_request", "Invalid change cursor or page size.");
    }
    return transaction(this.db, "read", () => {
      const store = this.requireStore(storeId);
      if (after < store.retained_after || after > store.cursor) {
        throw this.snapshotRequired(store.store_id);
      }
      const rows = this.db.prepare(`
        SELECT * FROM changes WHERE cursor > ? ORDER BY cursor LIMIT ?
      `).all(after, limit) as { cursor: number; mutation_id: Id; entities_json: string }[];
      const nextCursor = rows.at(-1)?.cursor ?? after;
      return {
        storeId, nextCursor, hasMore: nextCursor < store.cursor,
        changes: rows.map((row) => ({
          cursor: row.cursor, mutationId: row.mutation_id, entities: JSON.parse(row.entities_json)
        }))
      };
    });
  }

  pruneChangesThrough(cursor: number): void {
    transaction(this.db, "write", () => {
      const store = this.readStore();
      if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > store.cursor) {
        throw new RangeError("Retention cursor must be between zero and the current cursor.");
      }
      if (cursor > store.retained_after) {
        this.db.prepare("DELETE FROM changes WHERE cursor <= ?").run(cursor);
        this.db.prepare("UPDATE store SET retained_after = ? WHERE singleton = 1").run(cursor);
      }
    });
  }

  // Accepts a validated wire mutation. No caller-visible state changes until COMMIT succeeds.
  applyMutation(mutation: Mutation, now?: number): MutationResponse {
    return transaction(this.db, "write", () => {
      const store = this.requireStore(mutation.storeId);
      const requestJson = JSON.stringify(mutation);
      const receipt = this.db.prepare(`
        SELECT request_json, result_json FROM receipts WHERE mutation_id = ?
      `).get(mutation.mutationId) as { request_json: string; result_json: string } | undefined;
      if (receipt) {
        if (!isDeepStrictEqual(JSON.parse(receipt.request_json), JSON.parse(requestJson))) {
          throw new PersistenceError(409, "id_reused", "Mutation ID already used for a different request.");
        }
        return JSON.parse(receipt.result_json) as MutationResponse;
      }

      const current = this.getTarget(mutation.type, mutation.id);
      const canCreate = mutation.op === "put" && mutation.baseRev === 0 && current === null;
      if (!canCreate && (!current || current.deleted || current.rev !== mutation.baseRev)) {
        throw new PersistenceError(409, "revision_conflict", "The record has changed.", { current });
      }
      const rev = (current?.rev ?? 0) + 1;
      const entities = mutation.type === "folder"
        ? this.writeFolder(mutation, rev)
        : this.writeItem(mutation, current?.type === "item" && !current.deleted ? current : null, rev, now ?? Date.now());
      const cursor = store.cursor + 1;
      const result = { storeId: store.store_id, change: { cursor, mutationId: mutation.mutationId, entities } };

      this.db.prepare("UPDATE store SET cursor = ? WHERE singleton = 1").run(cursor);
      this.db.prepare("INSERT INTO changes VALUES (?, ?, ?)").run(cursor, mutation.mutationId, JSON.stringify(entities));
      this.db.prepare("INSERT INTO receipts VALUES (?, ?, ?)").run(mutation.mutationId, requestJson, JSON.stringify(result));
      return result;
    });
  }

  // Call only after the verified bytes have been durably installed at blobKey.
  stageUpload(storeId: Id, id: Id, meta: FileMeta, blobKey: string, now = Date.now(), maxStagedBytes = Infinity): BlobRecord {
    return transaction(this.db, "write", () => {
      this.requireStore(storeId);
      const attachment = this.getAttachmentRow(id);
      const existing = attachment ?? this.getUnexpiredUpload(id, now);
      if (existing) {
        if (attachment?.deleted || !isDeepStrictEqual(JSON.parse(existing.meta_json), meta)) {
          throw new PersistenceError(409, "id_reused", "Attachment ID already used.");
        }
        return { meta, blobKey: existing.blob_key };
      }
      const { bytes } = this.db.prepare(`
        SELECT coalesce(sum(json_extract(meta_json, '$.size')), 0) AS bytes FROM uploads WHERE staged_at > ?
      `).get(now - uploadLifetime) as { bytes: number };
      if (bytes + meta.size > maxStagedBytes) {
        throw new PersistenceError(507, "storage_full", "The unclaimed upload storage limit has been reached.");
      }
      this.db.prepare(`
        INSERT INTO uploads VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET meta_json = excluded.meta_json,
          blob_key = excluded.blob_key, staged_at = excluded.staged_at
      `).run(id, JSON.stringify(meta), blobKey, now);
      return { meta, blobKey };
    });
  }

  getStagedUsage() {
    // Expired stages still occupy disk until the sweep removes them.
    return this.db.prepare(`
      SELECT count(*) AS count, coalesce(sum(json_extract(meta_json, '$.size')), 0) AS bytes
      FROM uploads
    `).get() as { count: number; bytes: number };
  }

  getUploadForRetry(storeId: Id, id: Id, now = Date.now()): BlobRecord | undefined {
    this.requireStore(storeId);
    const attachment = this.getAttachmentRow(id);
    if (attachment?.deleted) throw new PersistenceError(409, "id_reused", "Attachment ID already used.");
    const row = attachment ?? this.getUnexpiredUpload(id, now);
    if (row) return { meta: JSON.parse(row.meta_json), blobKey: row.blob_key };
  }

  getLiveAttachment(storeId: Id, id: Id): BlobRecord | null {
    return transaction(this.db, "read", () => {
      this.requireStore(storeId);
      const row = this.getAttachmentRow(id);
      return row && !row.deleted ? { meta: JSON.parse(row.meta_json), blobKey: row.blob_key } : null;
    });
  }

  expireUploads(now = Date.now()): string[] {
    const rows = this.db.prepare("DELETE FROM uploads WHERE staged_at <= ? RETURNING blob_key")
      .all(now - uploadLifetime) as { blob_key: string }[];
    return rows.map((row) => row.blob_key);
  }

  // File cleanup must coordinate this check and unlink with active readers and installers.
  isBlobReferenced(blobKey: string): boolean {
    return this.db.prepare(`
      SELECT 1 FROM attachments WHERE blob_key = ?
      UNION ALL SELECT 1 FROM uploads WHERE blob_key = ? LIMIT 1
    `).get(blobKey, blobKey) !== undefined;
  }

  // Logical usage from committed metadata. Stages count until claimed or removed.
  getStorageUsage(): StorageUsage {
    return this.db.prepare(`
      SELECT (SELECT count(*) FROM items WHERE deleted = 0) AS liveDrops,
        (SELECT count(*) FROM folders WHERE deleted = 0) AS folders,
        (SELECT count(*) FROM favorites) AS favorites,
        live.count AS liveAttachments, live.bytes AS liveAttachmentBytes,
        staged.count AS stagedUploads, staged.bytes AS stagedUploadBytes
      FROM (SELECT count(*) AS count, coalesce(sum(json_extract(meta_json, '$.size')), 0) AS bytes
        FROM attachments WHERE deleted = 0) AS live
      CROSS JOIN (SELECT count(*) AS count, coalesce(sum(json_extract(meta_json, '$.size')), 0) AS bytes
        FROM uploads) AS staged
    `).get() as StorageUsage;
  }

  private readStore(): StoreRow {
    return this.db.prepare("SELECT * FROM store WHERE singleton = 1").get() as StoreRow;
  }

  requireStore(storeId: Id): StoreRow {
    const store = this.readStore();
    if (store.store_id !== storeId) {
      throw this.snapshotRequired(store.store_id);
    }
    return store;
  }

  private snapshotRequired(storeId: Id): PersistenceError {
    return new PersistenceError(410, "snapshot_required", "A fresh snapshot is required.", { storeId });
  }

  private getTarget(type: Mutation["type"], id: Id): Entity | null {
    if (type === "folder") {
      const row = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id) as FolderRow | undefined;
      if (!row) return null;
      return row.deleted ? { type, id, rev: row.rev, deleted: true, data: null } : folderEntity(row);
    }
    const row = this.db.prepare(`${selectItems} WHERE items.id = ?`).get(id) as ItemRow | undefined;
    if (!row) return null;
    return row.deleted ? { type, id, rev: row.rev, deleted: true, data: null } : itemEntity(row);
  }

  private writeFolder(mutation: Extract<Mutation, { op: "delete" }> | Extract<Mutation, { type: "folder" }>, rev: number): Entity[] {
    const { id, data } = mutation;
    if (data === null) {
      const moved = this.db.prepare(`
        ${selectItems} WHERE items.folder_id = ? AND items.deleted = 0 ORDER BY items.id
      `).all(id) as ItemRow[];
      this.db.prepare("UPDATE items SET folder_id = NULL, rev = rev + 1 WHERE folder_id = ? AND deleted = 0").run(id);
      this.db.prepare("UPDATE folders SET rev = ?, deleted = 1, name_json = NULL, color_json = NULL WHERE id = ?").run(rev, id);
      return [
        ...moved.map((row) => itemEntity({ ...row, rev: row.rev + 1, folder_id: null })),
        { type: "folder", id, rev, deleted: true, data: null }
      ];
    }
    this.db.prepare(`
      INSERT INTO folders (id, rev, deleted, name_json, color_json) VALUES (?, ?, 0, ?, ?)
      ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, name_json = excluded.name_json,
        color_json = excluded.color_json
    `).run(id, rev, JSON.stringify(data.name), data.color === undefined ? null : JSON.stringify(data.color));
    return [{ type: "folder", id, rev, deleted: false, data }];
  }

  private writeItem(
    mutation: Extract<Mutation, { op: "delete" }> | Extract<Mutation, { type: "item" }>,
    current: ItemEntity | null, rev: number, now: number
  ): Entity[] {
    const { id, data } = mutation;
    const previousId = current?.data.attachmentId ?? null;
    const nextId = data?.attachmentId ?? null;
    const attachments: Entity[] = [];

    if (mutation.op === "put" && data) {
      if (data.favorite && data.text.trim().length === 0) {
        throw new PersistenceError(422, "invalid_data", "A Favorite requires nonblank Drop text.", { field: "data.text" });
      }
      if (data.folderId && !this.db.prepare("SELECT 1 FROM folders WHERE id = ? AND deleted = 0").get(data.folderId)) {
        throw new PersistenceError(409, "folder_missing", "The destination folder is unavailable.");
      }
      if (nextId && nextId !== previousId) {
        attachments.push(this.claimAttachment(nextId, now));
      }
      const timestamp = new Date(Math.max(now, Date.parse(current?.data.updatedAt ?? "") || now)).toISOString();
      // Keep string values lossless across the native SQLite text boundary.
      this.db.prepare(`
        INSERT INTO items (
          id, rev, deleted, text_json, folder_id, attachment_id, author_device_label_json, created_at, updated_at
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET rev = excluded.rev, text_json = excluded.text_json,
          folder_id = excluded.folder_id, attachment_id = excluded.attachment_id, updated_at = excluded.updated_at
      `).run(id, rev, JSON.stringify(data.text), data.folderId, nextId,
        JSON.stringify(mutation.authorDeviceLabel ?? null), timestamp, timestamp);
    }

    if (data?.favorite) {
      this.db.prepare(`
        INSERT INTO favorites (item_id, title_json) VALUES (?, ?)
        ON CONFLICT(item_id) DO UPDATE SET title_json = excluded.title_json
      `).run(id, data.title === undefined ? null : JSON.stringify(data.title));
    } else {
      this.db.prepare("DELETE FROM favorites WHERE item_id = ?").run(id);
    }

    if (!data) {
      this.db.prepare(`
        UPDATE items SET rev = ?, deleted = 1, text_json = NULL, folder_id = NULL, attachment_id = NULL,
          author_device_label_json = NULL, created_at = NULL, updated_at = NULL WHERE id = ?
      `).run(rev, id);
    }
    if (previousId && previousId !== nextId) {
      const row = this.db.prepare(`
        UPDATE attachments SET rev = rev + 1, deleted = 1, meta_json = NULL, blob_key = NULL
        WHERE id = ? RETURNING rev
      `).get(previousId) as { rev: number };
      attachments.push({ type: "attachment", id: previousId, rev: row.rev, deleted: true, data: null });
    }
    const item = this.getTarget("item", id);
    if (!item) throw new Error("The written Drop is missing.");
    return [item, ...attachments];
  }

  private getAttachmentRow(id: Id): AttachmentRow | undefined {
    return this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
  }

  private getUnexpiredUpload(id: Id, now: number): UploadRow | undefined {
    return this.db.prepare("SELECT meta_json, blob_key FROM uploads WHERE id = ? AND staged_at > ?")
      .get(id, now - uploadLifetime) as UploadRow | undefined;
  }

  private claimAttachment(id: Id, now: number): Entity {
    const existing = this.getAttachmentRow(id);
    if (existing) {
      throw existing.deleted
        ? new PersistenceError(409, "id_reused", "Attachment ID has been retired.")
        : new PersistenceError(409, "attachment_in_use", "The attachment already belongs to a Drop.");
    }
    const upload = this.getUnexpiredUpload(id, now);
    if (!upload) {
      throw new PersistenceError(409, "upload_required", "Upload the attachment before saving the Drop.");
    }
    this.db.prepare("INSERT INTO attachments VALUES (?, 1, 0, ?, ?)").run(id, upload.meta_json, upload.blob_key);
    this.db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
    return { type: "attachment", id, rev: 1, deleted: false, data: JSON.parse(upload.meta_json) };
  }
}
