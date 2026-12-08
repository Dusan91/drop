import { z } from "zod";

export const MAX_ATTACHMENT_BYTES = 20_000_000;

export const idSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const cursorSchema = z.int().nonnegative();
export const revisionSchema = z.int().nonnegative();

const nonblankLabel = z.string()
  .regex(/^.{1,255}$/su, "Expected 1–255 Unicode code points")
  .refine((value) => value.trim().length > 0, "Expected a nonblank label");

export const deviceNameSchema = nonblankLabel.nullable();

export const folderDataSchema = z.strictObject({
  name: nonblankLabel,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional()
});

const itemFields = {
  text: z.string().regex(/^.{0,100000}$/su, "Expected at most 100,000 Unicode code points"),
  folderId: idSchema.nullable(),
  favorite: z.boolean(),
  attachmentId: idSchema.nullable(),
  title: nonblankLabel.nullable().optional()
};
const hasContent = ({ text, attachmentId }: { text: string; attachmentId: string | null }) =>
  attachmentId !== null || text.trim().length > 0;
const contentIssue = { path: ["text"], message: "A Drop needs text or an attachment" };
export const itemDataSchema = z.strictObject(itemFields).refine(hasContent, contentIssue)
  .refine(({ favorite, text }) => !favorite || text.trim().length > 0,
    { path: ["text"], message: "A Favorite needs text" });
const storedItemDataSchema = z.strictObject({
  ...itemFields,
  authorDeviceLabel: deviceNameSchema.optional(),
  createdAt: z.iso.datetime().optional(),
  updatedAt: z.iso.datetime().optional()
}).refine(hasContent, contentIssue);

export const favoritesQuerySchema = z.strictObject({
  folderId: z.union([idSchema, z.enum(["all", "uncategorized"])]).optional(),
  title: z.string().regex(/^.{0,255}$/su).optional(),
  content: z.string().regex(/^.{0,100000}$/su).optional()
});

export const changesQuerySchema = z.strictObject({
  storeId: idSchema,
  after: z.string().regex(/^(0|[1-9][0-9]*)$/),
  limit: z.string().regex(/^[1-9][0-9]*$/).optional()
});

export const fileMetaSchema = z.strictObject({
  name: nonblankLabel.refine((value) => !/[\p{Cc}\p{Cs}/\\]/u.test(value), "Invalid filename character"),
  mediaType: z.string().regex(/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/),
  size: z.int().min(0).max(MAX_ATTACHMENT_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/)
});

const entityFields = {
  id: idSchema,
  rev: revisionSchema.min(1)
};

const liveEntitySchema = z.union([
  z.strictObject({ ...entityFields, type: z.literal("folder"), deleted: z.literal(false), data: folderDataSchema }),
  z.strictObject({ ...entityFields, type: z.literal("item"), deleted: z.literal(false), data: storedItemDataSchema }),
  z.strictObject({ ...entityFields, type: z.literal("attachment"), deleted: z.literal(false), data: fileMetaSchema })
]);

export const entitySchema = z.union([
  liveEntitySchema,
  z.strictObject({
    ...entityFields,
    type: z.enum(["folder", "item", "attachment"]),
    deleted: z.literal(true),
    data: z.null()
  })
]);

const mutationFields = {
  storeId: idSchema,
  mutationId: idSchema,
  id: idSchema,
  baseRev: revisionSchema
};

export const mutationSchema = z.union([
  z.strictObject({ ...mutationFields, type: z.literal("folder"), op: z.literal("put"), data: folderDataSchema }),
  z.strictObject({
    ...mutationFields, type: z.literal("item"), op: z.literal("put"), data: itemDataSchema,
    authorDeviceLabel: deviceNameSchema.optional()
  }),
  z.strictObject({
    ...mutationFields,
    type: z.enum(["folder", "item"]),
    op: z.literal("delete"),
    data: z.null()
  })
]);

export const changeSchema = z.strictObject({
  cursor: cursorSchema,
  mutationId: idSchema,
  entities: z.array(entitySchema).min(1)
});

export const apiErrorSchema = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    details: z.record(z.string(), z.json())
  })
});

export const snapshotSchema = z.strictObject({
  storeId: idSchema,
  cursor: cursorSchema,
  entities: z.array(liveEntitySchema)
});

export const changesResponseSchema = z.strictObject({
  storeId: idSchema,
  changes: z.array(changeSchema),
  nextCursor: cursorSchema,
  hasMore: z.boolean()
});

export const mutationResponseSchema = z.strictObject({
  storeId: idSchema,
  change: changeSchema
});

export const uploadResponseSchema = z.strictObject({
  attachmentId: idSchema,
  meta: fileMetaSchema
});

export const socketEventSchema = z.strictObject({
  event: z.enum(["ready", "changed"]),
  storeId: idSchema,
  cursor: cursorSchema
});

export const deviceSettingsSchema = z.strictObject({
  deviceId: idSchema,
  deviceName: deviceNameSchema,
  theme: z.enum(["system", "light", "dark"])
});

export const storageStatsSchema = z.strictObject({
  liveDrops: z.int().nonnegative(),
  folders: z.int().nonnegative(),
  favorites: z.int().nonnegative(),
  liveAttachments: z.int().nonnegative(),
  liveAttachmentBytes: z.int().nonnegative(),
  stagedUploads: z.int().nonnegative(),
  stagedUploadBytes: z.int().nonnegative()
});

export type Id = z.infer<typeof idSchema>;
export type Cursor = z.infer<typeof cursorSchema>;
export type Revision = z.infer<typeof revisionSchema>;
export type FolderData = z.infer<typeof folderDataSchema>;
export type FavoritesQuery = z.infer<typeof favoritesQuerySchema>;
export type ItemData = z.infer<typeof itemDataSchema>;
export type FileMeta = z.infer<typeof fileMetaSchema>;
export type Entity = z.infer<typeof entitySchema>;
export type Mutation = z.infer<typeof mutationSchema>;
export type Change = z.infer<typeof changeSchema>;
export type ApiError = z.infer<typeof apiErrorSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type ChangesResponse = z.infer<typeof changesResponseSchema>;
export type MutationResponse = z.infer<typeof mutationResponseSchema>;
export type UploadResponse = z.infer<typeof uploadResponseSchema>;
export type SocketEvent = z.infer<typeof socketEventSchema>;
export type DeviceSettings = z.infer<typeof deviceSettingsSchema>;
export type StorageStats = z.infer<typeof storageStatsSchema>;
