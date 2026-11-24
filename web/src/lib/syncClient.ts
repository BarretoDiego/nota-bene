import { emptyCache, type DeltaPage, type LocalCache } from "./offline";
import type {
  AskResponse,
  ConnectionSession,
  Note,
  Notebook,
  NoteShare,
  PairedDevice,
  PendingMutation,
  PendingPairClaim,
  SearchHit,
} from "../types";
import { DEMO_NOTEBOOKS, createDemoNotes } from "./demoData";
import { extractLocalMetadata, slugify } from "./markdown";

const STORAGE_KEYS = {
  session: "caderno.session.v1",
  notes: "caderno.notes.v1",
  notebooks: "caderno.notebooks.v1",
  outbox: "caderno.outbox.v1",
  cursor: "caderno.cursor.v1",
  theme: "caderno.theme.v1",
} as const;

export function loadStoredSession(): ConnectionSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.session);
    return raw ? (JSON.parse(raw) as ConnectionSession) : null;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: ConnectionSession | null): void {
  if (!session) {
    localStorage.removeItem(STORAGE_KEYS.session);
    return;
  }
  localStorage.setItem(STORAGE_KEYS.session, JSON.stringify(session));
}

function cacheKey(session: ConnectionSession) {
  return session.mode === "demo" ? "caderno.cache.demo" :
    `caderno.cache.${session.serverUrl || location.origin}.${session.deviceId}`;
}

export function loadLocalCache(session: ConnectionSession, migrateLegacy: boolean): LocalCache {
  try {
    const raw = localStorage.getItem(cacheKey(session));
    if (raw) return JSON.parse(raw) as LocalCache;
    if (migrateLegacy && localStorage.getItem(STORAGE_KEYS.notes) !== null) {
      const stored: LocalCache = {
        notes: JSON.parse(localStorage.getItem(STORAGE_KEYS.notes) ?? "[]"),
        notebooks: JSON.parse(localStorage.getItem(STORAGE_KEYS.notebooks) ?? "[]"),
        outbox: JSON.parse(localStorage.getItem(STORAGE_KEYS.outbox) ?? "[]"),
        cursor: Number(localStorage.getItem(STORAGE_KEYS.cursor)) || 0,
      };
      saveLocalCache(session, stored);
      for (const key of [STORAGE_KEYS.notes, STORAGE_KEYS.notebooks, STORAGE_KEYS.outbox, STORAGE_KEYS.cursor]) {
        localStorage.removeItem(key);
      }
      return stored;
    }
  } catch {
    // Invalid storage is isolated to this session.
  }
  return session.mode === "demo" ? { ...emptyCache(DEMO_NOTEBOOKS), notes: createDemoNotes() } : emptyCache();
}

export function saveLocalCache(session: ConnectionSession, cache: LocalCache): void {
  localStorage.setItem(cacheKey(session), JSON.stringify(cache));
}

