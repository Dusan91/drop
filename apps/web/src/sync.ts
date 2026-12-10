import { entitySchema, socketEventSchema } from "@drop/contracts";
import { fetchChanges, fetchSnapshot, submitMutation, SyncApiError, uploadAttachment } from "./sync-api";
import { canRetry, outboxFailures, requeueRejectedFileFavorites } from "./sync-model";
import type { OutboxEntry, Replica, SyncFailure } from "./sync-model";
import { applyChanges, installSnapshot, readFile, readReplica, saveEntry } from "./sync-storage";

export const syncChannel = "drop-shared-changes";
export const syncLock = "drop-shared-sender";
export type Connection = "connecting" | "connected" | "offline" | "unreachable";
export type SyncView = Replica & { connection: Connection; sending?: string; error?: string };

function needsSnapshot(error: unknown) {
  return error instanceof SyncApiError && error.info.code === "snapshot_required";
}

async function catchUp(signal: AbortSignal) {
  let replica = await readReplica();
  while (!signal.aborted) {
    if (!replica.store) {
      await installSnapshot(await fetchSnapshot(signal));
      replica = await readReplica();
      continue;
    }
    const store = replica.store;
    let page;
    try {
      page = await fetchChanges(store.storeId, store.cursor, signal);
    } catch (error) {
      if (!needsSnapshot(error)) throw error;
      await installSnapshot(await fetchSnapshot(signal));
      return readReplica();
    }
    if (page.storeId !== store.storeId || (page.hasMore && page.nextCursor <= store.cursor)) {
      throw new Error("The server returned an invalid change page.");
    }
    if (page.changes.length || page.nextCursor !== store.cursor) {
      await applyChanges(store, page.changes, page.nextCursor);
      replica = await readReplica();
    }
    if (!page.hasMore) return replica;
  }
  signal.throwIfAborted();
  return replica;
}

async function send(entry: OutboxEntry, signal: AbortSignal) {
  const { mutation, attachment } = entry;
  async function stage() {
    const blob = attachment && await readFile(mutation.storeId, attachment.id);
    if (!attachment || !blob) {
      throw new SyncApiError(409, {
        code: "file_missing", message: "Select the original file again to recover this draft.", retryable: false, details: {}
      });
    }
    await uploadAttachment(mutation.storeId, { ...attachment, blob }, signal);
  }

  if (!entry.attempted) {
    if (attachment) await stage();
    // Persist before POST. After an unknown outcome, check the receipt first:
    // the upload may already have been claimed and even retired by a later edit.
    await saveEntry({ ...entry, attempted: true });
  }
  let cursor;
  try {
    cursor = await submitMutation(mutation, signal);
  } catch (error) {
    if (!(error instanceof SyncApiError) || error.info.code !== "upload_required" || !attachment) throw error;
    await stage();
    cursor = await submitMutation(mutation, signal);
  }
  await saveEntry({ ...entry, attempted: true, acknowledgedAt: cursor });
}

function failureFrom(error: SyncApiError): SyncFailure {
  const { code, message, details } = error.info;
  const current = entitySchema.nullable().safeParse(details.current);
  return { code, message, current: current.success ? current.data : undefined };
}

