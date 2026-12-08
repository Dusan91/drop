import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import type { WebSocket } from "@fastify/websocket";
import fastify, { LogController } from "fastify";
import type { FastifyError } from "fastify";
import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { favoritesQuerySchema } from "@drop/contracts";
import type { ApiError, SocketEvent } from "@drop/contracts";
import { registerAttachmentRoutes } from "./attachment-routes.ts";
import { AttachmentStorage } from "./attachments.ts";
import { registerDropRoutes } from "./drop-routes.ts";
import { Persistence, PersistenceError } from "./persistence.ts";
import { createRequestGuards, safeMethods } from "./request-guards.ts";
import { parseStrictJson } from "./strict-json.ts";
import { lockStore } from "./store-location.ts";

declare module "fastify" {
  interface FastifyInstance {
    persistence: Persistence;
  }
}

const spaRoutes = ["/", "/favorites", "/quick-drop", "/folders/:folderId", "/drops/:itemId", "/settings"];
const eventsPath = "/api/v1/events";
const maxSockets = 64;
const maxSocketBuffer = 64 * 1024;
const heartbeatInterval = 30_000;

function apiError(code: string, message: string, retryable = false): ApiError {
  return { error: { code, message, retryable, details: {} } };
}

function sendEvent(socket: WebSocket, message: string): void {
  if (socket.readyState === socket.OPEN) {
    if (socket.bufferedAmount + Buffer.byteLength(message) > maxSocketBuffer) {
      socket.terminate();
      return;
    }
    socket.send(message, (error) => {
      if (error) socket.terminate();
    });
  }
}

