import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const envFile = new URL("../../.env", import.meta.url);
if (existsSync(envFile)) {
  loadEnvFile(envFile);
}

const host = "127.0.0.1";
const apiPort = process.env.API_PORT ?? "3200";
const webPort = Number(process.env.VITE_PORT ?? "5501");

if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
  throw new Error("VITE_PORT must be an integer from 1 to 65535.");
}

function appShellWorker(): Plugin {
  const publicFiles = {
    "manifest.webmanifest": /^application\/(?:manifest\+json|json)$/,
    "icons/drop.svg": /^image\/svg\+xml$/,
    "icons/drop-192.png": /^image\/png$/,
    "icons/drop-512.png": /^image\/png$/,
    "icons/apple-touch-icon.png": /^image\/png$/
  };

  return {
    name: "drop-app-shell-worker",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const index = bundle["index.html"];
        if (index?.type !== "asset") this.error("Missing app shell HTML.");

        const worker = readFileSync(new URL("./sw.js", import.meta.url), "utf8");
        const version = createHash("sha256").update(worker).update(index.source);
        const files: Record<string, RegExp> = { "/index.html": /^text\/html$/ };
        for (const [path, mime] of Object.entries(publicFiles)) {
          files[`/${path}`] = mime;
          version.update(readFileSync(new URL(`./public/${path}`, import.meta.url)));
        }
        for (const [path, output] of Object.entries(bundle)) {
          if (output.type === "chunk") files[`/${path}`] = /^(?:text|application)\/javascript$/;
          else if (path.endsWith(".css")) files[`/${path}`] = /^text\/css$/;
        }

        const entries = Object.entries(files).sort().map(([path, mime]) => `${JSON.stringify(path)}: ${mime}`);
        const allowlist = `const SHELL_FILES = {\n  ${entries.join(",\n  ")}\n};\n`;
        const cacheName = `drop-app-shell-${version.update(allowlist).digest("hex").slice(0, 16)}`;
        this.emitFile({
          type: "asset",
          fileName: "sw.js",
          source: `const CACHE_NAME = ${JSON.stringify(cacheName)};\n${allowlist}\n${worker}`
        });
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), appShellWorker()],
  server: {
    host,
    port: webPort,
    strictPort: true,
    allowedHosts: ["dusans-macbook-pro.tail2eb84c.ts.net"],
    proxy: {
      "^/api(?:/|\\?|$)": {
        target: `http://${host}:${apiPort}`,
        // Keep the browser-facing Host and Origin so Fastify can compare them.
        changeOrigin: false,
        ws: true
      }
    }
  }
});
