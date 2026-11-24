export type NoteSource = "manual" | "dita-voice" | "quick-capture" | "conflict-copy";
export type ViewMode = "quick" | "editor" | "tasks" | "search";
export type ThemeMode = "paper" | "ink";

export interface Notebook {
  id: string;
  slug: string;
  name: string;
  icon: string;
  color: string;
  createdAt: string;
  updatedAt: string;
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

export interface NoteLinkRef {
  targetTitle: string;
  targetNoteId: string | null;
}

export interface BacklinkRef {
  sourceNoteId: string;
  sourceTitle: string;
  excerpt: string;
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
  filePath?: string;
  version: number;
  seq: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  conflictOf: string | null;
  tags: string[];
  links: NoteLinkRef[];
  backlinks?: BacklinkRef[];
  tasks: TaskItem[];
  attachments: NoteAttachment[];
}

export interface PendingMutation {
  id: string;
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
  clientUpdatedAt: string;
}

export interface ConnectionSession {
  mode: "demo" | "server";
  serverUrl: string;
  serverName: string;
  token: string;
  deviceId: string;
  role: "owner" | "friend";
}

export interface SearchHit {
  note: Note;
  score: number;
  snippet: string;
  matchedBy: Array<"fts" | "semantic">;
}

export interface AskResponse {
  question: string;
  answer: string;
  mode: "ollama-rag" | "extractive-fallback";
  ollamaAvailable: boolean;
  model?: string;
  citations: Array<{ noteId: string; title: string; excerpt: string }>;
}

export interface PendingPairClaim {
  requestId: string;
  device: string;
  platform?: string;
  code: string;
  formattedCode: string;
  createdAt: string;
  expiresAt: string;
}

export interface PairedDevice {
  id: string;
  name: string;
  platform?: string;
  role: "owner" | "friend";
  createdAt: string;
  lastSeenAt?: string;
}

export interface NoteShare {
  id: string;
  resourceType: "note" | "notebook";
  resourceId: string;
  friendDeviceId: string;
  permission: "read" | "write";
  createdAt: string;
}