export async function createApp({ externalOrigin, development = false, webRoot, logger = false, databasePath = ":memory:" }: {
  externalOrigin: string;
  development?: boolean;
  webRoot?: string;
  logger?: boolean;
  databasePath?: string;
}) {
  const guards = createRequestGuards(externalOrigin, development);
  const app = fastify({
    logger,
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: false,
    connectionTimeout: 30_000,
    requestTimeout: 120_000,
    routerOptions: { ignoreTrailingSlash: true }
  });
  app.server.maxConnections = 128;
  let attachments: AttachmentStorage;
  const sweepAttachments = () => {
    try {
      attachments.sweep();
    } catch (error) {
      app.log.error({ code: (error as NodeJS.ErrnoException).code }, "Attachment cleanup failed");
    }
  };
  await app.register(fastifyWebsocket, {
    options: { maxPayload: 1024, perMessageDeflate: false },
    errorHandler(_error, socket) {
      socket.terminate();
    },
    preClose(done) {
      for (const socket of app.websocketServer.clients) socket.terminate();
      app.websocketServer.close(done);
    }
  });

  app.addHook("onRequest", async (request, reply) => {
    // Failed upgrades are followed by a socket close, not an HTTP keep-alive.
    if (request.ws) reply.header("Connection", "close");
    if (!guards.allowsHost(request.raw)) {
      return reply.header("Cache-Control", "no-store")
        .code(403).send(apiError("forbidden", "Unapproved request authority."));
    }
    if (request.ws && (request.method !== "GET" || request.raw.url !== eventsPath)) {
      return reply.code(404).send(apiError("not_found", "Route not found."));
    }
  });

  const awaitingPong = new Set<WebSocket>();
  let heartbeatTimer: NodeJS.Timeout;
  app.addHook("onReady", async () => {
    heartbeatTimer = setInterval(() => {
      for (const socket of app.websocketServer.clients) {
        if (awaitingPong.has(socket) || socket.readyState !== socket.OPEN) {
          socket.terminate();
          continue;
        }
        awaitingPong.add(socket);
        socket.ping();
      }
    }, heartbeatInterval).unref();
  });

  await app.register(async (api) => {
    let writesInFlight = 0;
    api.removeContentTypeParser("application/json");
    api.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
      try {
        done(null, parseStrictJson(body as Buffer));
      } catch {
        done(new PersistenceError(400, "invalid_request", "Malformed JSON request."));
      }
    });
    api.addHook("onRequest", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!guards.allowsOrigin(request.raw, request.ws || !safeMethods.has(request.method))) {
        return reply.code(403).send(apiError("forbidden", "Cross-origin request."));
      }
      if (!validQueryEncoding(request.raw.url ?? "")) {
        return reply.code(400).send(apiError("invalid_request", "Malformed or repeated query parameter."));
      }
      const encoding = request.headers["content-encoding"];
      if (!safeMethods.has(request.method) && encoding && encoding.toLowerCase() !== "identity") {
        return reply.header("Connection", "close")
          .code(415).send(apiError("unsupported_format", "Encoded request bodies are unsupported."));
      }
      if (!safeMethods.has(request.method)) {
        if (writesInFlight >= 16) {
          return reply.header("Connection", "close")
            .code(503).send(apiError("temporarily_unavailable", "Too many writes are in progress.", true));
        }
        writesInFlight++;
        const deadline = setTimeout(() => request.raw.destroy(), request.method === "PUT" ? 120_000 : 30_000).unref();
        const release = () => {
          clearTimeout(deadline);
          writesInFlight--;
          reply.raw.off("finish", release);
          reply.raw.off("close", release);
        };
        reply.raw.once("finish", release);
        reply.raw.once("close", release);
      }
    });

    api.setErrorHandler<FastifyError>((error, request, reply) => {
      if (error instanceof PersistenceError) return reply.code(error.status).send(error.body);
      if (error.code === "ENOSPC" || error.code === "EDQUOT" || (error as { errcode?: number }).errcode === 13) {
        return reply.code(507).send(apiError("storage_full", "The server has insufficient storage."));
      }
      if (error.name === "TimeoutError") {
        return reply.code(503).send(apiError("temporarily_unavailable", "The upload timed out.", true));
      }
      switch (error.statusCode) {
        case 400: return reply.code(400).send(apiError("invalid_request", "Malformed request."));
        case 413: return reply.code(413).send(apiError("invalid_request", "Request body exceeds the size limit."));
        case 415: return reply.code(415).send(apiError("unsupported_format", "Expected a JSON request body."));
        default:
          request.log.error({ code: error.code }, "API request failed");
          return reply.code(500).send(apiError("internal_error", "The request could not be completed.", true));
      }
    });

    api.get("/health", async (request) => {
      rejectQuery(request.query);
      return { status: "ok" };
    });
    api.get("/favorites", async (request) => {
      const query = favoritesQuerySchema.safeParse(request.query);
      if (!query.success) throw new PersistenceError(400, "invalid_request", "Invalid Favorites filters.");
      return { favorites: api.persistence.listFavorites(query.data) };
    });
    api.get("/folders", async (request) => {
      rejectQuery(request.query);
      return { folders: api.persistence.listFolders() };
    });
    api.get("/storage/stats", async (request) => {
      rejectQuery(request.query);
      return api.persistence.getStorageUsage();
    });

    await api.register(async (routes) => registerAttachmentRoutes(routes, () => attachments));
    registerDropRoutes(api, ({ storeId, change }) => {
      const event: SocketEvent = { event: "changed", storeId, cursor: change.cursor };
      const message = JSON.stringify(event);
      for (const socket of api.websocketServer.clients) sendEvent(socket, message);
      if (change.entities.some(({ type, deleted }) => type === "attachment" && deleted)) sweepAttachments();
    });

    api.route({
      method: "GET",
      url: "/events",
      handler: (_request, reply) => reply.callNotFound(),
      preHandler(request, reply, done) {
        if (request.ws && api.websocketServer.clients.size >= maxSockets) {
          reply.code(503).send(apiError("temporarily_unavailable", "Too many open sockets.", true));
          return;
        }
        done();
      },
      wsHandler(socket) {
        socket.on("pong", () => awaitingPong.delete(socket));
        socket.once("close", () => awaitingPong.delete(socket));
        socket.once("message", () => socket.close(1008, "Server-to-client only"));
        // The socket is already registered for broadcasts. Read the committed
        // high-water cursor and queue ready synchronously, before another commit
        // can run. Later hints can arrive during replay; clients drain from REST.
        const event: SocketEvent = { event: "ready", ...api.persistence.getStoreState() };
        sendEvent(socket, JSON.stringify(event));
      }
    });
  }, { prefix: "/api/v1" });

  if (webRoot) {
    const publicRoot = realpathSync.native(webRoot);
    const socketOrigin = externalOrigin.replace(/^http/, "ws");
    const csp = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${socketOrigin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
    app.addHook("onSend", async (_request, reply, payload) => {
      if (String(reply.getHeader("Content-Type")).startsWith("text/html")) {
        reply.header("Content-Security-Policy", csp);
      }
      return payload;
    });
    await app.register(fastifyStatic, {
      root: publicRoot,
      index: false,
      allowedPath: (file, _root, request) => {
        if (/^\/api(?:\/|\?|$)/.test(request.url)) return false;
        try {
          const path = relative(publicRoot, realpathSync.native(join(publicRoot, file)));
          return path !== ".." && !path.startsWith("../") && !isAbsolute(path);
        } catch {
          return false;
        }
      }
    });
    for (const route of [...spaRoutes, "/index.html"]) {
      app.get(route, (_request, reply) => reply.header("Cache-Control", "no-cache").sendFile("index.html"));
    }
  }

  app.setNotFoundHandler((_request, reply) => reply.code(404).send(apiError("not_found", "Route not found.")));

  const ownership = databasePath === ":memory:" ? undefined : lockStore(databasePath, webRoot);
  let persistence: Persistence | undefined;
  try {
    persistence = new Persistence(ownership?.path ?? databasePath);
    attachments = new AttachmentStorage(persistence, ownership?.path ?? databasePath, webRoot);
    sweepAttachments();
  } catch (error) {
    try {
      persistence?.close();
    } finally {
      ownership?.release();
    }
    throw error;
  }
  const store = persistence;
  const cleanupTimer = setInterval(sweepAttachments, 5 * 60 * 1000).unref();
  app.decorate("persistence", store);
  app.addHook("onClose", async () => {
    clearInterval(heartbeatTimer);
    clearInterval(cleanupTimer);
    try {
      await attachments.close();
    } finally {
      try {
        store.close();
      } finally {
        ownership?.release();
      }
    }
  });
  return app;
}

function rejectQuery(query: unknown): void {
  if (Object.keys(query as object).length) {
    throw new PersistenceError(400, "invalid_request", "This route does not accept query parameters.");
  }
}

function validQueryEncoding(target: string): boolean {
  const separator = target.indexOf("?");
  if (separator < 0 || separator === target.length - 1) return true;
  const seen = new Set<string>();
  try {
    for (const parameter of target.slice(separator + 1).split("&")) {
      const equals = parameter.indexOf("=");
      if (equals < 1) return false;
      const key = decodeURIComponent(parameter.slice(0, equals).replaceAll("+", " "));
      if (seen.has(key)) return false;
      seen.add(key);
      decodeURIComponent(parameter.slice(equals + 1));
    }
    return true;
  } catch {
    return false;
  }
}
