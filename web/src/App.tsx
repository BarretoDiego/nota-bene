import {
  AlertTriangle,
  Archive,
  BookOpen,
  CheckSquare,
  FileText,
  FolderPlus,
  Info,
  LayoutGrid,
  Link2,
  Menu,
  Mic,
  Moon,
  Paperclip,
  Pin,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Send,
  Share2,
  Sparkles,
  Sun,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AboutAndPairingModal } from "./components/AboutAndPairingModal";
import { MarkdownPreview } from "./components/MarkdownPreview";
import { PairingOnboarding } from "./components/PairingOnboarding";
import { desktopShell, unpairDesktop } from "./lib/desktopShell";
import { extractLocalMetadata, slugify, toggleMarkdownTaskLine } from "./lib/markdown";
import {
  buildLocalCapturedNote,
  CadernoApiClient,
  loadLocalCache,
  loadStoredSession,
  localSearchNotes,
  saveLocalCache,
  saveStoredSession,
} from "./lib/syncClient";
import { applyDelta, applyPush, emptyCache, enqueue, type LocalCache } from "./lib/offline";
import type {
  AskResponse,
  ConnectionSession,
  Note,
  Notebook,
  PendingMutation,
  SearchHit,
  ThemeMode,
  ViewMode,
} from "./types";

const NOTE_COLORS = ["default", "amber", "emerald", "sky", "rose"] as const;

