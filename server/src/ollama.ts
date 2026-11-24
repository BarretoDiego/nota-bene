import { createHash } from "node:crypto";
import type { ActorContext, CadernoStore } from "./db.js";
import type { Note, SearchHit } from "./types.js";

export interface OllamaConfig {
  enabled: boolean;
  url: string;
  embedModel: string;
  chatModel: string;
  timeoutMs: number;
}

export interface HybridSearchResponse {
  query: string;
  modeUsed: "hybrid" | "fts" | "semantic";
  semanticStatus: "ok" | "unavailable" | "disabled";
  fallback: boolean;
  hits: SearchHit[];
}

export interface AskResponse {
  question: string;
  answer: string;
  mode: "ollama-rag" | "extractive-fallback";
  ollamaAvailable: boolean;
  model?: string;
  citations: Array<{ noteId: string; title: string; excerpt: string }>;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function contentHash(note: Note): string {
  return createHash("sha256")
    .update(`${note.title}\n${note.tags.join(",")}\n${note.body}`, "utf8")
    .digest("hex");
}

export class OllamaSemanticEngine {
  readonly #cfg: OllamaConfig;
  readonly #store: CadernoStore;
  #lastHealth: { ok: boolean; checkedAt: number } = { ok: false, checkedAt: 0 };

  constructor(cfg: OllamaConfig, store: CadernoStore) {
    this.#cfg = cfg;
    this.#store = store;
  }