export function watchSync(onState: (view: SyncView) => void) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const channel = typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(syncChannel);
  let socket: WebSocket | undefined;
  let activeRun: AbortController | undefined;
  let retryTimer: number | undefined;
  let attempts = 0;
  let running = false;
  let requested = false;
  let connection: Connection = navigator.onLine ? "connecting" : "offline";
  let sending: string | undefined;
  let error: string | undefined;
  let store: Replica["store"];
  let lastReplica: Replica = { store: undefined, confirmed: [], outbox: [] };

  async function publish() {
    const replica = await readReplica();
    if (signal.aborted) return;
    store = replica.store;
    lastReplica = replica;
    onState({ ...replica, connection, sending, error });
  }

  function reportStorageError() {
    if (signal.aborted) return;
    onState({ ...lastReplica, connection, error: "Browser storage is unavailable. Try again to reload your library." });
  }

  function connectSocket() {
    if (socket || !navigator.onLine) return;
    const url = new URL("/api/v1/events", location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    try {
      socket = new WebSocket(url);
    } catch {
      return;
    }
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      try {
        const parsed = socketEventSchema.safeParse(JSON.parse(event.data));
        if (parsed.success && (parsed.data.event === "ready" || parsed.data.storeId !== store?.storeId ||
          parsed.data.cursor > store.cursor)) kick();
      } catch {
        // REST remains authoritative, including when hints are malformed or missed.
      }
    };
    socket.onclose = () => { socket = undefined; };
  }

  async function synchronize(signal: AbortSignal) {
    let replica = await catchUp(signal);
    const recovered = requeueRejectedFileFavorites(replica);
    for (const entry of recovered) {
      signal.throwIfAborted();
      await saveEntry(entry);
    }
    if (recovered.length) replica = await readReplica();
    connection = "connected";
    error = undefined;
    await publish();
    channel?.postMessage("replica");
    while (navigator.onLine && !signal.aborted) {
      const failures = outboxFailures(replica);
      if ([...failures.values()].some(({ code }) => canRetry(code))) return;
      const present = new Set(replica.outbox.map(({ mutation }) => mutation.mutationId));
      const entry = replica.outbox.find((candidate) => !failures.has(candidate.mutation.mutationId) &&
        candidate.acknowledgedAt === undefined && candidate.dependencies.every((id) => !present.has(id)));
      if (!entry) return;
      sending = entry.mutation.mutationId;
      await publish();
      try {
        await send(entry, signal);
      } catch (error) {
        if (needsSnapshot(error)) {
          // A store change between pull and push must never redirect this command.
          await installSnapshot(await fetchSnapshot(signal));
        } else if (error instanceof SyncApiError && !error.info.retryable) {
          // Reload the attempted bit: the first POST may have set it before failing.
          const latest = (await readReplica()).outbox.find(({ sequence }) => sequence === entry.sequence) ?? entry;
          await saveEntry({ ...latest, failure: failureFrom(error) });
          if ([401, 403, 507].includes(error.status)) return;
        } else {
          throw error;
        }
      } finally {
        sending = undefined;
        await publish();
        if (!signal.aborted) channel?.postMessage("replica");
      }
      replica = await catchUp(signal);
      await publish();
      channel?.postMessage("replica");
    }
  }

  async function run() {
    running = true;
    activeRun = new AbortController();
    const runSignal = AbortSignal.any([signal, activeRun.signal]);
    try {
      await publish();
      if (!navigator.onLine || runSignal.aborted) return;
      if (!navigator.locks) {
        error = "This browser can’t coordinate saved edits between tabs.";
        connection = "unreachable";
        await publish();
        return;
      }
      connectSocket();
      await navigator.locks.request(syncLock, { signal: runSignal }, () => synchronize(runSignal));
      attempts = 0;
    } catch (cause) {
      if (runSignal.aborted) return;
      connection = navigator.onLine ? "unreachable" : "offline";
      error = cause instanceof SyncApiError ? cause.message : undefined;
      if (cause instanceof DOMException && ["QuotaExceededError", "UnknownError", "InvalidStateError"].includes(cause.name)) {
        error = "Browser storage couldn’t save the latest sync. Free up space or try reconnecting.";
      }
      await publish().catch(reportStorageError);
      if (navigator.onLine) {
        const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempts++, 6));
        retryTimer = window.setTimeout(() => {
          retryTimer = undefined;
          kick();
        }, delay * (0.75 + Math.random() / 2));
      }
    } finally {
      activeRun = undefined;
      running = false;
      if (requested && retryTimer === undefined && !signal.aborted) kick();
    }
  }

  function kick() {
    if (signal.aborted) return;
    requested = true;
    if (running || retryTimer !== undefined) return;
    requested = false;
    void run();
  }

  function reconnect() {
    window.clearTimeout(retryTimer);
    retryTimer = undefined;
    if (!navigator.onLine) {
      activeRun?.abort();
      connection = "offline";
      error = undefined;
      socket?.close();
      void publish().catch(reportStorageError);
    } else if (connection !== "connected") {
      connection = "connecting";
    }
    kick();
  }

  function foreground() {
    if (document.visibilityState === "visible") reconnect();
  }

  function refreshOutbox() {
    // A send or reconnect backoff can delay the next run, but the draft is already saved locally.
    if (running || retryTimer !== undefined) void publish().catch(reportStorageError);
    kick();
  }

  if (channel) channel.onmessage = (event) => {
    if (event.data === "outbox") refreshOutbox();
    else if (event.data === "replica") void publish().catch(reportStorageError);
  };
  const refresh = window.setInterval(kick, 30_000);
  window.addEventListener("online", reconnect);
  window.addEventListener("offline", reconnect);
  document.addEventListener("visibilitychange", foreground);
  kick();
  return {
    reconnect,
    outboxChanged() {
      channel?.postMessage("outbox");
      refreshOutbox();
    },
    stop() {
      lifetime.abort();
      socket?.close();
      channel?.close();
      window.clearTimeout(retryTimer);
      window.clearInterval(refresh);
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", reconnect);
      document.removeEventListener("visibilitychange", foreground);
    }
  };
}
