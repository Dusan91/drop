import type { Entity, FileMeta, Mutation } from "@drop/contracts";

type WithoutEnvelope<T> = T extends Mutation ? Omit<T, "storeId" | "mutationId"> : never;
export type Edit = WithoutEnvelope<Mutation>;
export type Attachment = { id: string; meta: FileMeta; blob: Blob };
export type SyncFailure = { code: string; message: string; current?: Entity | null };
export type OutboxEntry = {
  sequence: number;
  mutation: Mutation;
  base: Entity | null;
  dependencies: string[];
  attachment?: Omit<Attachment, "blob">;
  fileMeta?: FileMeta;
  replaces?: string;
  attempted?: true;
  acknowledgedAt?: number;
  failure?: SyncFailure;
  retriedFileFavorite?: true;
};

export type Replica = {
  store: { storeId: string; cursor: number } | undefined;
  confirmed: Entity[];
  outbox: OutboxEntry[];
};

export function entityKey({ type, id }: Pick<Entity, "type" | "id">) {
  return `${type}:${id}`;
}

export function editBase(entity: Entity | null | undefined, sources?: string[]) {
  return JSON.stringify([entity ?? null, sources ?? []]);
}

export function referencedFile(mutation: Mutation) {
  return mutation.type === "item" && mutation.op === "put" ? mutation.data.attachmentId : null;
}

export function project(replica: Replica) {
  const entities = new Map(replica.confirmed.map((entity) => [entityKey(entity), entity]));
  const sources = new Map<string, string[]>();
  const failures = outboxFailures(replica);
  for (const { mutation, attachment } of replica.outbox) {
    if (failures.has(mutation.mutationId)) continue;
    const key = entityKey(mutation);
    const current = entities.get(key);
    const fields = { id: mutation.id, rev: mutation.baseRev + 1 };
    if (mutation.op === "delete") {
      entities.set(key, { ...fields, type: mutation.type, deleted: true, data: null });
      if (mutation.type === "folder") {
        for (const [itemKey, item] of entities) {
          if (item.type !== "item" || item.deleted || item.data.folderId !== mutation.id) continue;
          entities.set(itemKey, { ...item, rev: item.rev + 1, data: { ...item.data, folderId: null } });
          sources.set(itemKey, [...(sources.get(itemKey) ?? []), mutation.mutationId]);
        }
      }
    } else if (mutation.type === "folder") {
      entities.set(key, { ...fields, type: "folder", deleted: false, data: mutation.data });
    } else {
      const previous = current?.type === "item" && !current.deleted ? current.data : undefined;
      entities.set(key, {
        ...fields, type: "item", deleted: false,
        data: {
          authorDeviceLabel: previous?.authorDeviceLabel ?? (mutation.baseRev === 0 ? mutation.authorDeviceLabel : undefined),
          createdAt: previous?.createdAt,
          updatedAt: previous?.updatedAt,
          ...mutation.data
        }
      });
      if (attachment) {
        entities.set(entityKey({ type: "attachment", id: attachment.id }), {
          id: attachment.id, rev: 1, type: "attachment", deleted: false, data: attachment.meta
        });
      }
    }
    sources.set(key, [mutation.mutationId]);
  }
  return { entities, sources };
}

export function outboxFailures(replica: Replica) {
  const failures = new Map<string, SyncFailure>();
  for (const entry of replica.outbox) {
    const { mutation, dependencies } = entry;
    if (mutation.storeId !== replica.store?.storeId) {
      failures.set(mutation.mutationId, { code: "store_changed", message: "This draft belongs to a different DROP library." });
    } else if (entry.failure) {
      failures.set(mutation.mutationId, entry.failure);
    } else if (dependencies.some((id) => failures.has(id))) {
      failures.set(mutation.mutationId, { code: "dependency_failed", message: "An earlier edit must be resolved first." });
    }
  }
  return failures;
}

export function requeueRejectedFileFavorites({ store, outbox }: Replica): OutboxEntry[] {
  const replaced = new Set(outbox.map(({ replaces }) => replaces));
  return outbox.flatMap((entry) => {
    const { mutation, failure } = entry;
    if (mutation.storeId !== store?.storeId || entry.acknowledgedAt !== undefined || entry.retriedFileFavorite ||
      replaced.has(mutation.mutationId) || failure?.code !== "invalid_data" ||
      (failure.message !== "Invalid mutation data." && failure.message !== "A Favorite requires nonblank Drop text.") ||
      mutation.type !== "item" || mutation.op !== "put" ||
      !mutation.data.favorite || !mutation.data.attachmentId || mutation.data.text.trim()) return [];

    // Replay the same edit now that file-only Favorites are valid. Keep its ID, revision, and staged file.
    return [{ ...entry, failure: undefined, retriedFileFavorite: true }];
  });
}

export function canRetry(code: string) {
  return code === "storage_full" || code === "unauthorized" || code === "forbidden";
}
