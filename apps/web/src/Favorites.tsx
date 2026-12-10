import { useEffect, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import { folderDataSchema, itemDataSchema } from "@drop/contracts";
import { AttachmentPreview } from "./AttachmentPreview";
import { downloadAttachment } from "./download-attachment";
import { DropActionButton, DropActionIcon } from "./DropActionIcon";
import { DropMarkdown } from "./DropMarkdown";
import { filterFavorites, putDrop } from "./favorites-model";
import type { FavoriteSort, LiveDrop, LiveFolder } from "./favorites-model";
import { editBase, entityKey } from "./sync-model";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;
type Editor = { storeId: string; expectedBase?: string } & (
  { kind: "folder"; folder?: LiveFolder } |
  { kind: "edit" | "move"; item: LiveDrop }
);

function FolderName({ folder }: { folder: LiveFolder }) {
  return <>{folder.data.color && <span className="folder-color" aria-hidden="true"
    style={{ backgroundColor: folder.data.color }} />}{folder.data.name}</>;
}

export function Favorites({ sync, navigate }: {
  sync: Sync;
  navigate: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const [view, setView] = useState("all");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [sort, setSort] = useState<FavoriteSort>("title-asc");
  const [editor, setEditor] = useState<Editor>();
  const [status, setStatus] = useState("");
  const [removing, setRemoving] = useState<string>();

  const folders = [...sync.entities.values()].filter((entity) => entity.type === "folder" && !entity.deleted)
    .sort((a, b) => a.data.name.localeCompare(b.data.name) || a.id.localeCompare(b.id));
  const selected = folders.find(({ id }) => id === view);
  const folder = selected?.id ?? (view === "uncategorized" ? view : "all");
  const items = filterFavorites(sync.entities.values(), { folder, title, content, sort });
  const storeId = sync.store?.storeId;

  if (!storeId) return <section className="glass empty-panel"><p>Connect to your Mac to load Favorites.</p></section>;

  async function copyText(text: string) {
    setStatus("");
    try {
      await navigator.clipboard.writeText(text);
      setStatus("Favorite text copied.");
    } catch {
      setStatus("Couldn’t copy the text. You can select and copy it manually.");
    }
  }

  async function removeFavorite(item: LiveDrop) {
    if (removing || !confirm("Remove this Favorite? The original Drop will stay in Drops.")) return;
    setRemoving(item.id);
    setStatus("");
    try {
      const expectedBase = editBase(item, sync.sources.get(entityKey(item)));
      if (await sync.queue(putDrop(item, { favorite: false, title: null }), undefined, { expectedBase })) {
        setStatus("Favorite removal queued. The original Drop is still in Drops.");
      } else {
        setStatus("Favorite couldn’t be removed. Review the sync status and try again.");
      }
    } finally {
      setRemoving(undefined);
    }
  }

  return (
    <div className="settings">
      <section className="glass settings-panel favorites-panel" aria-label="Favorite views and filters">
        <h2>Views</h2>
        <div className="favorites-actions" role="group" aria-label="Favorite views">
          <button className="settings-button" type="button" aria-pressed={folder === "all"}
            onClick={() => setView("all")}>All Favorites</button>
          <button className="settings-button" type="button" aria-pressed={folder === "uncategorized"}
            onClick={() => setView("uncategorized")}>Uncategorized</button>
          {folders.map((entry) => <button className="settings-button" key={entry.id} type="button"
            aria-pressed={folder === entry.id} onClick={() => setView(entry.id)}><FolderName folder={entry} /></button>)}
        </div>
        <div className="favorites-actions">
          <button className="settings-button" type="button" disabled={Boolean(editor)}
            onClick={() => setEditor({ kind: "folder", storeId })}>New folder</button>
          {selected && <button className="settings-button" type="button" disabled={Boolean(editor)}
            onClick={() => setEditor({
              kind: "folder", storeId, folder: selected, expectedBase: editBase(selected, sync.sources.get(entityKey(selected)))
            })}>Manage folder</button>}
        </div>
        <div className="favorites-filters">
          <label className="settings-field">Filter by title
            <input type="search" value={title} onChange={(event) => setTitle(event.currentTarget.value)} />
          </label>
          <label className="settings-field">Filter by content
            <input type="search" value={content} onChange={(event) => setContent(event.currentTarget.value)} />
          </label>
          <label className="settings-field">Sort by
            <select value={sort} onChange={(event) => setSort(event.currentTarget.value as FavoriteSort)}>
              <option value="title-asc">Title: A–Z</option>
              <option value="title-desc">Title: Z–A</option>
              <option value="newest">Newest Drops</option>
              <option value="oldest">Oldest Drops</option>
            </select>
          </label>
        </div>
      </section>
      {editor && <FavoriteEditor key={editor.kind === "folder" ? editor.folder?.id ?? "new" : `${editor.kind}:${editor.item.id}`}
        editor={editor} folders={folders} sync={sync} onClose={() => setEditor(undefined)}
        onSaved={(message) => {
          setEditor(undefined);
          setStatus(message);
        }} />}
      <div className="favorites-status" role="status">{status}</div>
      {items.length ? items.map((item) => {
        const placement = folders.find(({ id }) => id === item.data.folderId);
        const { title, text, attachmentId } = item.data;
        const hasText = Boolean(text.trim());
        const attachment = attachmentId && sync.entities.get(entityKey({ type: "attachment", id: attachmentId }));
        const file = attachment && attachment.type === "attachment" && !attachment.deleted ? attachment : undefined;
        const fileName = file?.data.name ?? "Attachment unavailable";
        const fileOnly = !hasText && Boolean(attachmentId);
        const sources = sync.sources.get(entityKey(item));
        const pending = sources?.at(-1);
        const expectedBase = editBase(item, sources);
        return (
          <article className="glass settings-panel favorites-panel" key={item.id}>
            <div>
              <h2>{title ?? (fileOnly ? fileName : "Favorite")}</h2>
              <p>{placement ? <FolderName folder={placement} /> : "Uncategorized"}
                {pending && (pending === sync.sending ? " · Syncing" : " · Pending sync")}</p>
            </div>
            <div className="drop-content">
              {hasText && <DropMarkdown text={text} />}
              {file && <AttachmentPreview key={`${storeId}:${file.id}`} id={file.id} file={file.data}
                storeId={storeId} connection={sync.connection} openAttachment={sync.openAttachment} />}
              {attachmentId && (!fileOnly || title) && <p className="drop-attachment-name">{fileName}</p>}
            </div>
            <div className="favorites-actions drop-actions-end">
              <a className="settings-button drop-icon-button" href={`/drops/${item.id}`}
                aria-label="Open original Drop" title="Open original Drop" onClick={navigate}>
                <DropActionIcon name="link" />
              </a>
              {file && <DropActionButton icon="download" label={`Download ${file.data.name}`} onClick={async () => {
                setStatus("");
                setStatus(await downloadAttachment(sync.openAttachment, file.id, file.data.name) || "Download requested.");
              }} />}
              {hasText && <DropActionButton icon="copy" label="Copy text" onClick={() => void copyText(text)} />}
              <DropActionButton icon="edit" label="Edit" disabled={Boolean(editor)}
                onClick={() => setEditor({ kind: "edit", storeId, item, expectedBase })} />
              <DropActionButton icon="move" label="Move" disabled={Boolean(editor)}
                onClick={() => setEditor({ kind: "move", storeId, item, expectedBase })} />
              <DropActionButton icon="unfavorite" label="Remove Favorite" disabled={Boolean(removing) || Boolean(editor)}
                onClick={() => void removeFavorite(item)} />
            </div>
          </article>
        );
      }) : <section className="glass empty-panel">
        <h2>{folder !== "all" || title || content ? "No matching Favorites" : "No Favorites yet"}</h2>
        <p>{title || content ? "Try changing your title or content filters." :
          folder === "all" ? "Use the star on any Drop to add it to Favorites." : "There are no Favorites in this view."}</p>
      </section>}
    </div>
  );
}

function FavoriteEditor({ editor, folders, sync, onClose, onSaved }: {
  editor: Editor;
  folders: LiveFolder[];
  sync: Sync;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const original = editor.kind === "folder" ? editor.folder : editor.item;
  const [useColor, setUseColor] = useState(editor.kind === "folder" && Boolean(editor.folder?.data.color));
  const [destination, setDestination] = useState(editor.kind === "move" ? editor.item.data.folderId ?? "" : "");
  const formRef = useRef<HTMLFormElement>(null);
  const current = original && sync.entities.get(entityKey(original));
  const { expectedBase } = editor;
  const stale = editor.storeId !== sync.store?.storeId || Boolean(original &&
    editBase(current, sync.sources.get(entityKey(original))) !== expectedBase);
  const missingDestination = destination !== "" && !folders.some(({ id }) => id === destination);

  useEffect(() => {
    formRef.current?.querySelector<HTMLElement>("input, select, button")?.focus();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || stale || missingDestination) return;
    const fields = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      if (editor.kind === "folder") {
        const data = folderDataSchema.safeParse({
          name: String(fields.get("name")).trim(), color: useColor ? fields.get("color") : null
        });
        if (!data.success) return setError("Enter a folder name of 1–255 characters and choose a valid color.");
        if (await sync.queue({
          type: "folder", op: "put", id: editor.folder?.id ?? crypto.randomUUID(),
          baseRev: editor.folder?.rev ?? 0, data: data.data
        }, undefined, { expectedBase })) onSaved(editor.folder ? "Folder updated." : "Folder created.");
      } else {
        const changes = editor.kind === "move" ? { folderId: destination || null } : {
          title: String(fields.get("title")).trim() || null, text: String(fields.get("text"))
        };
        const edit = putDrop(editor.item, changes);
        if (!itemDataSchema.safeParse(edit.data).success) {
          return setError("Include text or an attachment. Text can be up to 100,000 characters and the optional title up to 255.");
        }
        if (await sync.queue(edit, undefined, { expectedBase })) onSaved(editor.kind === "move" ? "Favorite moved." : "Favorite updated.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function deleteFolder(folder: LiveFolder) {
    if (busy || stale || !confirm(`Delete “${folder.data.name}”? Its Drops will be unfiled and any Favorites will appear in Uncategorized.`)) return;
    setBusy(true);
    try {
      if (await sync.queue({ type: "folder", op: "delete", id: folder.id, baseRev: folder.rev, data: null }, undefined, { expectedBase })) {
        onSaved("Folder deleted. Its Drops were kept and unfiled.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <form ref={formRef} className="glass settings-panel favorites-panel" onSubmit={(event) => void save(event)}>
      <h2>{editor.kind === "folder" ? editor.folder ? "Manage folder" : "New folder" :
        editor.kind === "move" ? "Move Favorite" : "Edit Favorite"}</h2>
      {stale && <p role="status">This entry changed while you were editing. Review the latest version before saving.</p>}
      {error && <p role="alert">{error}</p>}
      <fieldset className="favorites-fields" disabled={busy || stale}>
        {editor.kind === "folder" ? <>
          <label className="settings-field">Folder name
            <input name="name" required defaultValue={editor.folder?.data.name} />
          </label>
          <div className="favorites-actions">
            <label><input type="checkbox" checked={useColor}
              onChange={(event) => setUseColor(event.currentTarget.checked)} /> Use a folder color</label>
            <label className="settings-field">Folder color
              <input type="color" name="color" disabled={!useColor} defaultValue={editor.folder?.data.color ?? "#476bd0"} />
            </label>
          </div>
          {editor.folder && <p>Deleting this folder unfiles its Drops. Any Favorites will appear in Uncategorized.</p>}
        </> : editor.kind === "move" ? (
          <label className="settings-field">Destination folder
            <select value={destination} onChange={(event) => setDestination(event.currentTarget.value)}>
              <option value="">Uncategorized</option>
              {missingDestination && <option value={destination} disabled>Folder no longer available</option>}
              {folders.map(({ id, data }) => <option key={id} value={id}>{data.name}</option>)}
            </select>
          </label>
        ) : <>
          <label className="settings-field">Title (optional)<input name="title" defaultValue={editor.item.data.title ?? ""} /></label>
          <label className="settings-field">Content
            <textarea name="text" rows={5} required={!editor.item.data.attachmentId} defaultValue={editor.item.data.text} />
          </label>
          <p>Changes to the content also update the original Drop.</p>
        </>}
      </fieldset>
      <div className="favorites-actions">
        <button className="settings-button" type="submit" disabled={busy || stale || missingDestination}>
          {editor.kind === "move" ? "Move Favorite" : "Save"}
        </button>
        {editor.kind === "folder" && editor.folder && (
          <button className="settings-button" type="button" disabled={busy || stale}
            onClick={() => { if (editor.folder) void deleteFolder(editor.folder); }}>Delete folder</button>
        )}
        <button className="settings-button" type="button" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}
