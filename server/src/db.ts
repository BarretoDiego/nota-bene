import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  extractMarkdownMetadata,
  normalizeTag,
  slugify,
  toggleTaskAtLine,
} from "./markdown.js";
import type {
  BacklinkRef,
  DeviceRole,
  Note,
  NoteAttachment,
  Notebook,
  NoteLinkRef,
  NoteShare,
  NoteSource,
  SharePermission,
  ShareResourceType,
  SyncMutationInput,
  SyncMutationResult,
  TaskItem,
} from "./types.js";
import { MarkdownVault } from "./vault.js";

export interface ActorContext {
  deviceId: string;
  deviceName: string;
  role: DeviceRole;
}

interface RawNoteRow {
  id: string;
  slug: string;
  title: string;
  body: string;
  notebook_id: string;
  pinned: number;
  archived: number;
  color: string;
  source: NoteSource;
  file_path: string;
  version: number;
  seq: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  updated_by_device: string | null;
  conflict_of: string | null;
}

export class CadernoStore {
  readonly db: DatabaseSync;
  readonly vault: MarkdownVault;
  readonly attachmentsDir: string;

  constructor(opts: { dbPath: string; vaultDir: string; attachmentsDir: string }) {
    mkdirSync(dirname(resolve(opts.dbPath)), { recursive: true });
    this.attachmentsDir = resolve(opts.attachmentsDir);
    mkdirSync(this.attachmentsDir, { recursive: true });
    this.vault = new MarkdownVault(opts.vaultDir);

    this.db = new DatabaseSync(opts.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.migrate();
    this.seedDefaultNotebooks();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notebooks (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        icon TEXT NOT NULL DEFAULT 'book',
        color TEXT NOT NULL DEFAULT 'amber',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      );

      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        notebook_id TEXT NOT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        color TEXT NOT NULL DEFAULT 'default',
        source TEXT NOT NULL DEFAULT 'manual',
        file_path TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        seq INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        updated_by_device TEXT,
        conflict_of TEXT,
        FOREIGN KEY (notebook_id) REFERENCES notebooks(id)
      );

      CREATE INDEX IF NOT EXISTS idx_notes_seq ON notes(seq);
      CREATE INDEX IF NOT EXISTS idx_notes_notebook ON notes(notebook_id);
      CREATE INDEX IF NOT EXISTS idx_notes_slug ON notes(slug);
      CREATE INDEX IF NOT EXISTS idx_notes_updated ON notes(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        note_id UNINDEXED,
        title,
        body,
        tags,
        tokenize='unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS note_tags (
        note_id TEXT NOT NULL,
        tag TEXT NOT NULL,
        PRIMARY KEY (note_id, tag),
        FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_note_tags_tag ON note_tags(tag);

      CREATE TABLE IF NOT EXISTS note_links (
        source_note_id TEXT NOT NULL,
        target_title TEXT NOT NULL,
        target_slug TEXT NOT NULL,
        target_note_id TEXT,
        PRIMARY KEY (source_note_id, target_slug),
        FOREIGN KEY (source_note_id) REFERENCES notes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_note_links_target_id ON note_links(target_note_id);
      CREATE INDEX IF NOT EXISTS idx_note_links_target_slug ON note_links(target_slug);

      CREATE TABLE IF NOT EXISTS note_tasks (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        line_index INTEGER NOT NULL,
        text TEXT NOT NULL,
        completed INTEGER NOT NULL DEFAULT 0,
        due_date TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_note_tasks_note ON note_tasks(note_id);
      CREATE INDEX IF NOT EXISTS idx_note_tasks_due ON note_tasks(due_date);

      CREATE TABLE IF NOT EXISTS note_attachments (
        id TEXT PRIMARY KEY,
        note_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        storage_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS note_embeddings (
        note_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS shares (
        id TEXT PRIMARY KEY,
        resource_type TEXT NOT NULL CHECK (resource_type IN ('note', 'notebook')),
        resource_id TEXT NOT NULL,
        friend_device_id TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'write')),
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_shares_friend ON shares(friend_device_id);
      CREATE INDEX IF NOT EXISTS idx_shares_resource ON shares(resource_type, resource_id);

      CREATE TABLE IF NOT EXISTS sync_receipts (
        device_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (device_id, mutation_id)
      );
    `);

    this.db.exec(`INSERT OR IGNORE INTO meta (key, value) VALUES ('seq', '0');`);
  }

  private seedDefaultNotebooks(): void {
    const now = new Date().toISOString();
    const defaults = [
      { id: "nb_inbox", slug: "caixa-de-entrada", name: "Caixa de Entrada", icon: "inbox", color: "amber" },
      { id: "nb_notes", slug: "notas", name: "Notas", icon: "file-text", color: "stone" },
      { id: "nb_projects", slug: "projetos", name: "Projetos", icon: "folder", color: "emerald" },
    ];
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO notebooks (id, slug, name, icon, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const nb of defaults) {
      stmt.run(nb.id, nb.slug, nb.name, nb.icon, nb.color, now, now);
    }
  }

  private nextSeq(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'seq'").get() as
      | { value: string }
      | undefined;
    const next = (row ? Number(row.value) : 0) + 1;
    this.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seq', ?)")
      .run(String(next));
    return next;
  }

  getCurrentSeq(): number {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = 'seq'").get() as
      | { value: string }
      | undefined;
    return row ? Number(row.value) : 0;
  }

  countActiveNotes(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) as c FROM notes WHERE deleted_at IS NULL")
      .get() as { c: number };
    return Number(row.c);
  }

  // ---------- Permissões (Owner vs Friend via Tailscale Sharing) ----------

  canReadNote(actor: ActorContext, noteId: string, notebookId: string): boolean {
    if (actor.role === "owner") return true;
    return this.getFriendPermission(actor.deviceId, noteId, notebookId) !== null;
  }

  canWriteNote(actor: ActorContext, noteId: string, notebookId: string): boolean {
    if (actor.role === "owner") return true;
    return this.getFriendPermission(actor.deviceId, noteId, notebookId) === "write";
  }

  private getFriendPermission(
    friendDeviceId: string,
    noteId: string,
    notebookId: string,
  ): SharePermission | null {
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT permission FROM shares
         WHERE friend_device_id = ?
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > ?)
           AND ((resource_type = 'note' AND resource_id = ?) OR (resource_type = 'notebook' AND resource_id = ?))`,
      )
      .all(friendDeviceId, now, noteId, notebookId) as Array<{ permission: SharePermission }>;

    if (rows.some((r) => r.permission === "write")) return "write";
    if (rows.some((r) => r.permission === "read")) return "read";
    return null;
  }

  // ---------- Cadernos (Notebooks) ----------

  listNotebooks(actor: ActorContext): Notebook[] {
    if (actor.role === "owner") {
      const rows = this.db
        .prepare("SELECT * FROM notebooks WHERE deleted_at IS NULL ORDER BY created_at ASC")
        .all() as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapNotebook(r));
    }
    const now = new Date().toISOString();
    const rows = this.db
      .prepare(
        `SELECT DISTINCT nb.* FROM notebooks nb
         WHERE nb.deleted_at IS NULL AND (
           nb.id IN (
             SELECT resource_id FROM shares
             WHERE friend_device_id = ? AND resource_type = 'notebook'
               AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
           )
           OR nb.id IN (
             SELECT n.notebook_id FROM notes n
             JOIN shares s ON s.resource_type = 'note' AND s.resource_id = n.id
             WHERE s.friend_device_id = ? AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > ?)
           )
         )
         ORDER BY nb.created_at ASC`,
      )
      .all(actor.deviceId, now, actor.deviceId, now) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapNotebook(r));
  }

  createNotebook(input: { name: string; icon?: string; color?: string }): Notebook {
    const name = input.name.trim();
    if (!name) throw new Error("Nome do caderno obrigatório");
    const baseSlug = slugify(name);
    let slug = baseSlug;
    let suffix = 2;
    while (this.db.prepare("SELECT 1 FROM notebooks WHERE slug = ?").get(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }
    const id = `nb_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO notebooks (id, slug, name, icon, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, slug, name, input.icon ?? "book", input.color ?? "stone", now, now);

    return {
      id,
      slug,
      name,
      icon: input.icon ?? "book",
      color: input.color ?? "stone",
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
  }

  getNotebook(idOrSlug: string): Notebook | null {
    const row = this.db
      .prepare("SELECT * FROM notebooks WHERE (id = ? OR slug = ?) AND deleted_at IS NULL")
      .get(idOrSlug, idOrSlug) as Record<string, unknown> | undefined;
    return row ? this.mapNotebook(row) : null;
  }

  private mapNotebook(r: Record<string, unknown>): Notebook {
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      icon: String(r.icon),
      color: String(r.color),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      deletedAt: r.deleted_at ? String(r.deleted_at) : null,
    };
  }

  // ---------- Notas (Markdown Local-First + SQLite FTS5) ----------

  createNote(
    actor: ActorContext,
    input: {
      id?: string;
      title: string;
      body: string;
      notebookId?: string;
      pinned?: boolean;
      archived?: boolean;
      color?: string;
      tags?: string[];
      source?: NoteSource;
      conflictOf?: string | null;
    },
  ): Note {
    const nb = this.getNotebook(input.notebookId ?? "nb_inbox") ?? this.getNotebook("nb_inbox")!;
    if (actor.role === "friend" && !this.canWriteNote(actor, "__new__", nb.id)) {
      throw new Error("forbidden");
    }

    const id = input.id ?? `note_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const title = input.title.trim() || "Sem título";
    const body = input.body ?? "";
    const slug = slugify(title);
    const now = new Date().toISOString();
    const seq = this.nextSeq();
    const meta = extractMarkdownMetadata(body, input.tags ?? []);

    const filePath = this.vault.writeNoteFile(
      {
        id,
        title,
        notebook: nb.slug,
        pinned: Boolean(input.pinned),
        archived: Boolean(input.archived),
        color: input.color ?? "default",
        source: input.source ?? "manual",
        tags: meta.tags,
        version: 1,
        createdAt: now,
        updatedAt: now,
        conflictOf: input.conflictOf ?? null,
      },
      body,
    );

    this.db
      .prepare(
        `INSERT INTO notes (
          id, slug, title, body, notebook_id, pinned, archived, color, source,
          file_path, version, seq, created_at, updated_at, deleted_at, updated_by_device, conflict_of
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        id,
        slug,
        title,
        body,
        nb.id,
        input.pinned ? 1 : 0,
        input.archived ? 1 : 0,
        input.color ?? "default",
        input.source ?? "manual",
        filePath,
        1,
        seq,
        now,
        now,
        actor.deviceId,
        input.conflictOf ?? null,
      );

    this.reindexNoteDerivedData(id, title, slug, body, meta.tags, meta.links, meta.tasks);
    return this.getNoteById(actor, id, true)!;
  }

  updateNote(
    actor: ActorContext,
    noteId: string,
    patch: {
      title?: string;
      body?: string;
      notebookId?: string;
      pinned?: boolean;
      archived?: boolean;
      color?: string;
      tags?: string[];
      baseVersion?: number;
    },
  ): { status: "ok"; note: Note } | { status: "conflict"; note: Note; conflictCopy: Note } | { status: "not_found" } | { status: "forbidden" } {
    const existing = this.getRawNote(noteId);
    if (!existing) return { status: "not_found" };
    if (!this.canWriteNote(actor, existing.id, existing.notebook_id)) {
      return { status: "forbidden" };
    }

    const targetNb = this.getNotebook(patch.notebookId ?? existing.notebook_id);
    if (!targetNb) return { status: "not_found" };
    if (targetNb.id !== existing.notebook_id && !this.canWriteNote(actor, "__new__", targetNb.id)) {
      return { status: "forbidden" };
    }

    if (existing.deleted_at && patch.baseVersion === undefined) return { status: "not_found" };
    if (existing.deleted_at || (patch.baseVersion !== undefined && patch.baseVersion !== existing.version)) {
      const title = `${(patch.title ?? existing.title).trim()} (Conflito — ${actor.deviceName})`;
      const conflictCopy = this.createNote({ ...actor, role: "owner" }, {
        title,
        body: patch.body ?? existing.body,
        notebookId: targetNb.id,
        color: "rose",
        tags: [...new Set([...(patch.tags ?? this.getTagsForNote(existing.id)), "conflito"])],
        source: "conflict-copy",
        conflictOf: existing.id,
      });
      if (actor.role === "friend" && !this.canReadNote(actor, conflictCopy.id, targetNb.id)) {
        const writeShares = this.listShares().filter((share) =>
          share.friendDeviceId === actor.deviceId && share.resourceType === "note" &&
          share.resourceId === existing.id && share.permission === "write" &&
          (!share.expiresAt || share.expiresAt > new Date().toISOString()));
        const expiresAt = writeShares.some((share) => !share.expiresAt) ? null :
          writeShares.flatMap((share) => share.expiresAt ?? []).sort().at(-1);
        this.createShare({ resourceType: "note", resourceId: conflictCopy.id,
          friendDeviceId: actor.deviceId, permission: "write", expiresAt });
      }
      return {
        status: "conflict",
        note: this.hydrateNote(existing, true, actor),
        conflictCopy: this.getNoteById(actor, conflictCopy.id)!,
      };
    }

    const title = (patch.title !== undefined ? patch.title : existing.title).trim() || "Sem título";
    const body = patch.body !== undefined ? patch.body : existing.body;
    const pinned = patch.pinned !== undefined ? patch.pinned : Boolean(existing.pinned);
    const archived = patch.archived !== undefined ? patch.archived : Boolean(existing.archived);
    const color = patch.color !== undefined ? patch.color : existing.color;
    const slug = slugify(title);
    const now = new Date().toISOString();
    const version = existing.version + 1;
    const seq = this.nextSeq();
    const extraTags = patch.tags !== undefined ? patch.tags : this.getTagsForNote(existing.id);
    const meta = extractMarkdownMetadata(body, extraTags);

    const filePath = this.vault.writeNoteFile(
      {
        id: existing.id,
        title,
        notebook: targetNb.slug,
        pinned,
        archived,
        color,
        source: existing.source,
        tags: meta.tags,
        version,
        createdAt: existing.created_at,
        updatedAt: now,
        conflictOf: existing.conflict_of,
      },
      body,
      existing.file_path,
    );

    this.db
      .prepare(
        `UPDATE notes
         SET slug = ?, title = ?, body = ?, notebook_id = ?, pinned = ?, archived = ?,
             color = ?, file_path = ?, version = ?, seq = ?, updated_at = ?, updated_by_device = ?
         WHERE id = ?`,
      )
      .run(
        slug,
        title,
        body,
        targetNb.id,
        pinned ? 1 : 0,
        archived ? 1 : 0,
        color,
        filePath,
        version,
        seq,
        now,
        actor.deviceId,
        existing.id,
      );

    this.reindexNoteDerivedData(existing.id, title, slug, body, meta.tags, meta.links, meta.tasks);
    return { status: "ok", note: this.getNoteById(actor, existing.id, true)! };
  }

  deleteNote(
    actor: ActorContext,
    noteId: string,
    baseVersion?: number,
  ): { status: "ok"; note: Note } | { status: "conflict"; note: Note } | { status: "not_found" } | { status: "forbidden" } {
    const existing = this.getRawNote(noteId);
    if (!existing) return { status: "not_found" };
    if (!this.canWriteNote(actor, existing.id, existing.notebook_id)) {
      return { status: "forbidden" };
    }
    if (baseVersion !== undefined && baseVersion !== existing.version) {
      return { status: "conflict", note: this.hydrateNote(existing, false) };
    }

    const now = new Date().toISOString();
    const seq = this.nextSeq();
    const version = existing.version + 1;

    this.vault.deleteNoteFile(existing.file_path);

    this.db
      .prepare(
        `UPDATE notes SET deleted_at = ?, version = ?, seq = ?, updated_at = ?, updated_by_device = ? WHERE id = ?`,
      )
      .run(now, version, seq, now, actor.deviceId, noteId);

    this.db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(noteId);
    this.db.prepare("DELETE FROM note_tasks WHERE note_id = ?").run(noteId);
    this.db.prepare("DELETE FROM note_links WHERE source_note_id = ?").run(noteId);
    this.db.prepare("UPDATE note_links SET target_note_id = NULL WHERE target_note_id = ?").run(noteId);

    return { status: "ok", note: this.hydrateNote(this.getRawNote(noteId)!, false) };
  }

  toggleNoteTask(
    actor: ActorContext,
    noteId: string,
    lineIndex: number,
    completed?: boolean,
  ): { status: "ok"; note: Note } | { status: "not_found" } | { status: "forbidden" } {
    const existing = this.getRawNote(noteId);
    if (!existing || existing.deleted_at) return { status: "not_found" };
    if (!this.canWriteNote(actor, existing.id, existing.notebook_id)) {
      return { status: "forbidden" };
    }

    const updatedBody = toggleTaskAtLine(existing.body, lineIndex, completed);
    if (updatedBody === existing.body) {
      return { status: "ok", note: this.hydrateNote(existing, true, actor) };
    }
    const res = this.updateNote(actor, noteId, { body: updatedBody });
    if (res.status === "ok") return { status: "ok", note: res.note };
    return { status: "not_found" };
  }

  getNoteById(actor: ActorContext, noteId: string, includeBacklinks = true): Note | null {
    const raw = this.getRawNote(noteId);
    if (!raw || raw.deleted_at) return null;
    if (!this.canReadNote(actor, raw.id, raw.notebook_id)) return null;
    return this.hydrateNote(raw, includeBacklinks, actor);
  }

  listNotes(
    actor: ActorContext,
    filter: {
      notebookId?: string;
      tag?: string;
      archived?: boolean;
      pinned?: boolean;
      includeDeleted?: boolean;
    } = {},
  ): Note[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (!filter.includeDeleted) {
      clauses.push("n.deleted_at IS NULL");
    }
    if (filter.notebookId) {
      clauses.push("n.notebook_id = ?");
      params.push(filter.notebookId);
    }
    if (filter.archived !== undefined) {
      clauses.push("n.archived = ?");
      params.push(filter.archived ? 1 : 0);
    }
    if (filter.pinned !== undefined) {
      clauses.push("n.pinned = ?");
      params.push(filter.pinned ? 1 : 0);
    }
    if (filter.tag) {
      clauses.push("EXISTS (SELECT 1 FROM note_tags t WHERE t.note_id = n.id AND t.tag = ?)");
      params.push(normalizeTag(filter.tag));
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT n.* FROM notes n ${where} ORDER BY n.pinned DESC, n.updated_at DESC`,
      )
      .all(...params) as unknown as RawNoteRow[];

    return rows
      .filter((r) => this.canReadNote(actor, r.id, r.notebook_id))
      .map((r) => this.hydrateNote(r, false, actor));
  }

  listTags(actor: ActorContext): Array<{ tag: string; count: number }> {
    const notes = this.listNotes(actor, { archived: false });
    const counts = new Map<string, number>();
    for (const n of notes) {
      for (const t of n.tags) {
        counts.set(t, (counts.get(t) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }

  listTasks(
    actor: ActorContext,
    filter: { completed?: boolean; due?: "today" | "overdue" | "upcoming" | "all" } = {},
  ): TaskItem[] {
    const today = new Date().toISOString().slice(0, 10);
    const clauses = ["n.deleted_at IS NULL", "n.archived = 0"];
    const params: Array<string | number> = [];

    if (filter.completed !== undefined) {
      clauses.push("t.completed = ?");
      params.push(filter.completed ? 1 : 0);
    }
    if (filter.due === "today") {
      clauses.push("t.due_date = ?");
      params.push(today);
    } else if (filter.due === "overdue") {
      clauses.push("t.due_date IS NOT NULL AND t.due_date < ? AND t.completed = 0");
      params.push(today);
    } else if (filter.due === "upcoming") {
      clauses.push("t.due_date IS NOT NULL AND t.due_date >= ?");
      params.push(today);
    }

    const rows = this.db
      .prepare(
        `SELECT t.*, n.title as note_title, n.notebook_id
         FROM note_tasks t
         JOIN notes n ON n.id = t.note_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY t.completed ASC, (t.due_date IS NULL) ASC, t.due_date ASC, t.line_index ASC`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows
      .filter((r) => this.canReadNote(actor, String(r.note_id), String(r.notebook_id)))
      .map((r) => ({
        id: String(r.id),
        noteId: String(r.note_id),
        noteTitle: String(r.note_title),
        notebookId: String(r.notebook_id),
        lineIndex: Number(r.line_index),
        text: String(r.text),
        completed: Boolean(r.completed),
        dueDate: r.due_date ? String(r.due_date) : null,
        priority: String(r.priority) as "high" | "normal" | "low",
      }));
  }

  getAllActiveNoteTitles(actor: ActorContext): Array<{ id: string; title: string; slug: string }> {
    const rows = this.db
      .prepare("SELECT id, title, slug, notebook_id FROM notes WHERE deleted_at IS NULL")
      .all() as Array<{ id: string; title: string; slug: string; notebook_id: string }>;
    return rows
      .filter((r) => this.canReadNote(actor, r.id, r.notebook_id))
      .map(({ id, title, slug }) => ({ id, title, slug }));
  }

  // ---------- Sync Delta & Resolução de Conflitos ----------

  getChangesSince(
    actor: ActorContext,
    sinceSeq: number,
    limit = 200,
  ): { cursor: number; hasMore: boolean; changes: Note[]; notebooks: Notebook[]; visibleNoteIds?: string[] } {
    const safeLimit = Math.min(Math.max(1, limit), 500);
    const rows = this.db
      .prepare("SELECT * FROM notes WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(sinceSeq, safeLimit + 1) as unknown as RawNoteRow[];

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const visible = slice
      .filter((r) => this.canReadNote(actor, r.id, r.notebook_id))
      .map((r) => this.hydrateNote(r, false, actor));

    const cursor = slice.length > 0 ? slice[slice.length - 1].seq : Math.max(sinceSeq, this.getCurrentSeq());

    return {
      cursor,
      hasMore,
      changes: visible,
      notebooks: this.listNotebooks(actor),
      ...(actor.role === "friend" ? {
        visibleNoteIds: this.getAllActiveNoteTitles(actor).map(({ id }) => id),
      } : {}),
    };
  }

  pushMutations(actor: ActorContext, mutations: SyncMutationInput[]): {
    cursor: number;
    results: SyncMutationResult[];
  } {
    const lookup = this.db.prepare("SELECT result FROM sync_receipts WHERE device_id = ? AND mutation_id = ?");
    const remember = this.db.prepare("INSERT INTO sync_receipts VALUES (?, ?, ?)");
    const results = mutations.map((mutation) => {
      const receipt = mutation.id && lookup.get(actor.deviceId, mutation.id) as { result: string } | undefined;
      if (receipt) {
        const result = JSON.parse(receipt.result) as SyncMutationResult;
        if (actor.role === "friend" && [result.note, result.conflictCopy].some((note) => {
          if (!note) return false;
          const current = this.getRawNote(note.id);
          return !current || !this.canReadNote(actor, note.id, current.notebook_id);
        })) return { noteId: mutation.noteId, status: "forbidden" as const };
        return result;
      }
      const result = this.applyMutation(actor, mutation);
      if (mutation.id && (result.status === "applied" || result.status === "conflict")) {
        remember.run(actor.deviceId, mutation.id, JSON.stringify(result));
      }
      return result;
    });
    return { cursor: this.getCurrentSeq(), results };
  }

  private applyMutation(actor: ActorContext, m: SyncMutationInput): SyncMutationResult {
    const noteId = m.noteId;
    if (m.op === "delete") {
      const res = this.deleteNote(actor, noteId, m.baseVersion);
      if (res.status === "ok") return { noteId, status: "applied", note: res.note };
      if (res.status === "not_found" && m.baseVersion === 0) return { noteId, status: "applied" };
      if (res.status === "conflict") {
        return { noteId, status: "conflict", note: res.note, reason: "version_mismatch_on_delete" };
      }
      return { noteId, status: res.status };
    }
    const existing = this.getRawNote(noteId);
    if (!existing) {
      if (m.baseVersion !== 0) return { noteId, status: "not_found" };
      const notebook = this.getNotebook(m.notebookId ?? "nb_inbox");
      if (!notebook) return { noteId, status: "not_found" };
      if (!this.canWriteNote(actor, "__new__", notebook.id)) return { noteId, status: "forbidden" };
      const note = this.createNote(actor, { ...m, id: noteId, title: m.title ?? "Sem título", body: m.body ?? "" });
      return { noteId, status: "applied", note };
    }
    const res = this.updateNote(actor, noteId, m);
    if (res.status === "ok") return { noteId, status: "applied", note: res.note };
    if (res.status === "conflict") {
      return { noteId, ...res, reason: "base_version_mismatch_preserved_copy" };
    }
    return { noteId, status: res.status };
  }

  // ---------- Busca FTS5 ----------

  searchFts(
    actor: ActorContext,
    query: string,
    opts: { notebookId?: string; tag?: string; limit?: number } = {},
  ): Array<{ note: Note; bm25Score: number; snippet: string }> {
    const clean = query.trim();
    const limit = Math.min(Math.max(1, opts.limit ?? 30), 100);
    if (!clean) {
      const notes = this.listNotes(actor, {
        notebookId: opts.notebookId,
        tag: opts.tag,
        archived: false,
      }).slice(0, limit);
      return notes.map((note) => ({
        note,
        bm25Score: 0,
        snippet: note.body.slice(0, 180),
      }));
    }

    // Constrói expressão FTS5 segura com prefixo por termo (evita erro de sintaxe com caracteres especiais)
    const tokens = clean
      .replace(/[^\p{L}\p{N}_-]+/gu, " ")
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 1);

    if (tokens.length === 0) return [];

    const runFtsQuery = (ftsExpr: string) => {
      const clauses = ["notes_fts MATCH ?", "n.deleted_at IS NULL"];
      const params: Array<string | number> = [ftsExpr];

      if (opts.notebookId) {
        clauses.push("n.notebook_id = ?");
        params.push(opts.notebookId);
      }
      if (opts.tag) {
        clauses.push("EXISTS (SELECT 1 FROM note_tags t WHERE t.note_id = n.id AND t.tag = ?)");
        params.push(normalizeTag(opts.tag));
      }

      return this.db
        .prepare(
          `SELECT n.*, bm25(notes_fts, 4.0, 1.5, 2.0) AS rank,
                  snippet(notes_fts, 2, '<mark>', '</mark>', '…', 24) AS snip
           FROM notes_fts
           JOIN notes n ON n.id = notes_fts.note_id
           WHERE ${clauses.join(" AND ")}
           ORDER BY rank ASC
           LIMIT ?`,
        )
        .all(...params, limit) as unknown as Array<RawNoteRow & { rank: number; snip: string }>;
    };

    const strictExpr = tokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" ");
    let rows = runFtsQuery(strictExpr);

    // Fallback para perguntas em linguagem natural (ex.: "O que preciso fazer sobre firewall?")
    if (rows.length === 0 && tokens.length > 1) {
      const STOP_WORDS = new Set([
        "o", "a", "os", "as", "um", "uma", "de", "do", "da", "dos", "das", "em", "no", "na",
        "por", "para", "com", "sem", "sobre", "que", "qual", "quais", "como", "onde", "quando",
        "e", "ou", "se", "eu", "meu", "minha", "meus", "minhas", "preciso", "fazer", "esta",
        "the", "is", "are", "what", "how", "about", "my", "to", "for", "of", "in", "on", "and",
      ]);
      const keywords = tokens.filter((t) => t.length >= 2 && !STOP_WORDS.has(t.toLowerCase()));
      const fallbackTokens = keywords.length > 0 ? keywords : tokens;
      const relaxedExpr = fallbackTokens.map((t) => `"${t.replace(/"/g, "")}"*`).join(" OR ");
      rows = runFtsQuery(relaxedExpr);
    }

    return rows
      .filter((r) => this.canReadNote(actor, r.id, r.notebook_id))
      .map((r) => ({
        note: this.hydrateNote(r, false, actor),
        bm25Score: Number(r.rank),
        snippet: r.snip || r.body.slice(0, 180),
      }));
  }

  // ---------- Anexos ----------

  addAttachment(
    actor: ActorContext,
    noteId: string,
    input: { filename: string; mimeType: string; content: Buffer },
  ): NoteAttachment | null {
    const raw = this.getRawNote(noteId);
    if (!raw || raw.deleted_at) return null;
    if (!this.canWriteNote(actor, raw.id, raw.notebook_id)) {
      throw new Error("forbidden");
    }

    const id = `att_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const sha256 = createHash("sha256").update(input.content).digest("hex");
    const safeName = input.filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100) || "anexo.bin";
    const storagePath = `${id}--${safeName}`;
    writeFileSync(join(this.attachmentsDir, storagePath), input.content);

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO note_attachments (id, note_id, filename, mime_type, size_bytes, sha256, storage_path, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, noteId, safeName, input.mimeType || "application/octet-stream", input.content.length, sha256, storagePath, now);

    return {
      id,
      noteId,
      filename: safeName,
      mimeType: input.mimeType || "application/octet-stream",
      sizeBytes: input.content.length,
      sha256,
      createdAt: now,
    };
  }

  getAttachmentContent(
    actor: ActorContext,
    attachmentId: string,
  ): { meta: NoteAttachment; buffer: Buffer } | null {
    const row = this.db
      .prepare("SELECT * FROM note_attachments WHERE id = ?")
      .get(attachmentId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const rawNote = this.getRawNote(String(row.note_id));
    if (!rawNote || rawNote.deleted_at) return null;
    if (!this.canReadNote(actor, rawNote.id, rawNote.notebook_id)) return null;

    const fullPath = join(this.attachmentsDir, String(row.storage_path));
    if (!existsSync(fullPath)) return null;
    return {
      meta: {
        id: String(row.id),
        noteId: String(row.note_id),
        filename: String(row.filename),
        mimeType: String(row.mime_type),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        createdAt: String(row.created_at),
      },
      buffer: readFileSync(fullPath),
    };
  }

  deleteAttachment(actor: ActorContext, attachmentId: string): boolean {
    const row = this.db
      .prepare("SELECT * FROM note_attachments WHERE id = ?")
      .get(attachmentId) as Record<string, unknown> | undefined;
    if (!row) return false;
    const rawNote = this.getRawNote(String(row.note_id));
    if (!rawNote || !this.canWriteNote(actor, rawNote.id, rawNote.notebook_id)) return false;

    const fullPath = join(this.attachmentsDir, String(row.storage_path));
    if (existsSync(fullPath)) unlinkSync(fullPath);
    this.db.prepare("DELETE FROM note_attachments WHERE id = ?").run(attachmentId);
    return true;
  }

  // ---------- Compartilhamento com Amigos ----------

  createShare(input: {
    resourceType: ShareResourceType;
    resourceId: string;
    friendDeviceId: string;
    permission: SharePermission;
    expiresAt?: string | null;
  }): NoteShare {
    const id = `shr_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO shares (id, resource_type, resource_id, friend_device_id, permission, created_at, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        id,
        input.resourceType,
        input.resourceId,
        input.friendDeviceId,
        input.permission,
        now,
        input.expiresAt ?? null,
      );

    const notes = this.db.prepare(
      input.resourceType === "note" ? "SELECT id FROM notes WHERE id = ? AND deleted_at IS NULL" :
        "SELECT id FROM notes WHERE notebook_id = ? AND deleted_at IS NULL",
    ).all(input.resourceId) as Array<{ id: string }>;
    const updateSeq = this.db.prepare("UPDATE notes SET seq = ? WHERE id = ?");
    for (const note of notes) updateSeq.run(this.nextSeq(), note.id);

    return {
      id,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      friendDeviceId: input.friendDeviceId,
      permission: input.permission,
      createdAt: now,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
    };
  }

  listShares(): NoteShare[] {
    const rows = this.db
      .prepare("SELECT * FROM shares WHERE revoked_at IS NULL ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      resourceType: String(r.resource_type) as ShareResourceType,
      resourceId: String(r.resource_id),
      friendDeviceId: String(r.friend_device_id),
      permission: String(r.permission) as SharePermission,
      createdAt: String(r.created_at),
      expiresAt: r.expires_at ? String(r.expires_at) : null,
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
    }));
  }

  revokeShare(shareId: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare("UPDATE shares SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(now, shareId);
    return Number(res.changes) > 0;
  }

  // ---------- Embeddings Cache (Ollama) ----------

  getCachedEmbedding(noteId: string, model: string, contentHash: string): number[] | null {
    const row = this.db
      .prepare(
        "SELECT vector_json FROM note_embeddings WHERE note_id = ? AND model = ? AND content_hash = ?",
      )
      .get(noteId, model, contentHash) as { vector_json: string } | undefined;
    if (!row) return null;
    try {
      const vec = JSON.parse(row.vector_json);
      return Array.isArray(vec) ? (vec as number[]) : null;
    } catch {
      return null;
    }
  }

  saveEmbedding(noteId: string, model: string, contentHash: string, vector: number[]): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO note_embeddings (note_id, model, content_hash, vector_json, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(noteId, model, contentHash, JSON.stringify(vector), now);
  }

  // ---------- Reindexação a partir do Vault Markdown em disco ----------

  reindexFromVault(actor: ActorContext): { imported: number; updated: number } {
    const files = this.vault.scanAllFiles();
    let imported = 0;
    let updated = 0;

    for (const file of files) {
      const fm = file.frontmatter;
      const nb =
        this.getNotebook(fm.notebook ?? file.notebookSlug) ??
        this.createNotebook({ name: fm.notebook ?? file.notebookSlug });

      const existing = fm.id ? this.getRawNote(fm.id) : null;
      if (!existing) {
        this.createNote(actor, {
          id: fm.id,
          title: fm.title ?? file.relPath.replace(/\.md$/, ""),
          body: file.body,
          notebookId: nb.id,
          pinned: fm.pinned,
          archived: fm.archived,
          color: fm.color,
          tags: fm.tags,
          source: fm.source ?? "manual",
        });
        imported++;
      } else if (existing.body !== file.body || (fm.title && existing.title !== fm.title)) {
        this.updateNote(actor, existing.id, {
          title: fm.title ?? existing.title,
          body: file.body,
          notebookId: nb.id,
          tags: fm.tags,
        });
        updated++;
      }
    }

    return { imported, updated };
  }

  // ---------- Helpers Internos ----------

  private getRawNote(noteId: string): RawNoteRow | null {
    const row = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId) as
      | RawNoteRow
      | undefined;
    return row ?? null;
  }

  private getTagsForNote(noteId: string): string[] {
    const rows = this.db
      .prepare("SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag ASC")
      .all(noteId) as Array<{ tag: string }>;
    return rows.map((r) => r.tag);
  }

  private reindexNoteDerivedData(
    noteId: string,
    title: string,
    slug: string,
    body: string,
    tags: string[],
    links: string[],
    tasks: Array<{
      lineIndex: number;
      text: string;
      completed: boolean;
      dueDate: string | null;
      priority: "high" | "normal" | "low";
    }>,
  ): void {
    // 1. FTS5
    this.db.prepare("DELETE FROM notes_fts WHERE note_id = ?").run(noteId);
    this.db
      .prepare("INSERT INTO notes_fts (note_id, title, body, tags) VALUES (?, ?, ?, ?)")
      .run(noteId, title, body, tags.join(" "));

    // 2. Tags
    this.db.prepare("DELETE FROM note_tags WHERE note_id = ?").run(noteId);
    const insTag = this.db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?, ?)");
    for (const tag of tags) {
      insTag.run(noteId, tag);
    }

    // 3. Links de saída + resolução de backlinks existentes que apontavam para este título/slug
    this.db.prepare("DELETE FROM note_links WHERE source_note_id = ?").run(noteId);
    const findTarget = this.db.prepare(
      "SELECT id FROM notes WHERE deleted_at IS NULL AND (slug = ? OR lower(title) = lower(?)) LIMIT 1",
    );
    const insLink = this.db.prepare(
      `INSERT OR REPLACE INTO note_links (source_note_id, target_title, target_slug, target_note_id)
       VALUES (?, ?, ?, ?)`,
    );
    for (const targetTitle of links) {
      const targetSlug = slugify(targetTitle);
      const target = findTarget.get(targetSlug, targetTitle) as { id: string } | undefined;
      insLink.run(noteId, targetTitle, targetSlug, target?.id ?? null);
    }
    // Atualiza links de outras notas que citam esta nota
    this.db
      .prepare(
        "UPDATE note_links SET target_note_id = ? WHERE target_slug = ? OR lower(target_title) = lower(?)",
      )
      .run(noteId, slug, title);

    // 4. Tarefas / checklists
    this.db.prepare("DELETE FROM note_tasks WHERE note_id = ?").run(noteId);
    const insTask = this.db.prepare(
      `INSERT INTO note_tasks (id, note_id, line_index, text, completed, due_date, priority)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const t of tasks) {
      insTask.run(
        `${noteId}:${t.lineIndex}`,
        noteId,
        t.lineIndex,
        t.text,
        t.completed ? 1 : 0,
        t.dueDate,
        t.priority,
      );
    }
  }

  private hydrateNote(raw: RawNoteRow, includeBacklinks: boolean, actor?: ActorContext): Note {
    const tags = this.getTagsForNote(raw.id);

    const linkRows = this.db
      .prepare("SELECT target_title, target_note_id FROM note_links WHERE source_note_id = ?")
      .all(raw.id) as Array<{ target_title: string; target_note_id: string | null }>;
    const links: NoteLinkRef[] = linkRows.map((link) => {
      const target = actor?.role === "friend" && link.target_note_id ? this.getRawNote(link.target_note_id) : null;
      const hiddenTarget = target && !this.canReadNote(actor!, target.id, target.notebook_id);
      return { targetTitle: link.target_title, targetNoteId: hiddenTarget ? null : link.target_note_id };
    });

    let backlinks: BacklinkRef[] | undefined;
    if (includeBacklinks) {
      const blRows = this.db
        .prepare(
          `SELECT n.id, n.title, n.body, n.notebook_id
           FROM note_links l
           JOIN notes n ON n.id = l.source_note_id
           WHERE (l.target_note_id = ? OR l.target_slug = ?)
             AND n.deleted_at IS NULL
             AND n.id != ?
           ORDER BY n.updated_at DESC`,
        )
        .all(raw.id, raw.slug, raw.id) as Array<{ id: string; title: string; body: string; notebook_id: string }>;
      backlinks = blRows.filter((row) => !actor || this.canReadNote(actor, row.id, row.notebook_id)).map((b) => ({
        sourceNoteId: b.id,
        sourceTitle: b.title,
        excerpt: b.body.slice(0, 140).replace(/\s+/g, " ").trim(),
      }));
    }

    const taskRows = this.db
      .prepare("SELECT * FROM note_tasks WHERE note_id = ? ORDER BY line_index ASC")
      .all(raw.id) as Array<Record<string, unknown>>;
    const tasks: TaskItem[] = taskRows.map((t) => ({
      id: String(t.id),
      noteId: raw.id,
      noteTitle: raw.title,
      notebookId: raw.notebook_id,
      lineIndex: Number(t.line_index),
      text: String(t.text),
      completed: Boolean(t.completed),
      dueDate: t.due_date ? String(t.due_date) : null,
      priority: String(t.priority) as "high" | "normal" | "low",
    }));

    const attRows = this.db
      .prepare("SELECT * FROM note_attachments WHERE note_id = ? ORDER BY created_at DESC")
      .all(raw.id) as Array<Record<string, unknown>>;
    const attachments: NoteAttachment[] = attRows.map((a) => ({
      id: String(a.id),
      noteId: raw.id,
      filename: String(a.filename),
      mimeType: String(a.mime_type),
      sizeBytes: Number(a.size_bytes),
      sha256: String(a.sha256),
      createdAt: String(a.created_at),
    }));

    return {
      id: raw.id,
      slug: raw.slug,
      title: raw.title,
      body: raw.body,
      notebookId: raw.notebook_id,
      pinned: Boolean(raw.pinned),
      archived: Boolean(raw.archived),
      color: raw.color,
      source: raw.source,
      filePath: raw.file_path,
      version: raw.version,
      seq: raw.seq,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      deletedAt: raw.deleted_at,
      updatedByDevice: raw.updated_by_device,
      conflictOf: raw.conflict_of,
      tags,
      links,
      ...(includeBacklinks ? { backlinks } : {}),
      tasks,
      attachments,
    };
  }
}
