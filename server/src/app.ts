import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { parseCaptureInput } from "./capture.js";
import { loadConfig, type CadernoConfig } from "./config.js";
import { CadernoStore, type ActorContext } from "./db.js";
import { EventBus } from "./events.js";
import { OllamaSemanticEngine } from "./ollama.js";
import {
  buildPairingUri,
  DEFAULT_CLAIM_RATE_LIMIT,
  DEFAULT_POLL_RATE_LIMIT,
  extractClientIp,
  isLoopbackAddress,
  PairingError,
  PairingV2Service,
  SlidingWindowRateLimiter,
  type PairedDevice,
  type PairedUserInfo,
} from "./pairing.js";
import type {
  DeviceRole,
  SharePermission,
  ShareResourceType,
  SyncMutationInput,
} from "./types.js";

export interface CadernoAppContext {
  app: FastifyInstance;
  config: CadernoConfig;
  store: CadernoStore;
  pairing: PairingV2Service;
  events: EventBus;
  semantic: OllamaSemanticEngine;
  close: () => Promise<void>;
}

const CAPABILITIES = [
  "notes-markdown",
  "sync-delta",
  "conflict-preservation",
  "realtime-sse",
  "backlinks-fts5",
  "tasks-checklists",
  "dita-voice-capture",
  "ollama-semantic-search",
  "friend-sharing",
];

function extractBearer(req: FastifyRequest): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return undefined;
}

