import { useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { MAX_ATTACHMENT_BYTES } from "@drop/contracts";
import { prepareAttachment } from "./sync-api";
import type { Attachment } from "./sync-model";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;
type Draft = { text: string; attachment?: Attachment; keepAttachment: boolean };

export function NewDropComposer({ sync, deviceName }: { sync: Sync; deviceName: string | null }) {
  async function submit({ text, attachment }: Draft) {
    return Boolean(await sync.queue({
      type: "item", op: "put", id: crypto.randomUUID(), baseRev: 0,
      data: { text, attachmentId: attachment?.id ?? null, folderId: null, favorite: false },
      authorDeviceLabel: deviceName
    }, attachment));
  }

  return <DropComposer ready={Boolean(sync.store)} onSave={submit} />;
}

export function DropComposer({ ready, initialText = "", existingFile, requiresText = false, onSave, onCancel }: {
  ready: boolean;
  initialText?: string;
  existingFile?: string;
  requiresText?: boolean;
  onSave: (draft: Draft) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const [text, setText] = useState(initialText);
  const [file, setFile] = useState<File>();
  const [keepAttachment, setKeepAttachment] = useState(Boolean(existingFile));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");

  function selectFile(files: FileList | null) {
    if (submitting.current || !files?.length) return;
    if (files.length > 1) {
      setStatus("Choose one attachment per Drop.");
      return;
    }
    const selected = files[0];
    if (selected.size > MAX_ATTACHMENT_BYTES) {
      setStatus("Choose a file no larger than 20 MB.");
      return;
    }
    setFile(selected);
    setStatus("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting.current) return;
    if ((!text.trim() && !file && !keepAttachment) ||
      (text.length > 100_000 && Array.from(text).length > 100_000)) {
      setStatus("Enter up to 100,000 characters and include text or an attachment.");
      return;
    }
    if (requiresText && !text.trim()) {
      setStatus("Favorites need text. Remove this Drop from Favorites before saving it with only an attachment.");
      return;
    }
    submitting.current = true;
    setSaving(true);
    setStatus("");
    try {
      let attachment: Attachment | undefined;
      if (file) {
        try {
          attachment = await prepareAttachment(file);
        } catch {
          setStatus("Couldn’t prepare this file. Choose a readable file with a valid filename and try again.");
          return;
        }
      }
      if (!await onSave({ text, attachment, keepAttachment })) {
        setStatus("This draft wasn’t saved. Review the sync status and try again.");
        return;
      }
      setText("");
      setFile(undefined);
      setKeepAttachment(false);
      setStatus("Drop saved on this browser.");
    } catch {
      setStatus("This draft wasn’t saved. Try again.");
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return (
    <form className="glass settings-panel drop-composer" aria-label={onCancel ? "Edit Drop" : "New Drop"}
      onSubmit={(event) => void submit(event)}
      onDragOver={(event) => {
        const types = event.dataTransfer.types;
        if (types.includes("Files") || types.includes("text/plain") || types.includes("text/uri-list")) {
          event.preventDefault();
          event.dataTransfer.dropEffect = saving ? "none" : "copy";
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        if (submitting.current) return;
        const { dataTransfer } = event;
        if (dataTransfer.files.length) {
          selectFile(dataTransfer.files);
          return;
        }
        const droppedText = dataTransfer.getData("text/plain") ||
          dataTransfer.getData("text/uri-list").split(/\r?\n/).filter((line) => !line.startsWith("#")).join("\n");
        if (droppedText) {
          setText((current) => current ? `${current}\n${droppedText}` : droppedText);
          setStatus("");
        }
      }}
      onPaste={(event) => {
        if (event.clipboardData.files.length) {
          event.preventDefault();
          selectFile(event.clipboardData.files);
        }
      }}>
      <div className="settings-field">
        <label htmlFor={`${id}-text`}>{onCancel ? "Edit message" : "Message"}</label>
        <textarea id={`${id}-text`} ref={editor} rows={3} value={text} readOnly={saving}
          aria-describedby={`${id}-help`} placeholder="Write a note, paste a link, or add code…"
          onChange={(event) => {
            setText(event.currentTarget.value);
            setStatus("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />
        <small id={`${id}-help`}>Markdown supported. Use triple backticks for code. Drop or paste a file here, or choose one below (up to 20 MB).</small>
        <label htmlFor={`${id}-file`}>{existingFile ? "Choose replacement attachment" : "Choose attachment"}</label>
        <input id={`${id}-file`} type="file" disabled={saving} onChange={(event) => {
          selectFile(event.currentTarget.files);
          event.currentTarget.value = "";
        }} />
      </div>
      {(file || keepAttachment) && <div className="drop-actions">
        <span>{file?.name ?? existingFile}</span>
        <button className="settings-button" type="button" disabled={saving} onClick={() => {
          if (file) setFile(undefined);
          else setKeepAttachment(false);
          setStatus("");
          editor.current?.focus();
        }}>Remove attachment</button>
      </div>}
      {existingFile && !keepAttachment && !file && <button className="settings-button" type="button" disabled={saving}
        onClick={() => setKeepAttachment(true)}>Keep original attachment</button>}
      <div className="drop-actions drop-actions-end">
        <button className="settings-button drop-send" type="submit"
          disabled={!ready || saving || (!text.trim() && !file && !keepAttachment)}>
          {saving ? "Saving…" : onCancel ? "Save changes" : "Send Drop"}
        </button>
        {onCancel && <button className="settings-button" type="button" disabled={saving} onClick={onCancel}>Cancel</button>}
      </div>
      <div role="status">{status}</div>
    </form>
  );
}
