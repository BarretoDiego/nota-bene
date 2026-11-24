import type { Note, Notebook, PendingMutation } from "../types";

export interface LocalCache {
  notes: Note[];
  notebooks: Notebook[];
  outbox: PendingMutation[];
  cursor: number;
}

export interface DeltaPage {
  changes: Note[];
  cursor: number;
  notebooks: Notebook[];
  hasMore: boolean;
  visibleNoteIds?: string[];
}

export interface PushResult {
  noteId: string;
  status: "applied" | "conflict" | "forbidden" | "not_found";
  note?: Note;
  conflictCopy?: Note;
}

export function emptyCache(notebooks: Notebook[] = []): LocalCache {
  return { notes: [], notebooks, outbox: [], cursor: 0 };
}

export function enqueue(outbox: PendingMutation[], mutation: PendingMutation): PendingMutation[] {
  const previous = outbox.find((entry) => entry.noteId === mutation.noteId);
  return [...outbox.filter((entry) => entry.noteId !== mutation.noteId), {
    ...mutation,
    baseVersion: previous?.baseVersion ?? mutation.baseVersion,
  }];
}

export function applyDelta(cache: LocalCache, page: DeltaPage): LocalCache {
  const pending = new Set(cache.outbox.map(({ noteId }) => noteId));
  const permitted = page.visibleNoteIds ? new Set(page.visibleNoteIds) : undefined;
  const notes = new Map(cache.notes.filter(({ id }) =>
    !permitted || permitted.has(id) || pending.has(id)).map((note) => [note.id, note]));

  for (const note of page.changes) {
    if (pending.has(note.id)) continue;
    if (note.deletedAt || (permitted && !permitted.has(note.id))) notes.delete(note.id);
    else notes.set(note.id, note);
  }

  return { ...cache, notes: sortNotes(notes.values()), notebooks: page.notebooks, cursor: page.cursor };
}

export function applyPush(cache: LocalCache, sent: PendingMutation[], results: PushResult[]): LocalCache {
  const notes = new Map(cache.notes.map((note) => [note.id, note]));
  let outbox = cache.outbox;
  for (const [index, result] of results.entries()) {
    if (result.status !== "applied" && result.status !== "conflict") continue;
    const mutation = sent[index];
    if (!mutation || mutation.noteId !== result.noteId) continue;
    const pending = outbox.find((entry) => entry.noteId === mutation.noteId);
    if (pending?.id === mutation.id) {
      outbox = outbox.filter((entry) => entry.id !== mutation.id);
      if (result.note?.deletedAt) notes.delete(mutation.noteId);
      else if (result.note) notes.set(mutation.noteId, result.note);
    } else if (pending && result.status === "applied" && result.note) {
      const version = result.note.version;
      outbox = outbox.map((entry) => entry === pending ? { ...entry, baseVersion: version } : entry);
      const newer = notes.get(mutation.noteId);
      if (newer) notes.set(newer.id, { ...newer, version });
    }
    if (result.conflictCopy) notes.set(result.conflictCopy.id, result.conflictCopy);
  }
  return { ...cache, outbox, notes: sortNotes(notes.values()) };
}

function sortNotes(notes: Iterable<Note>): Note[] {
  return [...notes].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

export function upsertMutation(note: Note, id: string): PendingMutation {
  const { title, body, notebookId, pinned, archived, color, tags, source, updatedAt, version } = note;
  return { id, noteId: note.id, op: "upsert", baseVersion: version, title, body, notebookId, pinned, archived,
    color, tags, source, clientUpdatedAt: updatedAt };
}