export class CadernoApiClient {
  readonly baseUrl: string;
  readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(12_000) });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { message?: string; error?: string };
        msg = body.message || body.error || msg;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return (await res.json()) as T;
  }

  verifyPair() {
    return this.request<{
      name: string;
      app: string;
      version: string;
      deviceId: string;
      role: "owner" | "friend";
      capabilities: string[];
    }>("/v1/pair");
  }

  getChanges(since: number) {
    return this.request<DeltaPage>(`/v1/sync/changes?since=${since}`);
  }

  pushMutations(mutations: PendingMutation[]) {
    return this.request<{
      cursor: number;
      results: Array<{
        noteId: string;
        status: "applied" | "conflict" | "forbidden" | "not_found";
        note?: Note;
        conflictCopy?: Note;
        reason?: string;
      }>;
    }>("/v1/sync/push", {
      method: "POST",
      body: JSON.stringify({ mutations }),
    });
  }

  capture(mode: "voice" | "quick", text: string, notebookId?: string) {
    return this.request<{
      note: Note;
      extracted: { tasksCount: number; tags: string[]; linkedTitles: string[] };
    }>(mode === "voice" ? "/v1/capture/voice" : "/v1/capture/quick", {
      method: "POST",
      body: JSON.stringify({ text, notebookId }),
    });
  }

  createNotebook(name: string) {
    return this.request<{ notebook: Notebook }>("/v1/notebooks", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  }

  search(query: string, mode: "hybrid" | "fts" | "semantic" = "hybrid") {
    const qs = new URLSearchParams({ q: query, mode });
    return this.request<{
      query: string;
      modeUsed: "hybrid" | "fts" | "semantic";
      semanticStatus: "ok" | "unavailable" | "disabled";
      fallback: boolean;
      hits: SearchHit[];
    }>(`/v1/search?${qs.toString()}`);
  }

  ask(question: string) {
    return this.request<AskResponse>("/v1/ai/ask", {
      method: "POST",
      body: JSON.stringify({ question }),
    });
  }

  uploadAttachment(noteId: string, filename: string, mimeType: string, dataBase64: string) {
    return this.request<{ attachment: Note["attachments"][number] }>(
      `/v1/notes/${noteId}/attachments`,
      {
        method: "POST",
        body: JSON.stringify({ filename, mimeType, dataBase64 }),
      },
    );
  }

  // Admin Pairing v2 + Shares
  createPairSecret(urls?: string[]) {
    return this.request<{ secret: string; uri: string | null; qrDataUrl: string | null; expiresInSec: number }>(
      "/v1/admin/pair/secret",
      {
        method: "POST",
        body: JSON.stringify(urls?.length ? { urls } : {}),
      },
    );
  }

  listPendingClaims() {
    return this.request<{ pending: PendingPairClaim[] }>("/v1/admin/pair/pending");
  }

  approveClaim(requestId: string, role: "owner" | "friend") {
    return this.request<{ ok: boolean; device: PairedDevice }>(
      `/v1/admin/pair/approve/${requestId}`,
      {
        method: "POST",
        body: JSON.stringify({ role }),
      },
    );
  }

  denyClaim(requestId: string) {
    return this.request<{ ok: boolean }>(`/v1/admin/pair/deny/${requestId}`, { method: "POST" });
  }

  listDevices() {
    return this.request<{ devices: PairedDevice[] }>("/v1/admin/devices");
  }

  revokeDevice(deviceId: string) {
    return this.request<{ ok: boolean }>(`/v1/admin/devices/${deviceId}`, { method: "DELETE" });
  }

  listShares() {
    return this.request<{ shares: NoteShare[] }>("/v1/shares");
  }

  createShare(input: {
    resourceType: "note" | "notebook";
    resourceId: string;
    friendDeviceId: string;
    permission: "read" | "write";
  }) {
    return this.request<{ share: NoteShare }>("/v1/shares", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  revokeShare(shareId: string) {
    return this.request<{ ok: boolean }>(`/v1/shares/${shareId}`, { method: "DELETE" });
  }

  async downloadAttachment(id: string, filename: string) {
    const response = await fetch(`${this.baseUrl}/v1/attachments/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bearer ${this.token}` }, redirect: "error", credentials: "omit",
    });
    if (!response.ok) throw new Error(`Falha ao baixar anexo (HTTP ${response.status})`);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  subscribeEvents(onEvent: () => void): () => void {
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const res = await fetch(`${this.baseUrl}/v1/events`, {
            headers: { Authorization: `Bearer ${this.token}` },
            redirect: "error", credentials: "omit", signal: controller.signal,
          });
          if (res.status === 401 || res.status === 403) return;
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let pending = "";
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              pending += decoder.decode(value, { stream: true });
              const records = pending.split("\n\n");
              pending = records.pop() ?? "";
              if (records.some((record) => /(?:^|\n)event: /.test(record))) onEvent();
            }
          } finally {
            reader.releaseLock();
          }
        } catch {
          if (controller.signal.aborted) return;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    })();
    return () => controller.abort();
  }
}

