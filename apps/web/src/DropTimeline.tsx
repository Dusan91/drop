import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AttachmentPreview } from "./AttachmentPreview";
import { downloadAttachment } from "./download-attachment";
import { DropActionButton } from "./DropActionIcon";
import { DropComposer } from "./DropComposer";
import { DropMarkdown } from "./DropMarkdown";
import { putDrop } from "./favorites-model";
import type { LiveDrop } from "./favorites-model";
import { editBase, entityKey } from "./sync-model";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;

const sentTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function DropTimeline({ path, sync, query, children }: {
  path: string; sync: Sync; query: string; children: ReactNode
}) {
  const [section, id] = path.slice(1).split("/");
  const search = query.trim().toLowerCase();
  const storeId = sync.store?.storeId;
  const scrollable = section !== "drops";
  const viewportRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followLatest = useRef(true);

  const localCreates = new Map<string, number>();
  const failed = new Set<string>();
  for (const entry of sync.outbox) {
    const { mutation, sequence } = entry;
    if (mutation.type !== "item" || mutation.storeId !== storeId) continue;
    if (sync.failures.has(mutation.mutationId)) failed.add(mutation.id);
    else if (mutation.baseRev === 0) localCreates.set(mutation.id, sequence);
  }
  const drops = [...sync.entities.values()].filter((entity) => entity.type === "item" && !entity.deleted)
    .filter((item) => section === "" || (section === "folders" && item.data.folderId === id) ||
      (section === "drops" && item.id === id))
    .filter(({ data: { text, title, attachmentId } }) => {
      if (!search || text.toLowerCase().includes(search) || title?.toLowerCase().includes(search)) return true;
      const attachment = attachmentId && sync.entities.get(entityKey({ type: "attachment", id: attachmentId }));
      return attachment && attachment.type === "attachment" && !attachment.deleted &&
        attachment.data.name.toLowerCase().includes(search);
    })
    .sort((a, b) => (localCreates.get(a.id) ?? -1) - (localCreates.get(b.id) ?? -1) ||
      (a.data.createdAt ?? "").localeCompare(b.data.createdAt ?? "") || b.id.localeCompare(a.id));
  const folderExists = section !== "folders" || sync.entities.get(entityKey({ type: "folder", id }))?.deleted === false;
  const hasDrops = folderExists && drops.length > 0;

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!scrollable || !hasDrops || !viewport || !content) return;

    followLatest.current = true;
    const scrollToLatest = () => {
      if (followLatest.current) viewport.scrollTop = viewport.scrollHeight;
    };
    scrollToLatest();
    const observer = new ResizeObserver(scrollToLatest);
    observer.observe(content);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [path, search, storeId, scrollable, hasDrops]);

  if (!hasDrops) return children;

  return (
    <section className={scrollable ? "drop-timeline-scroll" : undefined} aria-label="Drops timeline"
      ref={viewportRef} tabIndex={scrollable ? 0 : undefined} onScroll={scrollable ? ({ currentTarget }) => {
        const { scrollHeight, scrollTop, clientHeight } = currentTarget;
        followLatest.current = scrollHeight - scrollTop - clientHeight <= 24;
      } : undefined}>
      <div className="drop-timeline" ref={contentRef}>
        {drops.map((item) => <DropMessage key={`${storeId}:${item.id}`} item={item} sync={sync}
          failed={failed.has(item.id)} local={localCreates.has(item.id)} />)}
      </div>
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
  const file = attachment && attachment.type === "attachment" && !attachment.deleted ? attachment : undefined;
  const fileName = file?.data.name;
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
        const edit = putDrop(item, favorite ? { favorite: false, title: null } : { favorite: true });
        if (!await sync.queue(edit, undefined, { expectedBase })) {
          setStatus("Favorites couldn’t be updated. Review the sync status and try again.");
        }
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
        <span className="drop-delivery">{delivery === "Sent" ? (
          <svg role="img" aria-label="Sent" width="14" height="14" viewBox="0 0 16 16" fill="none"
            stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <title>Sent</title>
            <path d="m3.5 8 3 3 6-6" />
          </svg>
        ) : delivery}</span>
      </header>
      {title && <h2>{title}</h2>}
      {editing ? (
        <DropComposer ready={Boolean(sync.store) && !stale} initialText={editing.item.data.text}
          existingFile={editing.fileName} onCancel={() => setEditing(undefined)}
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
        {(text || attachmentId) && <div className="drop-content">
          {text && <DropMarkdown text={text} />}
          {file && sync.store && <AttachmentPreview key={`${sync.store.storeId}:${file.id}`}
            id={file.id} file={file.data} storeId={sync.store.storeId}
            connection={sync.connection} openAttachment={sync.openAttachment} />}
          {attachmentId && <p className="drop-attachment-name">{fileName ?? "Attachment unavailable"}</p>}
        </div>}
        <div className="drop-actions drop-actions-end">
          {attachmentId && <DropActionButton icon="download" label={fileName ? `Download ${fileName}` : "Attachment unavailable"}
            disabled={!fileName} onClick={() => fileName && void download(attachmentId, fileName)} />}
          {text && <DropActionButton icon="copy" label="Copy message" onClick={() => void copy()} />}
          <DropActionButton icon="edit" label="Edit" disabled={!canChange}
            onClick={() => {
              setStatus("");
              setManualCopy(undefined);
              setEditing({ item, expectedBase, fileName: attachmentId ? fileName ?? "Original attachment" : undefined });
            }} />
          <DropActionButton icon="favorite"
            label={favorite ? "Remove from Favorites" : "Add to Favorites"} disabled={!canChange}
            aria-pressed={favorite} onClick={() => void change("favorite")} />
          <DropActionButton icon="delete" label="Delete" disabled={!canChange}
            onClick={() => void change("delete")} />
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
