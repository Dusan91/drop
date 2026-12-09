import { useEffect, useRef, useState } from "react";
import type { FileMeta } from "@drop/contracts";
import type { useSync } from "./use-sync";

type Sync = ReturnType<typeof useSync>;

async function rasterType(blob: Blob) {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a")) return "image/gif";
  if (header.startsWith("RIFF") && header.endsWith("WEBP")) return "image/webp";
  if (header.startsWith("ftypavif", 4) || header.startsWith("ftypavis", 4)) return "image/avif";
}

export function AttachmentPreview({ id, file, storeId, connection, openAttachment }: {
  id: string;
  file: FileMeta;
  storeId: string;
  connection: Sync["connection"];
  openAttachment: Sync["openAttachment"];
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  // Metadata is only a hint to avoid downloading unrelated attachments.
  const candidate = /^image\/(?:avif|gif|jpeg|png|webp)$/.test(file.mediaType) ||
    /\.(?:avif|gif|jpe?g|png|webp)$/i.test(file.name);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = canvas?.parentElement;
    if (!candidate || ready || !canvas || !container ||
      typeof createImageBitmap !== "function" || typeof IntersectionObserver !== "function") return;

    const controller = new AbortController();
    const { signal } = controller;
    async function draw() {
      try {
        const blob = await openAttachment(id, storeId, { signal, cache: false });
        if (signal.aborted || !blob) return;
        const type = await rasterType(blob);
        if (signal.aborted || !type) return;

        const image = await createImageBitmap(blob.slice(0, blob.size, type));
        try {
          if (signal.aborted || !canvas) return;
          const context = canvas.getContext("2d");
          if (!context) return;
          const scale = Math.min(1, 384 / image.width, 288 / image.height);
          canvas.width = Math.max(1, Math.round(image.width * scale));
          canvas.height = Math.max(1, Math.round(image.height * scale));
          context.drawImage(image, 0, 0, canvas.width, canvas.height);
          setReady(true);
        } finally {
          image.close();
        }
      } catch {
        // A missing or unreadable image still has the normal attachment controls.
      }
    }

    const observer = new IntersectionObserver((entries) => {
      if (signal.aborted || !entries.some(({ isIntersecting }) => isIntersecting)) return;
      observer.disconnect();
      void draw();
    }, { rootMargin: "120px 0px" });
    // The canvas is hidden until it has pixels; observe its container instead.
    observer.observe(container);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [candidate, connection, id, openAttachment, ready, storeId]);

  if (!candidate) return null;
  return <canvas ref={canvasRef} className="attachment-preview" role="img"
    aria-label={`Preview of ${file.name}`} hidden={!ready} />;
}
