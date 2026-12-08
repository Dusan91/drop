import { useState } from "react";
import type { ReactNode } from "react";
import { downloadAttachment } from "./download-attachment";
import { DropComposer } from "./DropComposer";
import { DropMarkdown } from "./DropMarkdown";
import { putDrop } from "./favorites-model";
import type { LiveDrop } from "./favorites-model";
import { editBase, entityKey } from "./sync-model";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;

const sentTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function DropTimeline({ path, sync, children }: { path: string; sync: Sync; children: ReactNode }) {
  const [section, id] = path.slice(1).split("/");
  if (section === "folders" && sync.entities.get(entityKey({ type: "folder", id }))?.deleted !== false) return children;

  const localCreates = new Map<string, number>();
  const failed = new Set<string>();
  for (const entry of sync.outbox) {
    const { mutation, sequence } = entry;
    if (mutation.type !== "item" || mutation.storeId !== sync.store?.storeId) continue;
    if (sync.failures.has(mutation.mutationId)) failed.add(mutation.id);
    else if (mutation.baseRev === 0) localCreates.set(mutation.id, sequence);
  }
  const drops = [...sync.entities.values()].filter((entity) => entity.type === "item" && !entity.deleted)
    .filter((item) => section === "" || (section === "folders" && item.data.folderId === id) ||
      (section === "drops" && item.id === id))
    .sort((a, b) => (localCreates.get(b.id) ?? -1) - (localCreates.get(a.id) ?? -1) ||
      (b.data.createdAt ?? "").localeCompare(a.data.createdAt ?? "") || a.id.localeCompare(b.id));
  if (!drops.length) return children;

  return (
    <section className="drop-timeline" aria-label="Drops timeline">
      {drops.map((item) => <DropMessage key={`${sync.store?.storeId}:${item.id}`} item={item} sync={sync}
        failed={failed.has(item.id)} local={localCreates.has(item.id)} />)}
    </section>
  );
}

function selectCopyField(field: HTMLTextAreaElement | null) {
  field?.focus();
  field?.select();
}

function DropMessage({ item, sync, failed, local }: { item: LiveDrop; sync: Sync; failed: boolean; local: boolean }) {
  const [editing, setEditing] = useState<{ item: LiveDrop; expectedBase: string; fileName?: string }>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [manualCopy, setManualCopy] = useState<string>();
  const { text, title, attachmentId, favorite, createdAt, authorDeviceLabel } = item.data;
  const attachment = attachmentId && sync.entities.get(entityKey({ type: "attachment", id: attachmentId }));
  const fileName = attachment && attachment.type === "attachment" && !attachment.deleted ? attachment.data.name : undefined;
  const sources = sync.sources.get(entityKey(item));
  const expectedBase = editBase(item, sources);
  const stale = editing !== undefined && editing.expectedBase !== expectedBase;
  const delivery = failed ? "Needs attention" : sources?.length ?
    (sync.sending && sources.includes(sync.sending) ? "Syncing" : "Pending sync") : "Sent";
  const canChange = Boolean(sync.store) && !busy;

  async function download(id: string, name: string) {
    setStatus("Opening attachment…");
    setStatus(await downloadAttachment(sync.openAttachment, id, name) || "Download requested.");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setManualCopy(undefined);
      setStatus("Message copied.");
    } catch {
      setManualCopy(text);
      setStatus("Automatic copy is unavailable. Copy the selected message manually.");
    }
  }

  async function change(action: "favorite" | "delete") {
    if (!canChange || (action === "delete" && !confirm("Delete this Drop from all your devices?"))) return;
    setBusy(true);
    setStatus("");
    try {
      if (action === "delete") {
        await sync.queue({ type: "item", id: item.id, baseRev: item.rev, op: "delete", data: null }, undefined, { expectedBase });
      } else {
        await sync.queue(putDrop(item, favorite ? { favorite: false, title: null } : { favorite: true }), undefined, { expectedBase });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="glass drop-message">
      <header className="drop-meta">
        <span>{authorDeviceLabel ?? "Unnamed device"}</span>
        {createdAt ? <time dateTime={createdAt}>{sentTime.format(new Date(createdAt))}</time> :
          <span>{local ? "Not yet sent" : "Sent time unavailable"}</span>}
        <span className="drop-delivery">{delivery}</span>
      </header>
      {title && <h2>{title}</h2>}
      {editing ? (
        <DropComposer ready={Boolean(sync.store) && !stale} initialText={editing.item.data.text}
          existingFile={editing.fileName} requiresText={editing.item.data.favorite} onCancel={() => setEditing(undefined)}
          onSave={async ({ text, attachment, keepAttachment }) => {
            const base = editing.item;
            const saved = await sync.queue(putDrop(base, {
              text,
              attachmentId: attachment?.id ?? (keepAttachment ? base.data.attachmentId : null)
            }), attachment, { expectedBase: editing.expectedBase });
            if (saved) setEditing(undefined);
            return Boolean(saved);
          }} />
      ) : <>
        {text && <DropMarkdown text={text} />}
        {attachmentId && <div>
          <button className="settings-button" type="button" disabled={!fileName}
            onClick={() => fileName && void download(attachmentId, fileName)}>
            {fileName ? `Download ${fileName}` : "Attachment unavailable"}
          </button>
        </div>}
        <div className="drop-actions">
          {text && <button className="settings-button" type="button" onClick={() => void copy()}>Copy message</button>}
          <button className="settings-button" type="button" disabled={!canChange}
            onClick={() => {
              setStatus("");
              setManualCopy(undefined);
              setEditing({ item, expectedBase, fileName: attachmentId ? fileName ?? "Original attachment" : undefined });
            }}>Edit</button>
          {Boolean(text.trim()) && <button className="settings-button" type="button" disabled={!canChange}
            aria-pressed={favorite} onClick={() => void change("favorite")}>
            {favorite ? "Remove from Favorites" : "Add to Favorites"}
          </button>}
          <button className="settings-button" type="button" disabled={!canChange}
            onClick={() => void change("delete")}>Delete</button>
        </div>
        {manualCopy !== undefined && <div className="settings-field">
          <textarea aria-label="Message to copy" readOnly value={manualCopy} ref={selectCopyField} />
          <button type="button" onClick={() => setManualCopy(undefined)}>Close copy field</button>
        </div>}
      </>}
      <div role="status">{stale ?
        "This Drop changed while you were editing. Copy your draft, then cancel and reopen the latest version." : status}</div>
    </article>
  );
}
