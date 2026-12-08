import type { Entity, ItemData } from "@drop/contracts";
import type { Edit } from "./sync-model";

export type LiveDrop = Extract<Entity, { type: "item"; deleted: false }>;
export type LiveFolder = Extract<Entity, { type: "folder"; deleted: false }>;
export type FavoriteSort = "title-asc" | "title-desc" | "newest" | "oldest";

export function filterFavorites(items: Iterable<Entity>, filters: {
  folder: string;
  title: string;
  content: string;
  sort: FavoriteSort;
}) {
  const title = filters.title.toLowerCase();
  const content = filters.content.toLowerCase();
  const sortByTitle = filters.sort === "title-asc" || filters.sort === "title-desc";
  const direction = filters.sort === "title-desc" || filters.sort === "newest" ? -1 : 1;
  const sortKey = ({ data }: LiveDrop) => sortByTitle ? (data.title ?? "").toLowerCase() : data.createdAt ?? "";
  return [...items].filter((item) => item.type === "item" && !item.deleted)
    .filter(({ data }) => data.favorite &&
      (filters.folder === "all" || data.folderId === (filters.folder === "uncategorized" ? null : filters.folder)) &&
      (data.title ?? "").toLowerCase().includes(title) && data.text.toLowerCase().includes(content))
    .sort((a, b) => direction * sortKey(a).localeCompare(sortKey(b)) || a.id.localeCompare(b.id));
}

export function putDrop(item: LiveDrop, changes: Partial<ItemData>): Extract<Edit, { type: "item"; op: "put" }> {
  const { text, title, attachmentId, folderId, favorite } = item.data;
  return {
    type: "item", op: "put", id: item.id, baseRev: item.rev,
    data: { text, title, attachmentId, folderId, favorite, ...changes }
  };
}
