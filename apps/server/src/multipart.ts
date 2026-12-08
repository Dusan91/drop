import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { Transform, type Readable, type Writable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
import busboy from "busboy";
import { fileMetaSchema, MAX_ATTACHMENT_BYTES } from "@drop/contracts";
import { PersistenceError } from "./persistence.ts";
import { parseStrictJson } from "./strict-json.ts";

const metadataLimit = 8_192;
const framingLimit = 48_000;
const uploadTimeout = 120_000;

const invalidMultipart = () => new PersistenceError(400, "invalid_request", "Expected one meta field and one file.");
const tooLarge = () => new PersistenceError(413, "file_too_large", "Attachments may contain at most 20,000,000 bytes.");
const rawEncodings = new Set(["7bit", "8bit", "binary"]);

function requireRawPart(encoding: string, mimeType: string) {
  if (!rawEncodings.has(encoding) || mimeType.startsWith("multipart/")) {
    throw new PersistenceError(415, "unsupported_format", "Encoded or nested multipart parts are unsupported.");
  }
}

export async function receiveMultipart(
  payload: Readable, headers: IncomingHttpHeaders, createDestination: () => Writable
) {
  let parser: ReturnType<typeof busboy>;
  try {
    // The pinned Busboy patch exposes raw field bytes and a framing budget.
    const options = {
      headers,
      rawFields: true,
      limits: { fields: 1, files: 1, parts: 3, fieldSize: metadataLimit, fileSize: MAX_ATTACHMENT_BYTES + 1, framingSize: framingLimit }
    };
    parser = busboy(options);
  } catch {
    throw invalidMultipart();
  }

  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(uploadTimeout)]);
  // Multipart callbacks run inside parser writes. Let that write unwind before destroying its streams.
  const rejectPart = (error: unknown) => queueMicrotask(() => controller.abort(error));
  let metadata: Buffer | undefined;
  let fileWritten: Promise<void> | undefined;
  let size = 0;
  let total = 0;
  const hash = createHash("sha256");
  const countBody = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > MAX_ATTACHMENT_BYTES + framingLimit) {
        return done(new PersistenceError(413, "file_too_large", "Multipart body is too large."));
      }
      done(null, chunk);
    }
  });
  const countFile = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > MAX_ATTACHMENT_BYTES) return done(tooLarge());
      hash.update(chunk);
      done(null, chunk);
    }
  });

  for (const event of ["fieldsLimit", "filesLimit", "partsLimit"]) {
    parser.on(event, () => rejectPart(invalidMultipart()));
  }
  parser.on("framingLimit", () => rejectPart(new PersistenceError(413, "file_too_large", "Multipart framing is too large.")));
  parser.on("field", (name, value: unknown, info) => {
    try {
      if (name !== "meta" || info.nameTruncated || info.valueTruncated || !Buffer.isBuffer(value)) throw invalidMultipart();
      requireRawPart(info.encoding, info.mimeType);
      metadata = value;
    } catch (error) {
      rejectPart(error);
    }
  });
  parser.on("file", (name, file, info) => {
    file.on("error", () => rejectPart(invalidMultipart()));
    try {
      if (name !== "file") throw invalidMultipart();
      requireRawPart(info.encoding, info.mimeType);
      const destination = createDestination();
      destination.on("error", rejectPart);
      file.once("limit", () => rejectPart(tooLarge()));
      fileWritten = pipeline(file, countFile, destination, { signal }).catch((error: Error) => {
        controller.abort(error);
      });
    } catch (error) {
      rejectPart(error);
    }
  });

  const sourceDone = finished(payload, { signal, cleanup: true }).catch(() => controller.abort(invalidMultipart()));
  const parsed = pipeline(countBody, parser, { signal });
  payload.pipe(countBody);
  try {
    try {
      await parsed;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof PersistenceError) throw error;
      throw invalidMultipart();
    }
    await fileWritten;
    await sourceDone;
    signal.throwIfAborted();
    if (!fileWritten || metadata === undefined || total - size > framingLimit) throw invalidMultipart();

    let data: unknown;
    try {
      data = parseStrictJson(metadata);
    } catch {
      throw new PersistenceError(422, "invalid_data", "Metadata must be valid JSON.", { field: "meta" });
    }
    const result = fileMetaSchema.safeParse(data);
    if (!result.success) {
      const field = ["meta", ...result.error.issues[0].path].join(".");
      throw new PersistenceError(422, "invalid_data", "Invalid attachment metadata.", { field });
    }
    if (result.data.mediaType.startsWith("multipart/")) {
      throw new PersistenceError(415, "unsupported_format", "Multipart attachments are unsupported.");
    }
    for (const [field, actual] of [["size", size], ["sha256", hash.digest("hex")]] as const) {
      if (result.data[field] !== actual) {
        throw new PersistenceError(422, "invalid_data", "The file does not match its metadata.", { field: `meta.${field}` });
      }
    }
    return result.data;
  } finally {
    controller.abort();
    payload.unpipe(countBody);
    await fileWritten;
    await sourceDone;
  }
}
