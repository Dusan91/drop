import { changesQuerySchema, mutationSchema, type MutationResponse } from "@drop/contracts";
import type { FastifyInstance } from "fastify";
import { PersistenceError } from "./persistence.ts";

export function registerDropRoutes(api: FastifyInstance, onCommit: (result: MutationResponse) => void): void {
  api.get("/snapshot", async (request) => {
    if (Object.keys(request.query as object).length !== 0) {
      throw new PersistenceError(400, "invalid_request", "Snapshot does not accept query parameters.");
    }
    return api.persistence.getSnapshot();
  });
  api.get("/changes", async (request) => {
    const query = changesQuerySchema.safeParse(request.query);
    if (!query.success) {
      throw new PersistenceError(400, "invalid_request", "Invalid changes query.", {
        field: query.error.issues[0].path.join(".") || "query"
      });
    }
    const { storeId, after, limit = "100" } = query.data;
    return api.persistence.getChanges(storeId, Number(after), Number(limit));
  });
  api.post("/mutations", { bodyLimit: 1_250_000 }, async (request) => {
    if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      throw new PersistenceError(415, "unsupported_format", "Expected a JSON request body.");
    }
    if (Object.keys(request.query as object).length !== 0) {
      throw new PersistenceError(400, "invalid_request", "Mutations do not accept query parameters.");
    }
    const mutation = mutationSchema.safeParse(request.body);
    if (!mutation.success) {
      const issue = mutation.error.issues[0];
      const matchingBranch = issue.code === "invalid_union"
        ? issue.errors.find((errors) => errors.every(({ path }) => path[0] !== "type" && path[0] !== "op"))
        : undefined;
      const field = (matchingBranch?.[0] ?? issue).path.join(".");
      if (field === "authorDeviceLabel" || field === "data" || field.startsWith("data.")) {
        throw new PersistenceError(422, "invalid_data", "Invalid mutation data.", { field });
      }
      throw new PersistenceError(400, "invalid_request", "Invalid mutation.", { field: field || "body" });
    }

    const { cursor } = api.persistence.getStoreState();
    const result = api.persistence.applyMutation(mutation.data);
    if (result.change.cursor > cursor) onCommit(result);
    return result;
  });
}
