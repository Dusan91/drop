import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";

const host = "127.0.0.1";
if (process.env.HOST !== undefined && process.env.HOST !== host) {
  throw new Error("DROP must bind to 127.0.0.1.");
}
const port = Number(process.env.API_PORT ?? "3200");
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("API_PORT must be an integer from 1 to 65535.");
}

const development = process.argv.includes("--dev");
const webPort = Number(process.env.VITE_PORT ?? "5501");
if (development && (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535)) {
  throw new Error("VITE_PORT must be an integer from 1 to 65535.");
}
const externalOrigin = development ? `http://${host}:${webPort}` : process.env.DROP_EXTERNAL_ORIGIN;
if (!externalOrigin) throw new Error("DROP_EXTERNAL_ORIGIN is required in production.");

const webRoot = development
  ? undefined
  : fileURLToPath(new URL("../../web/dist/", import.meta.url));

if (webRoot) {
  await access(join(webRoot, "index.html")).catch(() => {
    throw new Error("Frontend build is missing or unreadable. Run pnpm build before pnpm start.");
  });
}

const databasePath = process.env.DROP_DATABASE_PATH ?? fileURLToPath(new URL("../../../.data/store/drop.sqlite", import.meta.url));
if (databasePath === "" || databasePath === ":memory:") {
  throw new Error("DROP_DATABASE_PATH must be a persistent SQLite file path.");
}
const app = await createApp({ externalOrigin, development, webRoot, logger: true, databasePath });
try {
  await app.listen({ host, port });
} catch (error) {
  await app.close();
  throw error;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    void app.close().catch(() => {
      process.exitCode = 1;
    });
  });
}
