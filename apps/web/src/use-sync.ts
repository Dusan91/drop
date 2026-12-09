import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAttachment, prepareAttachment } from "./sync-api";
import { putDrop } from "./favorites-model";
import { editBase, entityKey, outboxFailures, project } from "./sync-model";
import type { Attachment, Edit, OutboxEntry } from "./sync-model";
import { syncLock, watchSync } from "./sync";
import type { SyncView } from "./sync";
import { cacheFile, discardFailed, persistEdit, QueueError, readFile, retryFailed } from "./sync-storage";

export function useSync() {
  const [view, setView] = useState<SyncView>(() => ({
    store: undefined, confirmed: [], outbox: [], connection: navigator.onLine ? "connecting" : "offline"
  }));
  const [queueError, setQueueError] = useState("");
  const watcher = useRef<ReturnType<typeof watchSync> | null>(null);
  useEffect(() => {
    const instance = watchSync(setView);
    watcher.current = instance;
    return () => {
      watcher.current = null;
      instance.stop();
    };
  }, []);

  async function queue(edit: Edit, attachment?: Attachment, options?: Parameters<typeof persistEdit>[3]) {
    setQueueError("");
    try {
      if (!view.store) throw new QueueError("Connect to your Mac to finish setup before saving a Drop.");
      if (!navigator.locks) throw new QueueError("This browser can’t safely queue edits.");
      const mutation = await persistEdit(view.store.storeId, edit, attachment, options);
      watcher.current?.outboxChanged();
      return mutation;
    } catch (error) {
      setQueueError(error instanceof QueueError ? error.message :
        "This edit wasn’t saved to this browser. Keep your draft and try again or free up browser storage.");
      return null;
    }
  }

  async function recover(action: "retry" | "discard", id: string) {
    setQueueError("");
    try {
      await navigator.locks.request(syncLock, () => action === "retry" ? retryFailed(id) : discardFailed(id));
      watcher.current?.outboxChanged();
    } catch (error) {
      setQueueError(error instanceof QueueError ? error.message : "Couldn’t update the saved draft. Try again.");
    }
  }

  const activeStoreId = view.store?.storeId;
  const openAttachment = useCallback(async (
    id: string,
    storeId = activeStoreId,
    options?: { signal: AbortSignal; cache: boolean }
  ) => {
    if (!storeId) return null;
    const saved = await readFile(storeId, id);
    if (saved) return saved;
    if (!navigator.onLine || storeId !== activeStoreId || options?.signal.aborted) return null;
    const blob = await fetchAttachment(storeId, id, options?.signal);
    // Previews can read existing offline copies without saving another file.
    if (options?.cache !== false) void cacheFile(storeId, id, blob).catch(() => {});
    return blob;
  }, [activeStoreId]);

  async function resolve(entry: OutboxEntry, action: "copy" | "overwrite" | "unfile", replacement?: File) {
    setQueueError("");
    const original = entry.mutation;
    const current = view.confirmed.find((entity) => entityKey(entity) === entityKey(original));
    const options = { replaces: original.mutationId, expectedBase: action === "copy" ? undefined : editBase(current) };
    const id = action === "copy" ? crypto.randomUUID() : original.id;
    const baseRev = action === "copy" ? 0 : current?.rev ?? (action === "unfile" && original.baseRev === 0 ? 0 : undefined);
    if (baseRev === undefined || (action !== "copy" && (current?.deleted || original.storeId !== view.store?.storeId))) {
      setQueueError("This entry is no longer available. You can save a copy of the draft.");
      return;
    }
    if (action === "unfile" && current?.type === "item" && !current.deleted) {
      await queue(putDrop(current, { folderId: null }), undefined, options);
    } else if (original.op === "delete") {
      await queue({ type: original.type, op: "delete", id, baseRev, data: null }, undefined, options);
    } else if (original.type === "folder") {
      await queue({ type: "folder", op: "put", id, baseRev, data: original.data }, undefined, options);
    } else {
      const data = { ...original.data };
      const previousFile = current?.type === "item" && !current.deleted ? current.data.attachmentId : null;
      let attachment: Attachment | undefined;
      try {
        if (data.attachmentId && (action === "copy" || data.attachmentId !== previousFile)) {
          if (replacement) {
            attachment = await prepareAttachment(replacement);
          } else {
            const meta = entry.fileMeta;
            const blob = meta && await openAttachment(data.attachmentId, original.storeId);
            if (!blob || !meta) throw new Error();
            attachment = { id: crypto.randomUUID(), meta, blob };
          }
          data.attachmentId = attachment.id;
        }
      } catch {
        setQueueError("Couldn’t recover the attachment. Select the original file and try again.");
        return;
      }
      if (action === "copy" || action === "unfile") data.folderId = null;
      await queue({ type: "item", op: "put", id, baseRev, data, authorDeviceLabel: original.authorDeviceLabel },
        attachment, options);
    }
  }

  const failures = outboxFailures(view);
  const { entities, sources } = project(view);
  return {
    ...view, entities, sources, failures, queueError, queue, recover, resolve, openAttachment,
    pending: view.outbox.length - failures.size,
    reconnect: () => watcher.current?.reconnect()
  };
}
