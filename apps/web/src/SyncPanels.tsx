import { useState } from "react";
import { canRetry, entityKey } from "./sync-model";
import type { OutboxEntry, SyncFailure } from "./sync-model";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;

export function SyncStatus({ sync, showConnected }: { sync: Sync; showConnected: boolean }) {
  const { connection, pending, failures, outbox, sending, store, error, queueError } = sync;
  const status = {
    connecting: "Connecting to your Mac…",
    connected: showConnected ? "Connected to your Mac." : undefined,
    offline: store ? "You’re offline. Saved edits will sync when you reconnect." : "You’re offline. Connect to your Mac to finish setup.",
    unreachable: "Can’t reach your Mac. Saved edits will sync when it’s available."
  }[connection];
  const pendingStatus = pending > 0 ? `${pending} ${pending === 1 ? "edit" : "edits"} ${sending ? "syncing" : "pending"}.` : undefined;
  return (
    <>
      <div role="status">
        {(status || pendingStatus || error) && (
          <p className="offline-note">{status} {pendingStatus} {error}</p>
        )}
        {queueError && <p className="offline-note">{queueError}</p>}
      </div>
      {connection === "unreachable" && <button className="settings-button" type="button" onClick={sync.reconnect}>Reconnect</button>}
      {failures.size > 0 && (
        <section className="glass settings-panel sync-panel" aria-label="Edits that need attention">
          <h2>Edits that need attention</h2>
          {outbox.map((entry) => {
            const failure = failures.get(entry.mutation.mutationId);
            if (!failure) return null;
            return <FailedDraft key={entry.mutation.mutationId} entry={entry} failure={failure} sync={sync} />;
          })}
        </section>
      )}
    </>
  );
}

function FailedDraft({ entry, failure, sync }: { entry: OutboxEntry; failure: SyncFailure; sync: Sync }) {
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  const { mutation, base } = entry;
  const recovery = sync.outbox.find(({ replaces }) => replaces === mutation.mutationId);
  const current = mutation.storeId === sync.store?.storeId ?
    sync.confirmed.find((entity) => entityKey(entity) === entityKey(mutation)) : undefined;
  const hasFile = mutation.type === "item" && mutation.op === "put" && mutation.data.attachmentId !== null;
  const draft = mutation.op === "delete" ? "Delete" :
    mutation.type === "folder" ? mutation.data.name : mutation.data.text || "Attachment";

  async function resolve(action: "copy" | "overwrite" | "unfile") {
    setBusy(true);
    try {
      await sync.resolve(entry, action, file);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <p>{failure.message}</p>
      <details>
        <summary>Review draft</summary>
        <p className="drop-text">Draft: {draft}</p>
        {failure.code === "revision_conflict" && <>
          <p className="drop-text">Original: {describe(base)}</p>
          <p className="drop-text">On your Mac: {describe(current ?? failure.current)}</p>
        </>}
        {hasFile && <p>Attachment: {entry.fileMeta?.name ?? "Unknown file"}</p>}
        {hasFile && !recovery && <label>
          Reselect the file if it’s missing <input type="file" disabled={busy} onChange={(event) => setFile(event.currentTarget.files?.[0])} />
        </label>}
        {recovery ? <>
          <p>A recovery edit has been saved. The original draft is kept until it syncs.</p>
          {canRetry(failure.code) && <>
            <button className="settings-button" type="button"
              onClick={() => void sync.recover("retry", mutation.mutationId)}>Retry original draft</button>
            {!recovery.attempted && <button className="settings-button" type="button"
              onClick={() => void sync.recover("discard", recovery.mutation.mutationId)}>Cancel recovery edit</button>}
          </>}
        </> : <>
          {canRetry(failure.code) && <button className="settings-button" type="button"
            onClick={() => void sync.recover("retry", mutation.mutationId)}>Retry</button>}
          {mutation.op === "put" && !canRetry(failure.code) && <button className="settings-button" type="button" disabled={busy || !sync.store}
            onClick={() => void resolve("copy")}>Save as new</button>}
          {failure.code === "revision_conflict" && current && !current.deleted &&
            <button className="settings-button" type="button" disabled={busy}
              onClick={() => void resolve("overwrite")}>Apply draft over revision {current.rev}</button>}
          {failure.code === "folder_missing" && <>
            {current?.type === "item" && !current.deleted && <p>
              Removing the folder keeps the current Drop’s content. Use Save as new to keep other changes in this draft.
            </p>}
            <button className="settings-button" type="button" disabled={busy}
              onClick={() => void resolve("unfile")}>Save without a folder</button>
          </>}
          <button className="settings-button" type="button" disabled={busy} onClick={() => {
            if (confirm("Discard this draft and any edits that depend on it?")) void sync.recover("discard", mutation.mutationId);
          }}>Discard draft</button>
        </>}
      </details>
    </div>
  );
}

function describe(entity: Sync["confirmed"][number] | null | undefined) {
  if (entity === undefined) return "Unavailable";
  if (!entity || entity.deleted) return "No longer available";
  if (entity.type === "folder" || entity.type === "attachment") return entity.data.name;
  return entity.data.text || "Attachment";
}