export function App() {
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem("caderno.theme.v1");
    return saved === "ink" ? "ink" : "paper";
  });

  const [session, setSession] = useState<ConnectionSession | null>(() => {
    const stored = loadStoredSession();
    if (stored) return stored;
    if (import.meta.env.VITE_DEMO_MODE === "1") {
      return {
        mode: "demo",
        serverUrl: "",
        serverName: "Modo Demonstração",
        token: "",
        deviceId: "demo_web",
        role: "owner",
      };
    }
    return null;
  });

  const [cache, setCache] = useState(() => session ? loadLocalCache(session, true) : emptyCache());
  const cacheRef = useRef(cache);
  const sessionRef = useRef(session);
  const syncFlight = useRef<{ again: boolean } | null>(null);
  const { notes, notebooks, outbox } = cache;

  const commitCache = useCallback((next: LocalCache) => {
    if (sessionRef.current) saveLocalCache(sessionRef.current, next);
    cacheRef.current = next;
    setCache(next);
  }, []);

  function setNotes(update: (current: Note[]) => Note[]) {
    commitCache({ ...cacheRef.current, notes: update(cacheRef.current.notes) });
  }

  function setNotebooks(update: (current: Notebook[]) => Notebook[]) {
    commitCache({ ...cacheRef.current, notebooks: update(cacheRef.current.notebooks) });
  }

  function changeSession(next: ConnectionSession | null) {
    saveStoredSession(next);
    sessionRef.current = next;
    syncFlight.current = null;
    setSyncing(false);
    const restored = next ? loadLocalCache(next, false) : emptyCache();
    commitCache(restored);
    setActiveNoteId(restored.notes[0]?.id ?? null);
    setSelectedNotebookId(null);
    setSelectedTag(null);
    setView("quick");
    setSession(next);
  }

  const [view, setView] = useState<ViewMode>("quick");
  const [selectedNotebookId, setSelectedNotebookId] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"edit" | "preview">("edit");

  const [captureText, setCaptureText] = useState("");
  const [captureIsVoice, setCaptureIsVoice] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchHit[]>([]);
  const [searchFallback, setSearchFallback] = useState(false);
  const [askQuestion, setAskQuestion] = useState("");
  const [askResult, setAskResult] = useState<AskResponse | null>(null);
  const [askBusy, setAskBusy] = useState(false);

  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobileMenuButton = useRef<HTMLButtonElement | null>(null);
  const navigation = useRef<HTMLElement | null>(null);
  const [modalTab, setModalTab] = useState<"about" | "pairing" | "share" | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const api = useMemo(() => {
    if (!session || session.mode !== "server") return null;
    return new CadernoApiClient(session.serverUrl, session.token);
  }, [session]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("caderno.theme.v1", theme);
  }, [theme]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((curr) => (curr === msg ? null : curr)), 3200);
  }, []);

  const syncNow = useCallback(async () => {
    if (!api || !isOnline || sessionRef.current !== session) return;
    if (syncFlight.current) {
      syncFlight.current.again = true;
      return;
    }
    const flight = { again: false };
    syncFlight.current = flight;
    setSyncing(true);
    try {
      do {
        flight.again = false;
        const pending = cacheRef.current.outbox.slice(0, 200);
        if (pending.length) {
          const pushed = await api.pushMutations(pending);
          if (syncFlight.current !== flight) return;
          commitCache(applyPush(cacheRef.current, pending, pushed.results));
          if (pushed.results.some((result) => result.status === "conflict")) {
            showToast("Conflito de edição detectado. Confira a versão atual e as cópias de conflito.");
          }
          if (pushed.results.some((result) => result.status === "forbidden" || result.status === "not_found")) {
            showToast("Há alterações locais que o servidor não aceitou. Confira as permissões do caderno.");
          }
          if (pending.length === 200 && pushed.results.every(({ status }) =>
            status === "applied" || status === "conflict")) flight.again = true;
        }
        let hasMore: boolean;
        do {
          const delta = await api.getChanges(cacheRef.current.cursor);
          if (syncFlight.current !== flight) return;
          commitCache(applyDelta(cacheRef.current, delta));
          hasMore = delta.hasMore;
        } while (hasMore);
      } while (flight.again);
    } catch {
      // Keep pending changes on disk. Reconnection or the next timer retries them.
    } finally {
      if (syncFlight.current === flight) {
        syncFlight.current = null;
        setSyncing(false);
      }
    }
  }, [api, isOnline, session, commitCache, showToast]);

  useEffect(() => {
    if (!api || !isOnline) return;
    void syncNow();
    const unsubscribe = api.subscribeEvents(() => { void syncNow(); });
    const timer = setInterval(() => { void syncNow(); }, 20_000);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [api, isOnline, syncNow]);

  useEffect(() => {
    if (mobileNavOpen) navigation.current?.focus();
  }, [mobileNavOpen]);

  function closeMobileNav() {
    setMobileNavOpen(false);
    mobileMenuButton.current?.focus();
  }

  const activeNotes = useMemo(() => notes.filter((n) => !n.deletedAt), [notes]);

  const filteredNotes = useMemo(() => {
    return activeNotes.filter((n) => {
      if (n.archived) return false;
      if (selectedNotebookId && n.notebookId !== selectedNotebookId) return false;
      if (selectedTag && !n.tags.includes(selectedTag)) return false;
      return true;
    });
  }, [activeNotes, selectedNotebookId, selectedTag]);

  const allTags = useMemo(() => {
    const map = new Map<string, number>();
    for (const n of activeNotes) {
      if (n.archived) continue;
      for (const t of n.tags) map.set(t, (map.get(t) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }, [activeNotes]);

  const allTasks = useMemo(() => {
    return activeNotes
      .filter((n) => !n.archived)
      .flatMap((n) =>
        n.tasks.map((t) => ({
          ...t,
          noteTitle: n.title,
          notebookId: n.notebookId,
        })),
      );
  }, [activeNotes]);

  const activeNote = useMemo(
    () => activeNotes.find((n) => n.id === activeNoteId) ?? filteredNotes[0] ?? null,
    [activeNotes, activeNoteId, filteredNotes],
  );

  // Backlinks reversos calculados localmente (funciona offline e online!)
  const activeBacklinks = useMemo(() => {
    if (!activeNote) return [];
    return activeNotes
      .filter(
        (other) =>
          other.id !== activeNote.id &&
          other.links.some(
            (l) =>
              l.targetNoteId === activeNote.id ||
              slugify(l.targetTitle) === activeNote.slug ||
              l.targetTitle.toLowerCase() === activeNote.title.toLowerCase(),
          ),
      )
      .map((other) => ({
        sourceNoteId: other.id,
        sourceTitle: other.title,
        excerpt: other.body.slice(0, 120).replace(/\s+/g, " "),
      }));
  }, [activeNote, activeNotes]);

  function queueAndSync(mutation: PendingMutation) {
    if (session?.mode !== "server") return;
    commitCache({ ...cacheRef.current, outbox: enqueue(cacheRef.current.outbox, mutation) });
    void syncNow();
  }

  function handleCreateBlankNote() {
    const id = `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = new Date().toISOString();
    const nbId = selectedNotebookId ?? "nb_inbox";
    const fresh: Note = {
      id,
      slug: "nova-nota",
      title: "Nova nota",
      body: "",
      notebookId: nbId,
      pinned: false,
      archived: false,
      color: "default",
      source: "manual",
      version: 0,
      seq: Date.now(),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      conflictOf: null,
      tags: [],
      links: [],
      tasks: [],
      attachments: [],
    };
    setNotes((prev) => [fresh, ...prev]);
    setActiveNoteId(fresh.id);
    setView("editor");
    setEditorMode("edit");

    queueAndSync({
      id: crypto.randomUUID(),
      op: "upsert",
      noteId: fresh.id,
      baseVersion: 0,
      title: fresh.title,
      body: fresh.body,
      notebookId: fresh.notebookId,
      pinned: false,
      archived: false,
      color: fresh.color,
      tags: [],
      clientUpdatedAt: now,
    });
  }

  function handleUpdateNote(noteId: string, patch: Partial<Note>) {
    const now = new Date().toISOString();
    let updatedTarget: Note | null = null;
    setNotes((prev) =>
      prev.map((n) => {
        if (n.id !== noteId) return n;
        const nextTitle = patch.title !== undefined ? patch.title : n.title;
        const nextBody = patch.body !== undefined ? patch.body : n.body;
        const nextNb = patch.notebookId !== undefined ? patch.notebookId : n.notebookId;
        const meta = extractLocalMetadata(
          n.id,
          nextTitle,
          nextNb,
          nextBody,
          patch.tags ?? n.tags.filter((t) => !n.body.includes(`#${t}`)),
          prev,
        );
        updatedTarget = {
          ...n,
          ...patch,
          title: nextTitle,
          slug: slugify(nextTitle),
          body: nextBody,
          notebookId: nextNb,
          tags: meta.tags,
          links: meta.links,
          tasks: meta.tasks,
          updatedAt: now,
        };
        return updatedTarget;
      }),
    );

    if (updatedTarget) {
      const u = updatedTarget as Note;
      queueAndSync({
        id: crypto.randomUUID(),
        op: "upsert",
        noteId: u.id,
        baseVersion: u.version,
        title: u.title,
        body: u.body,
        notebookId: u.notebookId,
        pinned: u.pinned,
        archived: u.archived,
        color: u.color,
        tags: u.tags,
        clientUpdatedAt: now,
      });
    }
  }

  function handleDeleteNote(noteId: string) {
    const target = activeNotes.find((n) => n.id === noteId);
    if (!target) return;
    setNotes((prev) => prev.filter((n) => n.id !== noteId));
    if (activeNoteId === noteId) setActiveNoteId(null);
    queueAndSync({
      id: crypto.randomUUID(),
      op: "delete",
      noteId,
      baseVersion: target.version,
      clientUpdatedAt: new Date().toISOString(),
    });
    showToast("Nota excluída.");
  }

  async function handleQuickCapture() {
    const text = captureText.trim();
    if (!text) return;
    const mode = captureIsVoice ? "voice" : "quick";
    const nbId = selectedNotebookId ?? "nb_inbox";

    if (api && isOnline) {
      try {
        const res = await api.capture(mode, text, nbId);
        if (sessionRef.current !== session) return;
        setNotes((prev) => [res.note, ...prev.filter((n) => n.id !== res.note.id)]);
        setCaptureText("");
        showToast(
          mode === "voice"
            ? `Ditado Dita salvo (${res.extracted.tasksCount} tarefa(s) extraída(s))`
            : "Nota rápida salva na Caixa de Entrada",
        );
        return;
      } catch {
        if (sessionRef.current !== session) return;
      }
    }

    const localNote = buildLocalCapturedNote(text, mode, nbId, activeNotes);
    setNotes((prev) => [localNote, ...prev]);
    setCaptureText("");
    queueAndSync({
      id: crypto.randomUUID(),
      op: "upsert",
      noteId: localNote.id,
      baseVersion: 0,
      title: localNote.title,
      body: localNote.body,
      notebookId: localNote.notebookId,
      color: localNote.color,
      tags: localNote.tags,
      source: localNote.source,
      clientUpdatedAt: localNote.updatedAt,
    });
    showToast("Capturado localmente (sync automático quando online).");
  }

  function handleToggleTask(noteId: string, lineIndex: number, nextCompleted?: boolean) {
    const target = activeNotes.find((n) => n.id === noteId);
    if (!target) return;
    const nextBody = toggleMarkdownTaskLine(target.body, lineIndex, nextCompleted);
    handleUpdateNote(noteId, { body: nextBody });
  }

  function handleOpenWikiLink(title: string) {
    const targetSlug = slugify(title);
    const existing = activeNotes.find(
      (n) => n.slug === targetSlug || n.title.toLowerCase() === title.toLowerCase(),
    );
    if (existing) {
      setActiveNoteId(existing.id);
      setView("editor");
      return;
    }
    // Cria nota automaticamente ao clicar num [[Backlink]] ainda inexistente
    const id = `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
    const now = new Date().toISOString();
    const created: Note = {
      id,
      slug: targetSlug,
      title,
      body: `# ${title}\n\n`,
      notebookId: "nb_notes",
      pinned: false,
      archived: false,
      color: "default",
      source: "manual",
      version: 0,
      seq: Date.now(),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      conflictOf: null,
      tags: [],
      links: [],
      tasks: [],
      attachments: [],
    };
    setNotes((prev) => [created, ...prev]);
    setActiveNoteId(created.id);
    setView("editor");
    queueAndSync({
      id: crypto.randomUUID(),
      op: "upsert",
      noteId: created.id,
      baseVersion: 0,
      title: created.title,
      body: created.body,
      notebookId: created.notebookId,
      clientUpdatedAt: now,
    });
  }

  async function handleSearchRun(q: string) {
    setSearchQuery(q);
    if (!q.trim()) {
      setSearchResults([]);
      return;
    }
    if (api && isOnline) {
      try {
        const res = await api.search(q, "hybrid");
        setSearchResults(res.hits);
        setSearchFallback(res.fallback);
        return;
      } catch {
        // Fallback local offline
      }
    }
    setSearchResults(localSearchNotes(activeNotes, q));
    setSearchFallback(true);
  }

  async function handleAskSubmit() {
    const q = askQuestion.trim();
    if (!q) return;
    setAskBusy(true);
    try {
      if (api && isOnline) {
        const res = await api.ask(q);
        setAskResult(res);
      } else {
        const hits = localSearchNotes(activeNotes, q).slice(0, 4);
        setAskResult({
          question: q,
          answer:
            hits.length > 0
              ? `Modo local/demo (sem Ollama ativo) — trechos mais relevantes:\n\n${hits
                  .map((h) => `• **[[${h.note.title}]]**: ${h.snippet}`)
                  .join("\n")}`
              : "Nenhuma nota encontrada para essa pergunta.",
          mode: "extractive-fallback",
          ollamaAvailable: false,
          citations: hits.map((h) => ({
            noteId: h.note.id,
            title: h.note.title,
            excerpt: h.snippet,
          })),
        });
      }
    } finally {
      setAskBusy(false);
    }
  }

  async function handleAttachmentChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !activeNote || !api) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const result = String(reader.result || "");
      const base64 = result.includes(",") ? result.split(",")[1] : result;
      try {
        const { attachment } = await api.uploadAttachment(
          activeNote.id,
          file.name,
          file.type || "application/octet-stream",
          base64,
        );
        setNotes((prev) =>
          prev.map((n) =>
            n.id === activeNote.id ? { ...n, attachments: [attachment, ...n.attachments] } : n,
          ),
        );
        showToast(`Anexo "${file.name}" enviado.`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Erro ao anexar arquivo");
      }
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  }

  async function handleCreateNotebook() {
    const name = window.prompt("Nome do novo caderno:");
    if (!name?.trim()) return;
    if (api) {
      try {
        if (!isOnline) throw new Error("Conecte ao Hub para criar um caderno.");
        const { notebook } = await api.createNotebook(name.trim());
        if (sessionRef.current !== session) return;
        setNotebooks((prev) => [...prev.filter(({ id }) => id !== notebook.id), notebook]);
        setSelectedNotebookId(notebook.id);
      } catch (error) {
        showToast(error instanceof Error ? error.message : "Falha ao criar caderno.");
      }
      return;
    }
    const now = new Date().toISOString();
    const nb: Notebook = {
      id: `nb_${crypto.randomUUID().slice(0, 8)}`,
      slug: slugify(name),
      name: name.trim(),
      icon: "book",
      color: "stone",
      createdAt: now,
      updatedAt: now,
    };
    setNotebooks((prev) => [...prev, nb]);
    setSelectedNotebookId(nb.id);
  }

  if (!session) {
    return (
      <PairingOnboarding
        onConnected={(nextSession) => {
          changeSession(nextSession);
        }}
        onStartDemo={() => {
          const demoSession: ConnectionSession = {
            mode: "demo",
            serverUrl: "",
            serverName: "Modo Demonstração",
            token: "",
            deviceId: "demo_web",
            role: "owner",
          };
          changeSession(demoSession);
        }}
      />
    );
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const openTasksCount = allTasks.filter((t) => !t.completed).length;
  const pinnedNotes = filteredNotes.filter((n) => n.pinned);
  const otherNotes = filteredNotes.filter((n) => !n.pinned);

  return (
    <div className="app-shell">
      {/* Sidebar Editorial */}
      {mobileNavOpen && <button type="button" className="mobile-nav-backdrop"
        aria-label="Fechar navegação" onClick={closeMobileNav} />}
      <aside id="caderno-navigation" ref={navigation} tabIndex={-1} aria-label="Navegação do Caderno"
        className={`sidebar${mobileNavOpen ? " sidebar-open" : ""}`}
        onKeyDown={(event) => { if (mobileNavOpen && event.key === "Escape") closeMobileNav(); }}
        onClick={(event) => {
          if (mobileNavOpen && (event.target as Element).closest("button")) closeMobileNav();
        }}>
        <div className="brand-row">
          <div className="brand-title">
            <div className="brand-mark">C</div>
            Caderno
          </div>
          <button
            className="btn ghost sm"
            title={theme === "paper" ? "Alternar para Tinta (Escuro)" : "Alternar para Papel (Claro)"}
            onClick={() => setTheme((t) => (t === "paper" ? "ink" : "paper"))}
          >
            {theme === "paper" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
        </div>

        <button className="btn primary" onClick={handleCreateBlankNote}>
          <Plus size={16} /> Nova Nota
        </button>

        <div>
          <div className="nav-section-label">Visões</div>
          <div className="nav-list">
            <button
              className={`nav-item ${view === "quick" ? "active" : ""}`}
              onClick={() => setView("quick")}
            >
              <span className="nav-item-left">
                <LayoutGrid size={16} /> <span>Notas Rápidas</span>
              </span>
              <span className="badge">{filteredNotes.length}</span>
            </button>
            <button
              className={`nav-item ${view === "editor" ? "active" : ""}`}
              onClick={() => setView("editor")}
            >
              <span className="nav-item-left">
                <FileText size={16} /> <span>Editor Markdown</span>
              </span>
            </button>
            <button
              className={`nav-item ${view === "tasks" ? "active" : ""}`}
              onClick={() => setView("tasks")}
            >
              <span className="nav-item-left">
                <CheckSquare size={16} /> <span>Tarefas / Hoje</span>
              </span>
              <span className="badge accent">{openTasksCount}</span>
            </button>
            <button
              className={`nav-item ${view === "search" ? "active" : ""}`}
              onClick={() => setView("search")}
            >
              <span className="nav-item-left">
                <Sparkles size={16} /> <span>Busca & Ollama IA</span>
              </span>
            </button>
          </div>
        </div>

        <div>
          <div
            className="nav-section-label"
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}
          >
            <span>Cadernos</span>
            <button
              className="btn ghost sm"
              style={{ padding: 2 }}
              onClick={handleCreateNotebook}
              title="Novo caderno"
            >
              <FolderPlus size={14} />
            </button>
          </div>
          <div className="nav-list">
            <button
              className={`nav-item ${selectedNotebookId === null ? "active" : ""}`}
              onClick={() => setSelectedNotebookId(null)}
            >
              <span className="nav-item-left">
                <BookOpen size={15} /> <span>Todos os cadernos</span>
              </span>
              <span className="badge">{activeNotes.filter((n) => !n.archived).length}</span>
            </button>
            {notebooks.map((nb) => (
              <button
                key={nb.id}
                className={`nav-item ${selectedNotebookId === nb.id ? "active" : ""}`}
                onClick={() => setSelectedNotebookId(nb.id)}
              >
                <span className="nav-item-left">
                  <BookOpen size={15} /> <span>{nb.name}</span>
                </span>
                <span className="badge">
                  {activeNotes.filter((n) => !n.archived && n.notebookId === nb.id).length}
                </span>
              </button>
            ))}
          </div>
        </div>

        {allTags.length > 0 && (
          <div>
            <div className="nav-section-label">Tags</div>
            <div className="tag-cloud">
              {selectedTag && (
                <button className="tag-pill active" onClick={() => setSelectedTag(null)}>
                  #{selectedTag} ×
                </button>
              )}
              {allTags.slice(0, 14).map(([tag, count]) => (
                <button
                  key={tag}
                  className={`tag-pill ${selectedTag === tag ? "active" : ""}`}
                  onClick={() => setSelectedTag(selectedTag === tag ? null : tag)}
                >
                  #{tag} <span style={{ opacity: 0.6 }}>{count}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="sidebar-footer">
          <div className="status-pill">
            <span
              className={`dot ${
                session.mode === "demo" ? "demo" : isOnline ? "" : "offline"
              }`}
            />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {session.mode === "demo"
                ? "Modo Demonstração"
                : isOnline
                  ? outbox.length > 0
                    ? `Sincronizando (${outbox.length})...`
                    : session.serverName
                  : `Offline (${outbox.length} pendente)`}
            </span>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn sm"
              style={{ flex: 1 }}
              onClick={() => setModalTab("pairing")}
            >
              <QrCode size={14} /> Parear
            </button>
            <button className="btn sm" onClick={() => setModalTab("about")} title="Sobre & Licença">
              <Info size={14} />
            </button>
          </div>
        </div>
      </aside>

      {/* Área Principal */}
      <main className="main-area">
        <header className="topbar">
          <button type="button" ref={mobileMenuButton} className="btn mobile-nav-toggle"
            onClick={() => setMobileNavOpen(true)} aria-label="Abrir navegação"
            aria-expanded={mobileNavOpen} aria-controls="caderno-navigation">
            <Menu size={20} aria-hidden="true" />
          </button>
          <div className="search-box">
            <Search size={16} color="var(--text-soft)" />
            <input
              placeholder="Buscar notas, #tags ou [[backlinks]]..."
              value={searchQuery}
              onChange={(e) => {
                const v = e.target.value;
                setSearchQuery(v);
                if (v.trim()) {
                  setView("search");
                  void handleSearchRun(v);
                }
              }}
            />
          </div>

          <div className="topbar-actions">
            {session.mode === "server" && (
              <button
                className="btn sm"
                onClick={() => void syncNow()}
                disabled={syncing || !isOnline}
                title="Sincronizar agora"
                aria-label={syncing ? "Sincronizando" : "Sincronizar agora"}
              >
                <RefreshCw size={14} />
                <span className="sync-button-label">{syncing ? "Sincronizando..." : "Sync"}</span>
              </button>
            )}
            <button
              className="btn sm"
              onClick={() => setTheme((t) => (t === "paper" ? "ink" : "paper"))}
            >
              {theme === "paper" ? "Tinta" : "Papel"}
            </button>
          </div>
        </header>

        {/* VISÃO 1: Notas Rápidas (Keep + Captura Dita) */}
        {view === "quick" && (
          <div className="content-scroll">
            <div className="capture-box">
              <textarea
                placeholder={
                  captureIsVoice
                    ? 'Cole ou dite do Dita (ex.: "Comprar café amanhã. Lembrar de revisar firewall hoje hashtag homelab")...'
                    : "Criar uma nota rápida... Use #tags, [[backlinks]] ou - [ ] tarefas"
                }
                value={captureText}
                onChange={(e) => setCaptureText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    void handleQuickCapture();
                  }
                }}
              />
              <div className="capture-footer">
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button
                    type="button"
                    className={`btn sm ${captureIsVoice ? "primary" : ""}`}
                    onClick={() => setCaptureIsVoice((v) => !v)}
                  >
                    <Mic size={14} /> {captureIsVoice ? "Modo Ditado Dita ativo" : "Captura por Voz (Dita)"}
                  </button>
                  <span className="capture-hint">⌘/Ctrl + Enter para salvar</span>
                </div>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={() => void handleQuickCapture()}
                  disabled={!captureText.trim()}
                >
                  <Send size={14} /> Salvar na Caixa de Entrada
                </button>
              </div>
            </div>

            {pinnedNotes.length > 0 && (
              <>
                <h2 className="section-heading">Fixadas</h2>
                <div className="cards-grid">
                  {pinnedNotes.map((note) => (
                    <article
                      key={note.id}
                      className={`note-card color-${note.color}`}
                      onClick={() => {
                        setActiveNoteId(note.id);
                        setView("editor");
                      }}
                    >
                      <div className="note-card-header">
                        <h3 className="note-card-title">{note.title}</h3>
                        <Pin size={14} color="var(--accent)" />
                      </div>
                      <div className="note-card-body">{note.body}</div>
                      <div className="note-card-meta">
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          {note.source === "dita-voice" && (
                            <span className="badge accent">Dita</span>
                          )}
                          {note.conflictOf && <span className="badge">Conflito</span>}
                          {note.tags.slice(0, 3).map((t) => (
                            <span key={t} className="badge">
                              #{t}
                            </span>
                          ))}
                        </div>
                        <span>{note.tasks.length > 0 ? `${note.tasks.filter((t) => t.completed).length}/${note.tasks.length} tarefas` : `v${note.version || 1}`}</span>
                      </div>
                    </article>
                  ))}
                </div>
              </>
            )}

            <h2 className="section-heading">
              {selectedNotebookId
                ? notebooks.find((n) => n.id === selectedNotebookId)?.name ?? "Notas"
                : "Todas as Notas"}
            </h2>
            <div className="cards-grid">
              {otherNotes.map((note) => (
                <article
                  key={note.id}
                  className={`note-card color-${note.color}`}
                  onClick={() => {
                    setActiveNoteId(note.id);
                    setView("editor");
                  }}
                >
                  <div className="note-card-header">
                    <h3 className="note-card-title">{note.title}</h3>
                  </div>
                  <div className="note-card-body">{note.body}</div>
                  <div className="note-card-meta">
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {note.source === "dita-voice" && <span className="badge accent">Dita</span>}
                      {note.conflictOf && <span className="badge">Conflito</span>}
                      {note.tags.slice(0, 3).map((t) => (
                        <span key={t} className="badge">
                          #{t}
                        </span>
                      ))}
                    </div>
                    <span>{note.links.length > 0 ? `${note.links.length} links` : `v${note.version || 1}`}</span>
                  </div>
                </article>
              ))}
            </div>
          </div>
        )}

        {/* VISÃO 2: Editor Markdown & Backlinks */}
        {view === "editor" && (
          <div className="editor-layout">
            <div className="editor-list">
              {filteredNotes.map((n) => (
                <button
                  key={n.id}
                  className={`editor-list-item ${activeNote?.id === n.id ? "active" : ""}`}
                  onClick={() => setActiveNoteId(n.id)}
                >
                  <div style={{ fontWeight: 600, fontSize: "0.9rem" }}>{n.title}</div>
                  <div
                    style={{
                      fontSize: "0.78rem",
                      color: "var(--text-muted)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {n.body.slice(0, 70) || "Nota vazia"}
                  </div>
                </button>
              ))}
            </div>

            {activeNote ? (
              <div className="editor-pane">
                {activeNote.conflictOf && (
                  <div className="conflict-banner">
                    <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <AlertTriangle size={16} color="var(--danger)" />
                      Esta nota é uma cópia de conflito preservada automaticamente durante o sync.
                    </span>
                    <button
                      className="btn sm"
                      onClick={() => {
                        setActiveNoteId(activeNote.conflictOf);
                      }}
                    >
                      Abrir original
                    </button>
                  </div>
                )}

                <div className="editor-toolbar">
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <button
                      className={`btn sm ${editorMode === "edit" ? "primary" : ""}`}
                      onClick={() => setEditorMode("edit")}
                    >
                      Escrever
                    </button>
                    <button
                      className={`btn sm ${editorMode === "preview" ? "primary" : ""}`}
                      onClick={() => setEditorMode("preview")}
                    >
                      Leitura
                    </button>
                    <select
                      value={activeNote.notebookId}
                      onChange={(e) =>
                        handleUpdateNote(activeNote.id, { notebookId: e.target.value })
                      }
                      style={{
                        padding: "5px 8px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg-elevated)",
                        fontSize: "0.8rem",
                      }}
                    >
                      {notebooks.map((nb) => (
                        <option key={nb.id} value={nb.id}>
                          {nb.name}
                        </option>
                      ))}
                    </select>
                    <select
                      value={activeNote.color}
                      onChange={(e) => handleUpdateNote(activeNote.id, { color: e.target.value })}
                      style={{
                        padding: "5px 8px",
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg-elevated)",
                        fontSize: "0.8rem",
                      }}
                    >
                      {NOTE_COLORS.map((c) => (
                        <option key={c} value={c}>
                          Cor: {c}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      className={`btn sm ${activeNote.pinned ? "primary" : ""}`}
                      onClick={() =>
                        handleUpdateNote(activeNote.id, { pinned: !activeNote.pinned })
                      }
                      title="Fixar nota"
                    >
                      <Pin size={14} />
                    </button>
                    {session.mode === "server" && (
                      <>
                        <input
                          ref={fileInputRef}
                          type="file"
                          style={{ display: "none" }}
                          onChange={handleAttachmentChange}
                        />
                        <button
                          className="btn sm"
                          onClick={() => fileInputRef.current?.click()}
                          title="Anexar arquivo"
                        >
                          <Paperclip size={14} />
                        </button>
                        <button
                          className="btn sm"
                          onClick={() => setModalTab("share")}
                          title="Compartilhar com amigos"
                        >
                          <Share2 size={14} />
                        </button>
                      </>
                    )}
                    <button
                      className="btn sm"
                      onClick={() => handleUpdateNote(activeNote.id, { archived: true })}
                      title="Arquivar"
                    >
                      <Archive size={14} />
                    </button>
                    <button
                      className="btn danger sm"
                      onClick={() => handleDeleteNote(activeNote.id)}
                      title="Excluir"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                <input
                  className="editor-title-input"
                  value={activeNote.title}
                  placeholder="Título da nota"
                  onChange={(e) => handleUpdateNote(activeNote.id, { title: e.target.value })}
                />

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 14 }}>
                  {activeNote.tags.map((t) => (
                    <button
                      key={t}
                      className="tag-pill"
                      onClick={() => {
                        setSelectedTag(t);
                        setView("quick");
                      }}
                    >
                      #{t}
                    </button>
                  ))}
                  {activeNote.filePath && (
                    <span
                      style={{
                        fontSize: "0.75rem",
                        color: "var(--text-soft)",
                        fontFamily: "var(--font-mono)",
                        marginLeft: "auto",
                      }}
                    >
                      {activeNote.filePath} · v{activeNote.version || 1}
                    </span>
                  )}
                </div>

                {editorMode === "edit" ? (
                  <textarea
                    className="editor-textarea"
                    value={activeNote.body}
                    placeholder="Escreva em Markdown... Use [[Outra Nota]] para backlinks, #tag para organizar e - [ ] tarefa @2026-11-24 para checklists."
                    onChange={(e) => handleUpdateNote(activeNote.id, { body: e.target.value })}
                  />
                ) : (
                  <MarkdownPreview
                    body={activeNote.body}
                    onOpenWikiLink={handleOpenWikiLink}
                    onToggleTaskLine={(idx, next) => handleToggleTask(activeNote.id, idx, next)}
                    onSelectTag={(t) => {
                      setSelectedTag(t);
                      setView("quick");
                    }}
                  />
                )}

                {activeNote.attachments.length > 0 && (
                  <div className="backlinks-panel">
                    <div className="nav-section-label">Anexos ({activeNote.attachments.length})</div>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {activeNote.attachments.map((att) => (
                        <button
                          key={att.id}
                          className="btn sm"
                          disabled={!api || !isOnline}
                          onClick={() => void api?.downloadAttachment(att.id, att.filename)
                            .catch((error: Error) => showToast(error.message))}
                        >
                          <Paperclip size={13} /> {att.filename}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {(activeNote.links.length > 0 || activeBacklinks.length > 0) && (
                  <div className="backlinks-panel">
                    {activeNote.links.length > 0 && (
                      <div style={{ marginBottom: 14 }}>
                        <div className="nav-section-label">Conexões nesta nota</div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          {activeNote.links.map((l) => (
                            <button
                              key={l.targetTitle}
                              className="wikilink-btn"
                              onClick={() => handleOpenWikiLink(l.targetTitle)}
                            >
                              <Link2 size={12} style={{ marginRight: 4 }} />
                              {l.targetTitle}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {activeBacklinks.length > 0 && (
                      <div>
                        <div className="nav-section-label">
                          Mencionado por ({activeBacklinks.length})
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                          {activeBacklinks.map((bl) => (
                            <button
                              key={bl.sourceNoteId}
                              className="task-row"
                              style={{ textAlign: "left", cursor: "pointer" }}
                              onClick={() => setActiveNoteId(bl.sourceNoteId)}
                            >
                              <div>
                                <div style={{ fontWeight: 600 }}>{bl.sourceTitle}</div>
                                <div style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
                                  {bl.excerpt}
                                </div>
                              </div>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="content-scroll" style={{ color: "var(--text-muted)" }}>
                Selecione ou crie uma nota para começar a escrever.
              </div>
            )}
          </div>
        )}

        {/* VISÃO 3: Tarefas & Hoje */}
        {view === "tasks" && (
          <div className="content-scroll">
            <div className="tasks-container">
              <div>
                <h2 className="section-heading">Hoje ({todayIso})</h2>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {allTasks
                    .filter((t) => !t.completed && t.dueDate && t.dueDate <= todayIso)
                    .map((t) => (
                      <div key={t.id} className="task-row">
                        <div className="task-row-left">
                          <input
                            type="checkbox"
                            className="task-checkbox"
                            checked={t.completed}
                            onChange={() => handleToggleTask(t.noteId, t.lineIndex, true)}
                          />
                          <div>
                            <div>{t.text}</div>
                            <button
                              className="wikilink-btn"
                              style={{ marginTop: 4, fontSize: "0.75rem" }}
                              onClick={() => {
                                setActiveNoteId(t.noteId);
                                setView("editor");
                              }}
                            >
                              {t.noteTitle}
                            </button>
                          </div>
                        </div>
                        <span className="badge accent">{t.dueDate}</span>
                      </div>
                    ))}
                </div>
              </div>

              <div>
                <h2 className="section-heading">Próximas & Sem Prazo</h2>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {allTasks
                    .filter((t) => !t.completed && (!t.dueDate || t.dueDate > todayIso))
                    .map((t) => (
                      <div key={t.id} className="task-row">
                        <div className="task-row-left">
                          <input
                            type="checkbox"
                            className="task-checkbox"
                            checked={t.completed}
                            onChange={() => handleToggleTask(t.noteId, t.lineIndex, true)}
                          />
                          <div>
                            <div>{t.text}</div>
                            <button
                              className="wikilink-btn"
                              style={{ marginTop: 4, fontSize: "0.75rem" }}
                              onClick={() => {
                                setActiveNoteId(t.noteId);
                                setView("editor");
                              }}
                            >
                              {t.noteTitle}
                            </button>
                          </div>
                        </div>
                        {t.dueDate && <span className="badge">{t.dueDate}</span>}
                      </div>
                    ))}
                </div>
              </div>

              <div>
                <h2 className="section-heading">Concluídas</h2>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {allTasks
                    .filter((t) => t.completed)
                    .map((t) => (
                      <div key={t.id} className="task-row done">
                        <div className="task-row-left">
                          <input
                            type="checkbox"
                            className="task-checkbox"
                            checked={t.completed}
                            onChange={() => handleToggleTask(t.noteId, t.lineIndex, false)}
                          />
                          <span style={{ textDecoration: "line-through" }}>{t.text}</span>
                        </div>
                        <span className="badge">{t.noteTitle}</span>
                      </div>
                    ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* VISÃO 4: Busca Híbrida & Q&A Local (Ollama) */}
        {view === "search" && (
          <div className="content-scroll">
            <div className="qa-card">
              <h2 className="section-heading" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Sparkles size={18} color="var(--accent)" /> Perguntar ao seu Caderno (Ollama Local)
              </h2>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  style={{
                    flex: 1,
                    padding: "9px 12px",
                    borderRadius: 9,
                    border: "1px solid var(--border)",
                    background: "var(--bg)",
                  }}
                  placeholder="Ex.: O que eu anotei sobre backup ou arquitetura do homelab?"
                  value={askQuestion}
                  onChange={(e) => setAskQuestion(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleAskSubmit();
                  }}
                />
                <button
                  className="btn primary"
                  onClick={() => void handleAskSubmit()}
                  disabled={askBusy || !askQuestion.trim()}
                >
                  {askBusy ? "Consultando..." : "Perguntar"}
                </button>
              </div>
              {askResult && (
                <div className="qa-answer">
                  <div style={{ fontSize: "0.75rem", color: "var(--text-soft)", marginBottom: 6 }}>
                    {askResult.mode === "ollama-rag"
                      ? `Respondido localmente pelo Ollama (${askResult.model})`
                      : "Fallback FTS5 local (Ollama indisponível ou modo offline)"}
                  </div>
                  {askResult.answer}
                  {askResult.citations.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                      {askResult.citations.map((c) => (
                        <button
                          key={c.noteId}
                          className="wikilink-btn"
                          onClick={() => {
                            setActiveNoteId(c.noteId);
                            setView("editor");
                          }}
                        >
                          [[{c.title}]]
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div style={{ maxWidth: 820, margin: "0 auto" }}>
              <h2 className="section-heading">
                Resultados da Busca {searchQuery ? `para "${searchQuery}"` : ""}{" "}
                {searchFallback && (
                  <span className="badge" style={{ marginLeft: 8 }}>
                    FTS5 instantâneo
                  </span>
                )}
              </h2>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {searchResults.map((hit) => (
                  <div
                    key={hit.note.id}
                    className="note-card"
                    onClick={() => {
                      setActiveNoteId(hit.note.id);
                      setView("editor");
                    }}
                  >
                    <div className="note-card-header">
                      <h3 className="note-card-title">{hit.note.title}</h3>
                      <div style={{ display: "flex", gap: 4 }}>
                        {hit.matchedBy.map((m) => (
                          <span key={m} className="badge accent">
                            {m === "semantic" ? "Semântico" : "FTS5"}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="note-card-body">
                      {hit.snippet.replace(/<\/?mark>/g, "")}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </main>

      {modalTab && (
        <AboutAndPairingModal
          tab={modalTab}
          session={session}
          api={api}
          activeNote={activeNote}
          onClose={() => setModalTab(null)}
          onDisconnect={() => {
            if (desktopShell()) {
              // The shell clears the device token and shows its pairing screen.
              void unpairDesktop();
              return;
            }
            changeSession(null);
            setModalTab(null);
          }}
        />
      )}

      {toast && (
        <div
          style={{
            position: "fixed",
            bottom: 20,
            right: 22,
            background: "var(--text)",
            color: "var(--bg)",
            padding: "10px 16px",
            borderRadius: 10,
            fontSize: "0.86rem",
            boxShadow: "var(--shadow-md)",
            zIndex: 60,
          }}
        >
          {toast}
        </div>
      )}
    </div>
  );
}
