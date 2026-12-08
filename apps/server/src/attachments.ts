import { randomUUID } from "node:crypto";
import {
  closeSync, constants, createReadStream, createWriteStream, fstatSync, fsyncSync, lstatSync,
  mkdirSync, mkdtempSync, openSync, realpathSync, rmdirSync
} from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable, type Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { idSchema, MAX_ATTACHMENT_BYTES, type Id, type UploadResponse } from "@drop/contracts";
import { receiveMultipart } from "./multipart.ts";
import { Persistence, PersistenceError } from "./persistence.ts";
import { directoryFlags, isWithin, nativeStorage } from "./store-location.ts";

const maxConcurrentUploads = 4;
const maxStagedBytes = 1_000_000_000;
const maxStagedUploads = 1_000;
const blobSuffix = ".blob";
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function isBlobKey(key: string): boolean {
  return key.endsWith(blobSuffix) && idSchema.safeParse(key.slice(0, -blobSuffix.length)).success;
}

export class AttachmentStorage {
  private readonly root: string;
  private readonly directory: number;
  private readonly active = new Set<string>();
  private staging = 0;
  private onDrained?: () => void;
  private readonly temporary: boolean;
  private readonly persistence: Persistence;

  constructor(persistence: Persistence, databasePath: string, webRoot?: string) {
    this.persistence = persistence;
    this.temporary = databasePath === ":memory:";
    const parent = realpathSync.native(this.temporary ? tmpdir() : dirname(databasePath));
    const publicRoot = webRoot && realpathSync.native(webRoot);
    const path = `${databasePath}.attachments`;
    if (publicRoot && this.temporary && isWithin(publicRoot, parent)) {
      throw new Error("Attachment storage must be separate from the public asset tree.");
    }
    if (this.temporary) {
      this.root = mkdtempSync(join(parent, "drop-attachments-"));
    } else {
      this.root = path;
      try {
        mkdirSync(path, { mode: 0o700 });
        const parentDirectory = openSync(parent, directoryFlags);
        try {
          fsyncSync(parentDirectory);
        } finally {
          closeSync(parentDirectory);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const directory = openSync(this.root, directoryFlags);
    const stat = fstatSync(directory);
    if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      closeSync(directory);
      throw new Error("Attachment storage must be an owner-only directory.");
    }
    this.directory = directory;
  }

  async upload(storeId: Id, attachmentId: Id, headers: IncomingHttpHeaders, payload: Readable): Promise<UploadResponse> {
    if (this.active.size >= maxConcurrentUploads) {
      throw new PersistenceError(503, "temporarily_unavailable", "Too many uploads are in progress.");
    }
    const existing = this.persistence.getUploadForRetry(storeId, attachmentId);
    if (!existing) {
      const staged = this.persistence.getStagedUsage();
      const reservations = this.staging + 1;
      if (staged.count + reservations > maxStagedUploads ||
        staged.bytes + reservations * MAX_ATTACHMENT_BYTES > maxStagedBytes) {
        throw new PersistenceError(507, "storage_full", "The unclaimed upload storage limit has been reached.");
      }
      this.staging++;
    }
    const key = `${randomUUID()}${blobSuffix}`;
    this.active.add(key);
    let created = false;
    try {
      const meta = await receiveMultipart(payload, headers, () => {
        if (existing) return new Writable({ write(_chunk, _encoding, done) { done(); } });
        const fd = this.openBlob(key, constants.O_WRONLY | constants.O_EXCL | constants.O_CREAT);
        created = true;
        return createWriteStream("", { fd });
      });
      if (existing) {
        const current = this.persistence.getUploadForRetry(storeId, attachmentId);
        if (!current) throw new PersistenceError(503, "temporarily_unavailable", "The previous upload expired; try again.");
        if (!isDeepStrictEqual(current.meta, meta)) {
          throw new PersistenceError(409, "id_reused", "Attachment ID already used.");
        }
        return { attachmentId, meta };
      }
      // Flush both file bytes and their directory entry before acquiring a database reference.
      const fd = this.openBlob(key, readFlags);
      try {
        this.requirePrivateBlob(fd, meta.size);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.assertDirectory();
      fsyncSync(this.directory);
      return { attachmentId, meta: this.persistence.stageUpload(storeId, attachmentId, meta, key, Date.now(), maxStagedBytes).meta };
    } finally {
      try {
        if (created) this.removeIfUnreferenced(key);
      } finally {
        if (!existing) this.staging--;
        this.active.delete(key);
        if (!this.active.size) this.onDrained?.();
      }
    }
  }

  download(storeId: Id, id: Id) {
    const attachment = this.persistence.getLiveAttachment(storeId, id);
    if (!attachment) throw new PersistenceError(404, "not_found", "Attachment not found.");
    // Pin the file before any await; an in-flight reader survives unlink after a later deletion.
    const fd = this.openBlob(attachment.blobKey, readFlags);
    try {
      this.requirePrivateBlob(fd, attachment.meta.size);
      return { meta: attachment.meta, stream: createReadStream("", { fd }) };
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  sweep(): void {
    this.assertDirectory();
    this.persistence.expireUploads();
    for (const key of nativeStorage.listAt(this.directory)) {
      if (isBlobKey(key) && !this.active.has(key)) this.removeIfUnreferenced(key);
    }
  }

  async close(): Promise<void> {
    if (this.active.size) await new Promise<void>((resolve) => { this.onDrained = resolve; });
    try {
      if (this.temporary) {
        this.assertDirectory();
        for (const key of nativeStorage.listAt(this.directory)) {
          if (isBlobKey(key)) nativeStorage.unlinkAt(this.directory, key);
        }
        rmdirSync(this.root);
      }
    } finally {
      closeSync(this.directory);
    }
  }

  private assertDirectory(): void {
    const current = lstatSync(this.root);
    const opened = fstatSync(this.directory);
    if (current.dev !== opened.dev || current.ino !== opened.ino || (current.mode & 0o077) !== 0) {
      throw new Error("Attachment storage directory changed.");
    }
  }

  private openBlob(key: string, flags: number): number {
    if (!isBlobKey(key)) throw new Error("Invalid stored blob key.");
    this.assertDirectory();
    return nativeStorage.openAt(this.directory, key, flags, 0o600);
  }

  private requirePrivateBlob(fd: number, size: number): void {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== size || stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
      throw new Error("Attachment blob is not a matching private regular file.");
    }
  }

  private removeIfUnreferenced(key: string): void {
    if (this.persistence.isBlobReferenced(key)) return;
    this.assertDirectory();
    try {
      nativeStorage.unlinkAt(this.directory, key);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
