import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createApp } from "../apps/server/dist/app.js";

// Verify production-mode initialization without touching the user's dataset.
const output = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "drop-clean-state-"));
const options = {
  externalOrigin: "https://drop.example",
  webRoot: resolve("apps/web/dist"),
  databasePath: join(output, "qa.sqlite")
};
const results = [];
let storeId;
for (const phase of ["fresh", "reopened"]) {
  const app = await createApp(options);
  try {
    const read = async (path) => {
      const response = await app.inject({ url: `/api/v1/${path}`, headers: { host: "drop.example" } });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    const snapshot = await read("snapshot");
    storeId ??= snapshot.storeId;
    assert.deepEqual(snapshot, { storeId, cursor: 0, entities: [] });
    assert.deepEqual(await read("folders"), { folders: [] });
    assert.deepEqual(await read("favorites"), { favorites: [] });
    const stats = await read("storage/stats");
    assert.deepEqual(stats, {
      liveDrops: 0, folders: 0, favorites: 0, liveAttachments: 0,
      liveAttachmentBytes: 0, stagedUploads: 0, stagedUploadBytes: 0
    });
    results.push({ phase, status: "PASS", snapshot, stats });
    console.log(`PASS: ${phase} production-mode storage contains no demo data`);
  } finally {
    await app.close();
  }
}
const reportPath = join(output, "report.json");
await writeFile(reportPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
console.log(`Report: ${reportPath}`);
