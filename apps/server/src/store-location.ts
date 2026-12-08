import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const nativeStorage = createRequire(import.meta.url)("../dist/storage.node") as {
  openAt(directory: number, name: string, flags: number, mode: number): number;
  unlinkAt(directory: number, name: string): void;
  listAt(directory: number): string[];
  lockFile(fd: number): void;
};

export const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

export function isWithin(root: string, path: string) {
  const remainder = relative(root, path);
  return remainder !== ".." && !remainder.startsWith("../") && !isAbsolute(remainder);
}

function missingAllowed<T>(read: () => T) {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function canonicalParent(path: string): string {
  const existing = missingAllowed(() => realpathSync.native(path));
  if (existing) return existing;
  // A dangling symlink is not a missing directory.
  if (missingAllowed(() => lstatSync(path))) throw new Error("Invalid store parent directory.");
  return join(canonicalParent(dirname(path)), basename(path));
}

export function lockStore(databasePath: string, webRoot?: string, mustExist = false) {
  const parent = canonicalParent(dirname(resolve(databasePath)));
  const name = basename(databasePath);
  const path = join(parent, name);
  const lock = `${name}.lock`;
  const files = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`, join(parent, lock)];
  const blobRoot = `${path}.attachments`;
  const publicRoot = webRoot && realpathSync.native(webRoot);
  if (publicRoot && ([...files, blobRoot].some((entry) => isWithin(publicRoot, entry)) || isWithin(blobRoot, publicRoot))) {
    throw new Error("DROP storage must be separate from the public asset tree.");
  }
  for (const file of files) {
    const stat = missingAllowed(() => lstatSync(file));
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("Invalid DROP database or sidecar.");
    if (file === path && mustExist && !stat) throw new Error("The restored database does not exist.");
  }
  const blobStat = missingAllowed(() => lstatSync(blobRoot));
  if (blobStat && (!blobStat.isDirectory() || blobStat.uid !== process.getuid?.() || (blobStat.mode & 0o077))) {
    throw new Error("Attachment storage must be an owner-only directory.");
  }
  if (mustExist && !blobStat) throw new Error("The restored attachment directory does not exist.");
  mkdirSync(parent, { mode: 0o700, recursive: true });
  const directory = openSync(parent, directoryFlags);
  let fd: number;
  try {
    fd = nativeStorage.openAt(directory, lock, constants.O_CREAT | constants.O_RDWR | constants.O_NONBLOCK, 0o600);
  } finally {
    closeSync(directory);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
      throw new Error("DROP store lock must be a private regular file.");
    }
    nativeStorage.lockFile(fd);
  } catch (error) {
    closeSync(fd);
    if ((error as NodeJS.ErrnoException).code === "EAGAIN") throw new Error("The DROP store is already in use.");
    throw error;
  }
  return { path, release: () => closeSync(fd) };
}