/** Busca local instantânea para modo offline ou DEMO_MODE. */
export function localSearchNotes(notes: Note[], query: string): SearchHit[] {
  const q = query
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const active = notes.filter((n) => !n.deletedAt);
  if (!q) {
    return active.slice(0, 20).map((note) => ({
      note,
      score: 1,
      snippet: note.body.slice(0, 160),
      matchedBy: ["fts"],
    }));
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: SearchHit[] = [];
  for (const note of active) {
    const hay = `${note.title} ${note.tags.join(" ")} ${note.body}`
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    let score = 0;
    for (const tok of tokens) {
      if (note.title.toLowerCase().includes(tok)) score += 3;
      if (note.tags.some((t) => t.includes(tok))) score += 2;
      if (hay.includes(tok)) score += 1;
    }
    if (score > 0) {
      scored.push({
        note,
        score,
        snippet: note.body.slice(0, 180),
        matchedBy: ["fts"],
      });
    }
  }
  return scored.sort((a, b) => b.score - a.score);
}

/** Captura local (modo offline / DEMO_MODE) com extração de tarefas estilo Dita. */
export function buildLocalCapturedNote(
  text: string,
  mode: "voice" | "quick",
  notebookId: string,
  allNotes: Note[],
  id = `note_${crypto.randomUUID().replace(/-/g, "")}`,
): Note {
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const taskLead =
    /^(?:lembrar(?:\s+de)?|comprar|fazer|enviar|ligar|agendar|revisar|pagar|preciso|tarefa:?|todo:?)\s+/i;

  const extraTags = mode === "voice" ? ["voz", "dita"] : ["rapida"];
  const normalized = text.replace(/\b(?:hashtag|tag)\s+([\p{L}\p{N}_-]{2,32})/giu, (_m, w: string) => {
    extraTags.push(w.toLowerCase());
    return `#${w.toLowerCase()}`;
  });

  const parts = normalized
    .split(/\r?\n|(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ])|;\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const tasks: string[] = [];
  const prose: string[] = [];
  for (const p of parts) {
    if (taskLead.test(p)) {
      let line = p.replace(/^(?:tarefa:?|todo:?)\s*/i, "").replace(/\.$/, "");
      if (/\bhoje\b/i.test(line) && !/@\d{4}-\d{2}-\d{2}/.test(line)) line += ` @${today}`;
      if (/\bamanh[aã]\b/i.test(line) && !/@\d{4}-\d{2}-\d{2}/.test(line)) line += ` @${tomorrow}`;
      tasks.push(`- [ ] ${line}`);
    } else {
      prose.push(p);
    }
  }

  const title = (prose[0] || tasks[0]?.replace(/^- \[ \] /, "") || text)
    .replace(/#[\p{L}\p{N}_/-]+/gu, "")
    .replace(/@\d{4}-\d{2}-\d{2}/g, "")
    .trim()
    .slice(0, 64) || "Captura Rápida";

  const body =
    prose.length && tasks.length
      ? `${prose.join("\n\n")}\n\n### Tarefas extraídas\n\n${tasks.join("\n")}`
      : tasks.length
        ? tasks.join("\n")
        : prose.join("\n\n");

  const now = new Date().toISOString();
  const meta = extractLocalMetadata(id, title, notebookId, body, extraTags, allNotes);

  return {
    id,
    slug: slugify(title),
    title,
    body,
    notebookId,
    pinned: false,
    archived: false,
    color: mode === "voice" ? "amber" : "default",
    source: mode === "voice" ? "dita-voice" : "quick-capture",
    version: 0,
    seq: Date.now(),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    conflictOf: null,
    tags: meta.tags,
    links: meta.links,
    tasks: meta.tasks,
    attachments: [],
  };
}
