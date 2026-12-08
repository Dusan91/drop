import { useEffect, useState } from "react";
import { storageStatsSchema } from "@drop/contracts";
import type { StorageStats } from "@drop/contracts";

const count = new Intl.NumberFormat();
const bytes = new Intl.NumberFormat(undefined, { style: "unit", unit: "byte", unitDisplay: "long" });

type StorageResult = StorageStats | "loading" | "unavailable";

function OnlineStorageStats() {
  const [result, setResult] = useState<StorageResult>("loading");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    void fetch("/api/v1/storage/stats", { cache: "no-store", signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error("Storage statistics request failed.");
        return response.json();
      })
      .then((data: unknown) => {
        if (active) setResult(storageStatsSchema.parse(data));
      })
      .catch(() => {
        if (active) setResult("unavailable");
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [attempt]);

  return (
    <>
      <div role="status">
        {result === "loading" && <p>Loading storage statistics…</p>}
        {result === "unavailable" && <p>Storage statistics are unavailable. Check that you can reach your Mac and try again.</p>}
      </div>
      {typeof result === "object" && (
        <dl className="storage-stats" aria-label="Current server usage">
          <div><dt>Drops</dt><dd>{count.format(result.liveDrops)}</dd></div>
          <div><dt>Folders</dt><dd>{count.format(result.folders)}</dd></div>
          <div><dt>Favorites</dt><dd>{count.format(result.favorites)}</dd></div>
          <div><dt>Attachments</dt><dd>{count.format(result.liveAttachments)}</dd></div>
          <div><dt>Attachment size</dt><dd>{bytes.format(result.liveAttachmentBytes)}</dd></div>
          <div><dt>Staged uploads</dt><dd>{count.format(result.stagedUploads)}</dd></div>
          <div><dt>Staged upload size</dt><dd>{bytes.format(result.stagedUploadBytes)}</dd></div>
        </dl>
      )}
      <button className="settings-button" type="button" disabled={result === "loading"} onClick={() => {
        setResult("loading");
        setAttempt((current) => current + 1);
      }}>
        {result === "unavailable" ? "Retry" : "Refresh statistics"}
      </button>
    </>
  );
}

export function StorageSettings({ online }: { online: boolean }) {
  return (
    <section className="glass settings-panel storage-panel" aria-labelledby="storage-heading">
      <h2 id="storage-heading">Storage</h2>
      <p>Usage reported by your DROP server. Staged uploads are files waiting to be attached to a Drop.</p>
      {online
        ? <OnlineStorageStats />
        : <p role="status">You’re offline. Reconnect to view storage statistics.</p>}
    </section>
  );
}