export async function createCadernoApp(
  overrides: Partial<CadernoConfig> = {},
): Promise<CadernoAppContext> {
  const config = loadConfig(overrides);
  const store = new CadernoStore({
    dbPath: config.dbPath,
    vaultDir: config.vaultDir,
    attachmentsDir: config.attachmentsDir,
  });
  const pairing = new PairingV2Service({ devicesFile: config.devicesFile });
  const events = new EventBus();
  const semantic = new OllamaSemanticEngine(config.ollama, store);

  const claimLimiter = new SlidingWindowRateLimiter(DEFAULT_CLAIM_RATE_LIMIT, 60_000);
  const pollLimiter = new SlidingWindowRateLimiter(DEFAULT_POLL_RATE_LIMIT, 60_000);
  const startedAt = Date.now();

  const app = Fastify({
    logger: false,
    bodyLimit: Math.max(config.maxAttachmentBytes * 1.4, 16 * 1024 * 1024),
  });

  await app.register(cors, {
    origin: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Pair-Secret"],
  });

  app.addHook("onRequest", async (req, reply) => {
    if (req.url.startsWith("/v1/")) reply.header("Cache-Control", "no-store");
  });

  // Helpers de autenticação
  const authenticate = (req: FastifyRequest): { device: PairedDevice; actor: ActorContext } | null => {
    const token = extractBearer(req);
    const device = pairing.verifyBearerToken(token);
    if (!device) return null;
    return {
      device,
      actor: {
        deviceId: device.id,
        deviceName: device.name,
        role: device.role,
      },
    };
  };

  const requireAuth = (
    req: FastifyRequest,
    reply: FastifyReply,
  ): { device: PairedDevice; actor: ActorContext } | null => {
    const auth = authenticate(req);
    if (!auth) {
      reply.code(401).send({ error: "unauthorized", message: "Token de aparelho ausente ou inválido" });
      return null;
    }
    return auth;
  };

  const isLocalAdmin = (req: FastifyRequest): boolean => {
    if (!isLoopbackAddress(req.socket.remoteAddress) || req.headers["x-forwarded-for"]) return false;
    const host = req.headers.host;
    if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) return false;
    return !req.headers.origin || req.headers.origin === `http://${host}` || req.headers.origin === `https://${host}`;
  };

  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const auth = authenticate(req);
    if (auth?.device.role === "owner") return true;
    if (isLocalAdmin(req)) {
      return true;
    }
    reply.code(403).send({
      error: "forbidden",
      message: "Rotas administrativas aceitam apenas localhost (127.0.0.1) ou aparelho owner",
    });
    return false;
  };

  // =========================================================================
  // 1. Saúde e Descoberta da Suite (Público na Tailnet — ZERO segredos)
  // =========================================================================

  app.get("/healthz", async () => {
    const ollamaAvailable = await semantic.checkHealth();
    return {
      ok: true,
      app: "caderno",
      version: config.version,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      ollamaAvailable,
    };
  });

  app.get("/.well-known/suite-service.json", async () => ({
    suite: "barreto-suite",
    schemaVersion: 1,
    app: "caderno",
    displayName: "Caderno",
    version: config.version,
    pairing: {
      version: 2,
      scheme: "caderno://pair",
      claimPath: "/v1/pair/claim",
    },
    capabilities: CAPABILITIES,
    healthPath: "/healthz",
    license: "AGPL-3.0-or-later",
    minClientVersion: "0.1.0",
    links: {
      repository: "https://github.com/BarretoDiego/caderno",
    },
  }));

  // =========================================================================
  // 2. Pareamento v2 da Suite (docs/pairing-protocol.md)
  // =========================================================================

  app.post("/v1/pair/claim", async (req, reply) => {
    const ip = extractClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    if (!claimLimiter.allow(ip)) {
      return reply.code(429).send({ error: "rate_limited", message: "Muitas tentativas de pareamento" });
    }
    const body = (req.body ?? {}) as {
      secret?: string;
      device?: string;
      platform?: string;
      nonce?: string;
    };
    try {
      const result = pairing.claim({
        secret: body.secret ?? "",
        device: body.device,
        platform: body.platform,
        nonce: body.nonce ?? "",
      });
      return reply.code(202).send(result);
    } catch (err) {
      if (err instanceof PairingError) {
        return reply.code(err.status).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.get<{ Params: { requestId: string } }>("/v1/pair/claim/:requestId", async (req, reply) => {
    const ip = extractClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    if (!pollLimiter.allow(ip)) {
      return reply.code(429).send({ error: "rate_limited", message: "Limite de consultas excedido" });
    }
    const secretHeader = req.headers["x-pair-secret"];
    const secret = Array.isArray(secretHeader) ? secretHeader[0] : secretHeader;
    try {
      return pairing.pollClaim(req.params.requestId, secret);
    } catch (err) {
      if (err instanceof PairingError) {
        return reply.code(err.status).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { requestId: string } }>(
    "/v1/pair/claim/:requestId/ack",
    async (req, reply) => {
      const secretHeader = req.headers["x-pair-secret"];
      const secret = Array.isArray(secretHeader) ? secretHeader[0] : secretHeader;
      try {
        pairing.ackClaim(req.params.requestId, secret);
        return { ok: true };
      } catch (err) {
        if (err instanceof PairingError) {
          return reply.code(err.status).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );

  app.get("/v1/pair", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return {
      name: config.serverName,
      app: "caderno",
      version: config.version,
      deviceId: auth.device.id,
      deviceName: auth.device.name,
      role: auth.device.role,
      user: auth.device.user,
      capabilities: CAPABILITIES,
    };
  });

  // Rotas administrativas de pareamento (somente 127.0.0.1 ou owner)
  app.post("/v1/admin/pair/secret", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as { urls?: string[]; name?: string; fp?: string };
    const created = pairing.createSecret();

    const urls = (body.urls?.length ? body.urls : config.publicUrls).filter(Boolean);
    const fp = body.fp ?? config.lanFingerprint;
    let uri: string | null = null;
    let qrDataUrl: string | null = null;

    if (urls.length > 0 && urls.every((u) => u.startsWith("https://"))) {
      try {
        uri = buildPairingUri({
          scheme: "caderno",
          name: body.name ?? config.serverName,
          pair: created.secret,
          urls,
          fp,
        });
        qrDataUrl = await QRCode.toDataURL(uri, { margin: 1, width: 280 });
      } catch {
        uri = null;
      }
    }

    return {
      ...created,
      uri,
      qrDataUrl,
    };
  });

  app.get("/v1/admin/pair/pending", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { pending: pairing.listPendingClaims() };
  });

  app.post<{ Params: { requestId: string } }>(
    "/v1/admin/pair/approve/:requestId",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      const body = (req.body ?? {}) as { role?: DeviceRole; user?: PairedUserInfo };
      try {
        const device = pairing.approveClaim(req.params.requestId, {
          role: body.role ?? "owner",
          user: body.user,
        });
        return { ok: true, device };
      } catch (err) {
        if (err instanceof PairingError) {
          return reply.code(err.status).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { requestId: string } }>(
    "/v1/admin/pair/deny/:requestId",
    async (req, reply) => {
      if (!requireAdmin(req, reply)) return;
      try {
        pairing.denyClaim(req.params.requestId);
        return { ok: true };
      } catch (err) {
        if (err instanceof PairingError) {
          return reply.code(err.status).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );

  app.get("/v1/admin/devices", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { devices: pairing.listDevices() };
  });

  app.delete<{ Params: { deviceId: string } }>("/v1/admin/devices/:deviceId", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const removed = pairing.revokeDevice(req.params.deviceId);
    if (removed) events.disconnectDevice(req.params.deviceId);
    if (!removed) return reply.code(404).send({ error: "not_found" });
    return { ok: true };
  });

  // Bootstrap conveniente somente em 127.0.0.1 para abrir a Web PWA local sem fricção
  app.post("/v1/admin/bootstrap-local", async (req, reply) => {
    if (!isLocalAdmin(req)) {
      return reply.code(403).send({ error: "forbidden", message: "Apenas disponível em 127.0.0.1" });
    }
    const body = (req.body ?? {}) as { device?: string; platform?: string };
    const issued = pairing.issueDeviceDirect({
      name: body.device ?? "Navegador Local",
      platform: body.platform ?? "web",
      role: "owner",
    });
    return {
      ok: true,
      token: issued.token,
      device: issued.device,
    };
  });

  // =========================================================================
  // 3. Cadernos, Notas, Tarefas, Tags e Anexos
  // =========================================================================

  app.get("/v1/notebooks", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return { notebooks: store.listNotebooks(auth.actor) };
  });

  app.post("/v1/notebooks", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    if (auth.actor.role !== "owner") {
      return reply.code(403).send({ error: "forbidden", message: "Apenas o dono pode criar cadernos" });
    }
    const body = (req.body ?? {}) as { name?: string; icon?: string; color?: string };
    if (!body.name?.trim()) {
      return reply.code(400).send({ error: "invalid_input", message: "Nome do caderno obrigatório" });
    }
    const notebook = store.createNotebook({
      name: body.name,
      icon: body.icon,
      color: body.color,
    });
    events.publish({
      type: "notebook.updated",
      notebookId: notebook.id,
      timestamp: new Date().toISOString(),
      data: notebook,
    });
    return reply.code(201).send({ notebook });
  });

  app.get("/v1/notes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const notes = store.listNotes(auth.actor, {
      notebookId: q.notebookId,
      tag: q.tag,
      archived: q.archived === "true" ? true : q.archived === "false" ? false : undefined,
      pinned: q.pinned === "true" ? true : undefined,
    });
    return { notes, seq: store.getCurrentSeq() };
  });

  app.get<{ Params: { id: string } }>("/v1/notes/:id", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const note = store.getNoteById(auth.actor, req.params.id, true);
    if (!note) return reply.code(404).send({ error: "not_found" });
    return { note };
  });

  app.post("/v1/notes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      id?: string;
      title?: string;
      body?: string;
      notebookId?: string;
      pinned?: boolean;
      archived?: boolean;
      color?: string;
      tags?: string[];
    };
    try {
      const note = store.createNote(auth.actor, {
        id: body.id,
        title: body.title ?? "Sem título",
        body: body.body ?? "",
        notebookId: body.notebookId,
        pinned: body.pinned,
        archived: body.archived,
        color: body.color,
        tags: body.tags,
      });
      events.publish({
        type: "note.upserted",
        seq: note.seq,
        noteId: note.id,
        notebookId: note.notebookId,
        timestamp: note.updatedAt,
        data: note,
      });
      return reply.code(201).send({ note });
    } catch (err) {
      if (err instanceof Error && err.message === "forbidden") {
        return reply.code(403).send({ error: "forbidden" });
      }
      throw err;
    }
  });

  app.put<{ Params: { id: string } }>("/v1/notes/:id", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      title?: string;
      body?: string;
      notebookId?: string;
      pinned?: boolean;
      archived?: boolean;
      color?: string;
      tags?: string[];
      baseVersion?: number;
    };
    const res = store.updateNote(auth.actor, req.params.id, body);
    if (res.status === "not_found") return reply.code(404).send({ error: "not_found" });
    if (res.status === "forbidden") return reply.code(403).send({ error: "forbidden" });
    if (res.status === "conflict") {
      events.publish({
        type: "note.conflict",
        seq: res.conflictCopy.seq,
        noteId: res.note.id,
        notebookId: res.note.notebookId,
        conflictCopyId: res.conflictCopy.id,
        timestamp: res.conflictCopy.updatedAt,
        data: { note: res.note, conflictCopy: res.conflictCopy },
      });
      return reply.code(409).send({
        error: "conflict",
        message: "Conflito detectado — cópia preservada sem perda de dados",
        note: res.note,
        conflictCopy: res.conflictCopy,
      });
    }
    events.publish({
      type: "note.upserted",
      seq: res.note.seq,
      noteId: res.note.id,
      notebookId: res.note.notebookId,
      timestamp: res.note.updatedAt,
      data: res.note,
    });
    return { note: res.note };
  });

  app.delete<{ Params: { id: string } }>("/v1/notes/:id", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const q = (req.query ?? {}) as { baseVersion?: string };
    const baseVersion = q.baseVersion !== undefined ? Number(q.baseVersion) : undefined;
    const res = store.deleteNote(auth.actor, req.params.id, baseVersion);
    if (res.status === "not_found") return reply.code(404).send({ error: "not_found" });
    if (res.status === "forbidden") return reply.code(403).send({ error: "forbidden" });
    if (res.status === "conflict") {
      return reply.code(409).send({ error: "conflict", note: res.note });
    }
    events.publish({
      type: "note.deleted",
      seq: res.note.seq,
      noteId: res.note.id,
      notebookId: res.note.notebookId,
      timestamp: res.note.updatedAt,
    });
    return { ok: true, seq: res.note.seq };
  });

  app.get("/v1/tags", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    return { tags: store.listTags(auth.actor) };
  });

  app.get("/v1/tasks", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const q = (req.query ?? {}) as {
      completed?: string;
      due?: "today" | "overdue" | "upcoming" | "all";
    };
    const tasks = store.listTasks(auth.actor, {
      completed: q.completed === "true" ? true : q.completed === "false" ? false : undefined,
      due: q.due ?? "all",
    });
    return { tasks };
  });

  app.post<{ Params: { noteId: string } }>("/v1/notes/:noteId/tasks/toggle", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { lineIndex?: number; completed?: boolean };
    if (typeof body.lineIndex !== "number") {
      return reply.code(400).send({ error: "invalid_input", message: "lineIndex obrigatório" });
    }
    const res = store.toggleNoteTask(auth.actor, req.params.noteId, body.lineIndex, body.completed);
    if (res.status === "not_found") return reply.code(404).send({ error: "not_found" });
    if (res.status === "forbidden") return reply.code(403).send({ error: "forbidden" });
    events.publish({
      type: "task.toggled",
      seq: res.note.seq,
      noteId: res.note.id,
      notebookId: res.note.notebookId,
      timestamp: res.note.updatedAt,
      data: res.note,
    });
    return { note: res.note };
  });

  // Anexos (base64 JSON para compatibilidade simples em Web + Mobile)
  app.post<{ Params: { noteId: string } }>("/v1/notes/:noteId/attachments", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { filename?: string; mimeType?: string; dataBase64?: string };
    if (!body.filename || !body.dataBase64) {
      return reply.code(400).send({ error: "invalid_input", message: "filename e dataBase64 obrigatórios" });
    }
    const content = Buffer.from(body.dataBase64, "base64");
    if (content.length > config.maxAttachmentBytes) {
      return reply.code(413).send({ error: "payload_too_large" });
    }
    try {
      const attachment = store.addAttachment(auth.actor, req.params.noteId, {
        filename: body.filename,
        mimeType: body.mimeType ?? "application/octet-stream",
        content,
      });
      if (!attachment) return reply.code(404).send({ error: "not_found" });
      return reply.code(201).send({ attachment });
    } catch (err) {
      if (err instanceof Error && err.message === "forbidden") {
        return reply.code(403).send({ error: "forbidden" });
      }
      throw err;
    }
  });

  app.get<{ Params: { attachmentId: string } }>(
    "/v1/attachments/:attachmentId",
    async (req, reply) => {
      const auth = requireAuth(req, reply);
      if (!auth) return;
      const found = store.getAttachmentContent(auth.actor, req.params.attachmentId);
      if (!found) return reply.code(404).send({ error: "not_found" });
      reply.header("Content-Type", "application/octet-stream");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(found.meta.filename).replace(/['()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16))}`);
      return reply.send(found.buffer);
    },
  );

  // =========================================================================
  // 4. Sync Delta + Resolução de Conflitos + SSE em Tempo Real
  // =========================================================================

  app.get("/v1/sync/changes", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const q = (req.query ?? {}) as { since?: string; limit?: string };
    const since = Number(q.since ?? 0);
    const limit = Number(q.limit ?? 200);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return reply.code(400).send({ error: "invalid_cursor", message: "Informe um cursor e limite válidos." });
    }
    return store.getChangesSince(auth.actor, since, limit);
  });

  app.post("/v1/sync/push", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { mutations?: SyncMutationInput[] };
    if (!Array.isArray(body.mutations) || body.mutations.length > 200 || body.mutations.some((m) =>
      !m || !["upsert", "delete"].includes(m.op) || typeof m.noteId !== "string" || !m.noteId ||
      !Number.isSafeInteger(m.baseVersion) || m.baseVersion < 0 ||
      (m.id !== undefined && (typeof m.id !== "string" || !m.id || m.id.length > 128)) ||
      [m.title, m.body, m.notebookId, m.color].some((value) => value !== undefined && typeof value !== "string") ||
      [m.pinned, m.archived].some((value) => value !== undefined && typeof value !== "boolean") ||
      (m.tags !== undefined && (!Array.isArray(m.tags) || m.tags.some((tag) => typeof tag !== "string")))
    )) {
      return reply.code(400).send({ error: "invalid_input", message: "Envie até 200 mutações válidas com baseVersion" });
    }

    const pushed = store.pushMutations(auth.actor, body.mutations);
    for (const r of pushed.results) {
      if (r.status === "applied" && r.note) {
        events.publish({
          type: r.note.deletedAt ? "note.deleted" : "note.upserted",
          seq: r.note.seq,
          noteId: r.note.id,
          notebookId: r.note.notebookId,
          timestamp: r.note.updatedAt,
          data: r.note,
        });
      } else if (r.status === "conflict" && r.note && r.conflictCopy) {
        events.publish({
          type: "note.conflict",
          seq: r.conflictCopy.seq,
          noteId: r.note.id,
          notebookId: r.note.notebookId,
          conflictCopyId: r.conflictCopy.id,
          timestamp: r.conflictCopy.updatedAt,
          data: { note: r.note, conflictCopy: r.conflictCopy },
        });
      }
    }
    return pushed;
  });

  app.get("/v1/events", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;

    const singleEvent = (req.query as { wait?: string }).wait === "1";
    reply.hijack();
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders();

    const clientId = randomUUID();
    const unsubscribe = events.subscribe({
      id: clientId,
      deviceId: auth.actor.deviceId,
      role: auth.actor.role,
      res: reply.raw,
      singleEvent,
      canReceive: (event) => {
        if (auth.actor.role === "owner") return true;
        if (event.audienceDeviceId) return event.audienceDeviceId === auth.actor.deviceId;
        return Boolean(event.noteId && event.notebookId &&
          store.canReadNote(auth.actor, event.noteId, event.notebookId));
      },
    });

    const timeout = singleEvent ? setTimeout(() => reply.raw.end(), 25_000) : undefined;
    reply.raw.on("close", () => {
      clearTimeout(timeout);
      unsubscribe();
    });
  });

  // =========================================================================
  // 5. Captura por Voz (Dita) & Captura Rápida
  // =========================================================================

  const handleCapture = async (
    mode: "voice" | "quick",
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as {
      text?: string;
      transcript?: string;
      title?: string;
      notebookId?: string;
      tags?: string[];
      autoExtractTasks?: boolean;
    };
    const text = body.text ?? body.transcript ?? "";
    if (
      typeof text !== "string" ||
      (body.title !== undefined && typeof body.title !== "string") ||
      (body.notebookId !== undefined && typeof body.notebookId !== "string") ||
      (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((tag) => typeof tag !== "string"))) ||
      (body.autoExtractTasks !== undefined && typeof body.autoExtractTasks !== "boolean")
    ) {
      return reply.code(400).send({ error: "invalid_input", message: "Campos de captura inválidos" });
    }
    const rawText = text.trim();
    if (!rawText) {
      return reply
        .code(400)
        .send({ error: "invalid_input", message: "Informe 'text' ou 'transcript' para captura" });
    }

    const existingTitles = store.getAllActiveNoteTitles(auth.actor);
    const parsed = parseCaptureInput({
      text: rawText,
      title: body.title,
      notebookId: body.notebookId,
      tags: body.tags,
      mode,
      autoExtractTasks: body.autoExtractTasks,
      existingTitles,
    });

    try {
      const note = store.createNote(auth.actor, {
        title: parsed.title,
        body: parsed.body,
        notebookId: body.notebookId ?? "nb_inbox",
        tags: parsed.tags,
        source: mode === "voice" ? "dita-voice" : "quick-capture",
        color: mode === "voice" ? "amber" : "default",
      });

      events.publish({
        type: "capture.created",
        seq: note.seq,
        noteId: note.id,
        notebookId: note.notebookId,
        timestamp: note.updatedAt,
        data: note,
      });

      return reply.code(201).send({
        note,
        extracted: {
          tasksCount: parsed.extractedTasksCount,
          tags: parsed.tags,
          linkedTitles: parsed.linkedTitles,
        },
      });
    } catch (err) {
      if (err instanceof Error && err.message === "forbidden") {
        return reply.code(403).send({ error: "forbidden" });
      }
      throw err;
    }
  };

  app.post("/v1/capture/voice", (req, reply) => handleCapture("voice", req, reply));
  app.post("/v1/capture/quick", (req, reply) => handleCapture("quick", req, reply));

  // =========================================================================
  // 6. Busca Híbrida (FTS5 + Ollama Semântico) e Q&A Privado
  // =========================================================================

  app.get("/v1/search", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const q = (req.query ?? {}) as {
      q?: string;
      mode?: "hybrid" | "fts" | "semantic";
      notebookId?: string;
      tag?: string;
      limit?: string;
    };
    return semantic.hybridSearch(auth.actor, q.q ?? "", {
      mode: q.mode ?? "hybrid",
      notebookId: q.notebookId,
      tag: q.tag,
      limit: q.limit ? Number(q.limit) : 20,
    });
  });

  app.post("/v1/ai/ask", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    const body = (req.body ?? {}) as { question?: string };
    const question = (body.question ?? "").trim();
    if (!question) {
      return reply.code(400).send({ error: "invalid_input", message: "Pergunta obrigatória" });
    }
    return semantic.askNotes(auth.actor, question);
  });

  // =========================================================================
  // 7. Compartilhamento com Amigos (Tailscale) & Manutenção do Vault
  // =========================================================================

  app.get("/v1/shares", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    if (auth.actor.role !== "owner") {
      return reply.code(403).send({ error: "forbidden" });
    }
    return { shares: store.listShares() };
  });

  app.post("/v1/shares", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    if (auth.actor.role !== "owner") {
      return reply.code(403).send({ error: "forbidden" });
    }
    const body = (req.body ?? {}) as {
      resourceType?: ShareResourceType;
      resourceId?: string;
      friendDeviceId?: string;
      permission?: SharePermission;
      expiresAt?: string | null;
    };
    if (
      (body.resourceType !== "note" && body.resourceType !== "notebook") ||
      !body.resourceId ||
      !body.friendDeviceId ||
      (body.permission !== "read" && body.permission !== "write")
    ) {
      return reply.code(400).send({ error: "invalid_input" });
    }
    const share = store.createShare({
      resourceType: body.resourceType,
      resourceId: body.resourceId,
      friendDeviceId: body.friendDeviceId,
      permission: body.permission,
      expiresAt: body.expiresAt ?? null,
    });
    events.publish({
      type: "share.updated",
      timestamp: share.createdAt,
      audienceDeviceId: share.friendDeviceId,
      data: share,
    });
    return reply.code(201).send({ share });
  });

  app.delete<{ Params: { id: string } }>("/v1/shares/:id", async (req, reply) => {
    const auth = requireAuth(req, reply);
    if (!auth) return;
    if (auth.actor.role !== "owner") {
      return reply.code(403).send({ error: "forbidden" });
    }
    const share = store.listShares().find(({ id }) => id === req.params.id);
    if (!share || !store.revokeShare(share.id)) return reply.code(404).send({ error: "not_found" });
    events.publish({ type: "share.updated", timestamp: new Date().toISOString(), audienceDeviceId: share.friendDeviceId });
    return { ok: true };
  });

  app.post("/v1/admin/reindex", async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const summary = store.reindexFromVault({
      deviceId: "local_admin",
      deviceName: "Vault Reindex",
      role: "owner",
    });
    return { ok: true, ...summary };
  });

  // =========================================================================
  // 8. Servir Web PWA compilado (produção / Docker)
  // =========================================================================

  if (config.webDistDir && existsSync(config.webDistDir)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: "/",
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/v1/") || req.url.startsWith("/.well-known/")) {
        return reply.code(404).send({ error: "not_found" });
      }
      return reply.sendFile("index.html");
    });
  }

  return {
    app,
    config,
    store,
    pairing,
    events,
    semantic,
    close: async () => {
      events.close();
      await app.close();
      store.close();
    },
  };
}
