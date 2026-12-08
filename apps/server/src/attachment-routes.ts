import { idSchema } from "@drop/contracts";
import type { FastifyInstance } from "fastify";
import type { Readable } from "node:stream";
import type { AttachmentStorage } from "./attachments.ts";
import { PersistenceError } from "./persistence.ts";

function getIds(params: unknown, query: unknown) {
  const attachmentId = idSchema.safeParse((params as { id?: unknown }).id);
  const storeId = idSchema.safeParse((query as { storeId?: unknown }).storeId);
  if (!attachmentId.success || !storeId.success || Object.keys(query as object).length !== 1) {
    throw new PersistenceError(400, "invalid_request", "Expected an attachment ID and a storeId query parameter.");
  }
  return { attachmentId: attachmentId.data, storeId: storeId.data };
}

function contentDisposition(name: string): string {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="attachment"; filename*=UTF-8''${encoded}`;
}

export function registerAttachmentRoutes(api: FastifyInstance, storage: () => AttachmentStorage): void {
  api.addContentTypeParser("multipart/form-data", (_request, payload, done) => done(null, payload));

  api.put("/uploads/:id", {
    async onRequest(request, reply) {
      const contentType = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "multipart/form-data") {
        reply.header("Connection", "close");
        throw new PersistenceError(415, "unsupported_format", "Expected a multipart attachment upload.");
      }
    }
  }, async (request, reply) => {
    try {
      const { storeId, attachmentId } = getIds(request.params, request.query);
      return await storage().upload(storeId, attachmentId, request.headers, request.body as Readable);
    } catch (error) {
      if (!request.raw.readableEnded) reply.header("Connection", "close");
      throw error;
    }
  });

  api.get("/attachments/:id/content", async (request, reply) => {
    const { storeId, attachmentId } = getIds(request.params, request.query);
    const { meta, stream } = storage().download(storeId, attachmentId);
    return reply
      .type("application/octet-stream")
      .header("Content-Disposition", contentDisposition(meta.name))
      .header("Content-Length", meta.size)
      .header("X-Content-Type-Options", "nosniff")
      .header("Cross-Origin-Resource-Policy", "same-origin")
      .header("Cache-Control", "no-store")
      .send(stream);
  });
}
