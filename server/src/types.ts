export type NoteSource = "manual" | "dita-voice" | "quick-capture" | "conflict-copy";
export type SharePermission = "read" | "write";
export type ShareResourceType = "note" | "notebook";
export type DeviceRole = "owner" | "friend";

export interface Notebook {
  id: string;
  slug: string;
  name: string;
  icon: string;
  color: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface TaskItem {
  id: string;
  noteId: string;
  noteTitle?: string;
  notebookId?: string;
  lineIndex: number;
  text: string;
  completed: boolean;
  dueDate: string | null;
  priority: "high" | "normal" | "low";
}

export interface NoteAttachment {
  id: string;
  noteId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
}

export interface NoteLinkRef {
  targetTitle: string;
  targetNoteId: string | null;
}

export interface BacklinkRef {
  sourceNoteId: string;
  sourceTitle: string;
  excerpt: string;
}

export interface Note {
  id: string;
  slug: string;
  title: string;
  body: string;
  notebookId: string;
  pinned: boolean;
  archived: boolean;
  color: string;
  source: NoteSource;
  filePath: string;
  version: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  updatedByDevice: string | null;
  conflictOf: string | null;
  tags: string[];
  links: NoteLinkRef[];
  backlinks?: BacklinkRef[];
  tasks: TaskItem[];
  attachments: NoteAttachment[];
}

export interface NoteShare {
  id: string;
  resourceType: ShareResourceType;
  resourceId: string;
  friendDeviceId: string;
  permission: SharePermission;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}

export interface SyncMutationInput {
  id?: string;
  op: "upsert" | "delete";
  noteId: string;
  baseVersion: number;
  title?: string;
  body?: string;
  notebookId?: string;
  pinned?: boolean;
  archived?: boolean;
  color?: string;
  tags?: string[];
  source?: NoteSource;
  clientUpdatedAt?: string;
}

export interface SyncMutationResult {
  noteId: string;
  status: "applied" | "conflict" | "forbidden" | "not_found";
  note?: Note;
  conflictCopy?: Note;
  reason?: string;
}

export interface SearchHit {
  note: Note;
  score: number;
  snippet: string;
  matchedBy: Array<"fts" | "semantic">;
}
