import {
  apiErrorSchema, changesResponseSchema, fileMetaSchema, MAX_ATTACHMENT_BYTES,
  mutationResponseSchema, snapshotSchema, uploadResponseSchema
} from "@drop/contracts";
import type { ApiError, Mutation } from "@drop/contracts";
import type { Attachment } from "./sync-model";

export class SyncApiError extends Error {
  constructor(readonly status: number, readonly info: ApiError["error"]) {
    super(info.message);
  }
}

async function request(path: string, signal: AbortSignal, init?: RequestInit) {
  const response = await fetch(`/api/v1${path}`, {
    ...init, cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)])
  });
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(await response.json().catch(() => null));
    throw new SyncApiError(response.status, parsed.success ? parsed.data.error : {
      code: "request_failed", message: "DROP couldn’t complete the request.", retryable: response.status >= 500, details: {}
    });
  }
  return response;
}

export async function fetchSnapshot(signal: AbortSignal) {
  return snapshotSchema.parse(await (await request("/snapshot", signal)).json());
}

export async function fetchChanges(storeId: string, cursor: number, signal: AbortSignal) {
  return changesResponseSchema.parse(await (await request(`/changes?storeId=${storeId}&after=${cursor}`, signal)).json());
}

export async function submitMutation(mutation: Mutation, signal: AbortSignal) {
  const response = await request("/mutations", signal, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(mutation)
  });
  const result = mutationResponseSchema.parse(await response.json());
  if (result.storeId !== mutation.storeId || result.change.mutationId !== mutation.mutationId) {
    throw new Error("The server returned a receipt for a different edit.");
  }
  return result.change.cursor;
}

export async function uploadAttachment(storeId: string, { id, meta, blob }: Attachment, signal: AbortSignal) {
  const body = new FormData();
  body.append("meta", JSON.stringify(meta));
  body.append("file", blob, meta.name);
  const response = await request(`/uploads/${id}?storeId=${storeId}`, signal, { method: "PUT", body });
  const result = uploadResponseSchema.parse(await response.json());
  if (result.attachmentId !== id) throw new Error("The server returned a receipt for a different file.");
}

export async function fetchAttachment(storeId: string, id: string, signal = new AbortController().signal) {
  return (await request(`/attachments/${id}/content?storeId=${storeId}`, signal)).blob();
}

export async function prepareAttachment(file: File): Promise<Attachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) throw new Error("Choose a file no larger than 20 MB.");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const candidate = { name: file.name, mediaType: file.type.toLowerCase(), size: file.size, sha256 };
  const meta = fileMetaSchema.safeParse(candidate);
  return {
    id: crypto.randomUUID(),
    meta: meta.success ? meta.data : fileMetaSchema.parse({ ...candidate, mediaType: "application/octet-stream" }),
    blob: file
  };
}
