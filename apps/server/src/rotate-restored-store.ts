import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Persistence } from "./persistence.ts";
import { lockStore } from "./store-location.ts";

const path = process.env.DROP_DATABASE_PATH ?? fileURLToPath(new URL("../../../.data/store/drop.sqlite", import.meta.url));
if (!path || path === ":memory:") throw new Error("Set DROP_DATABASE_PATH to a restored database.");
const publicRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
const ownership = lockStore(path, existsSync(publicRoot) ? publicRoot : undefined, true);
try {
  const store = new Persistence(ownership.path);
  try {
    console.log(`Restored DROP store now has a new identity: ${store.rotateRestoredStore()}`);
  } finally {
    store.close();
  }
} finally {
  ownership.release();
}