  async checkHealth(force = false): Promise<boolean> {
    if (!this.#cfg.enabled) return false;
    const now = Date.now();
    if (!force && now - this.#lastHealth.checkedAt < 15_000) {
      return this.#lastHealth.ok;
    }
    try {
      const res = await fetch(`${this.#cfg.url}/api/tags`, {
        signal: AbortSignal.timeout(Math.min(2500, this.#cfg.timeoutMs)),
      });
      this.#lastHealth = { ok: res.ok, checkedAt: now };
      return res.ok;
    } catch {
      this.#lastHealth = { ok: false, checkedAt: now };
      return false;
    }
  }

  async embedText(text: string): Promise<number[] | null> {
    if (!this.#cfg.enabled) return null;
    try {
      // Ollama /api/embed (v0.2+) com fallback para /api/embeddings
      const res = await fetch(`${this.#cfg.url}/api/embed`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.#cfg.embedModel, input: text.slice(0, 6000) }),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
      if (res.ok) {
        const data = (await res.json()) as { embeddings?: number[][]; embedding?: number[] };
        if (Array.isArray(data.embeddings) && Array.isArray(data.embeddings[0])) {
          return data.embeddings[0];
        }
        if (Array.isArray(data.embedding)) return data.embedding;
      }

      const legacy = await fetch(`${this.#cfg.url}/api/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: this.#cfg.embedModel, prompt: text.slice(0, 6000) }),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
      if (!legacy.ok) return null;
      const legacyData = (await legacy.json()) as { embedding?: number[] };
      return Array.isArray(legacyData.embedding) ? legacyData.embedding : null;
    } catch {
      return null;
    }
  }

  async hybridSearch(
    actor: ActorContext,
    query: string,
    opts: { mode?: "hybrid" | "fts" | "semantic"; notebookId?: string; tag?: string; limit?: number } = {},
  ): Promise<HybridSearchResponse> {
    const requestedMode = opts.mode ?? "hybrid";
    const limit = Math.min(Math.max(1, opts.limit ?? 20), 50);

    // 1. FTS5 instantâneo (sempre disponível)
    const ftsHits = this.#store.searchFts(actor, query, {
      notebookId: opts.notebookId,
      tag: opts.tag,
      limit: limit * 2,
    });

    if (requestedMode === "fts" || !query.trim()) {
      return {
        query,
        modeUsed: "fts",
        semanticStatus: this.#cfg.enabled ? "ok" : "disabled",
        fallback: false,
        hits: ftsHits.slice(0, limit).map((h, idx) => ({
          note: h.note,
          score: Number((1 / (1 + idx * 0.25)).toFixed(4)),
          snippet: h.snippet,
          matchedBy: ["fts"],
        })),
      };
    }

    if (!this.#cfg.enabled) {
      return {
        query,
        modeUsed: "fts",
        semanticStatus: "disabled",
        fallback: true,
        hits: ftsHits.slice(0, limit).map((h, idx) => ({
          note: h.note,
          score: Number((1 / (1 + idx * 0.25)).toFixed(4)),
          snippet: h.snippet,
          matchedBy: ["fts"],
        })),
      };
    }

    // 2. Embedding da consulta via Ollama local
    const queryVec = await this.embedText(query);
    if (!queryVec) {
      // Degradação graciosa para FTS5 sem falhar!
      return {
        query,
        modeUsed: "fts",
        semanticStatus: "unavailable",
        fallback: true,
        hits: ftsHits.slice(0, limit).map((h, idx) => ({
          note: h.note,
          score: Number((1 / (1 + idx * 0.25)).toFixed(4)),
          snippet: h.snippet,
          matchedBy: ["fts"],
        })),
      };
    }

    // 3. Similaridade semântica contra notas visíveis (com cache SQLite)
    const candidates = this.#store
      .listNotes(actor, {
        notebookId: opts.notebookId,
        tag: opts.tag,
        archived: false,
      })
      .slice(0, 120);

    const semanticScored: Array<{ note: Note; sim: number }> = [];
    for (const note of candidates) {
      const hash = contentHash(note);
      let vec = this.#store.getCachedEmbedding(note.id, this.#cfg.embedModel, hash);
      if (!vec) {
        vec = await this.embedText(`${note.title}\n${note.tags.join(" ")}\n${note.body}`);
        if (vec) {
          this.#store.saveEmbedding(note.id, this.#cfg.embedModel, hash, vec);
        }
      }
      if (vec) {
        const sim = cosineSimilarity(queryVec, vec);
        if (sim > 0.25) {
          semanticScored.push({ note, sim });
        }
      }
    }
    semanticScored.sort((a, b) => b.sim - a.sim);

    // 4. Reciprocal Rank Fusion (RRF) combinando FTS5 + Semântico
    const K = 40;
    const merged = new Map<
      string,
      { note: Note; score: number; snippet: string; matchedBy: Set<"fts" | "semantic"> }
    >();

    if (requestedMode !== "semantic") {
      ftsHits.forEach((h, rank) => {
        const rrf = 1 / (K + rank + 1);
        merged.set(h.note.id, {
          note: h.note,
          score: rrf,
          snippet: h.snippet,
          matchedBy: new Set(["fts"]),
        });
      });
    }

    semanticScored.slice(0, limit * 2).forEach((s, rank) => {
      const rrf = (1 / (K + rank + 1)) * (0.6 + 0.4 * s.sim);
      const existing = merged.get(s.note.id);
      if (existing) {
        existing.score += rrf;
        existing.matchedBy.add("semantic");
      } else {
        merged.set(s.note.id, {
          note: s.note,
          score: rrf,
          snippet: s.note.body.slice(0, 180),
          matchedBy: new Set(["semantic"]),
        });
      }
    });

    const hits: SearchHit[] = [...merged.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((item) => ({
        note: item.note,
        score: Number(item.score.toFixed(4)),
        snippet: item.snippet,
        matchedBy: [...item.matchedBy],
      }));

    return {
      query,
      modeUsed: requestedMode,
      semanticStatus: "ok",
      fallback: false,
      hits,
    };
  }

  async askNotes(actor: ActorContext, question: string): Promise<AskResponse> {
    const search = await this.hybridSearch(actor, question, { mode: "hybrid", limit: 5 });
    const citations = search.hits.map((h) => ({
      noteId: h.note.id,
      title: h.note.title,
      excerpt: h.snippet.replace(/<\/?mark>/g, "").slice(0, 220),
    }));

    if (citations.length === 0) {
      return {
        question,
        answer:
          "Não encontrei notas relacionadas a essa pergunta no seu Caderno. Tente outros termos ou crie uma nota nova.",
        mode: "extractive-fallback",
        ollamaAvailable: await this.checkHealth(),
        citations: [],
      };
    }

    if (!this.#cfg.enabled) {
      return this.buildExtractiveFallback(question, citations, false);
    }

    const contextBlock = search.hits
      .map(
        (h, i) =>
          `[${i + 1}] Título: ${h.note.title}\nTags: ${h.note.tags.join(", ") || "nenhuma"}\nConteúdo:\n${h.note.body.slice(0, 1400)}`,
      )
      .join("\n\n---\n\n");

    try {
      const res = await fetch(`${this.#cfg.url}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.#cfg.chatModel,
          stream: false,
          messages: [
            {
              role: "system",
              content:
                "Você é o assistente privado do Caderno. Responda em português de forma objetiva usando APENAS as notas fornecidas no contexto. Cite os títulos das notas entre [[colchetes]]. Se algo não estiver nas notas, diga claramente.",
            },
            {
              role: "user",
              content: `Contexto das minhas notas:\n\n${contextBlock}\n\nPergunta: ${question}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(Math.max(this.#cfg.timeoutMs, 15_000)),
      });

      if (!res.ok) {
        return this.buildExtractiveFallback(question, citations, false);
      }

      const data = (await res.json()) as { message?: { content?: string } };
      const answer = data.message?.content?.trim();
      if (!answer) {
        return this.buildExtractiveFallback(question, citations, false);
      }

      return {
        question,
        answer,
        mode: "ollama-rag",
        ollamaAvailable: true,
        model: this.#cfg.chatModel,
        citations,
      };
    } catch {
      return this.buildExtractiveFallback(question, citations, false);
    }
  }

  private buildExtractiveFallback(
    question: string,
    citations: Array<{ noteId: string; title: string; excerpt: string }>,
    ollamaAvailable: boolean,
  ): AskResponse {
    const summaryLines = citations.map((c) => `• **[[${c.title}]]**: ${c.excerpt}`);
    return {
      question,
      answer: `Ollama local indisponível no momento — exibindo os trechos mais relevantes encontrados via FTS5:\n\n${summaryLines.join("\n")}`,
      mode: "extractive-fallback",
      ollamaAvailable,
      citations,
    };
  }
}
