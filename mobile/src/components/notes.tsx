import { randomUUID } from "expo-crypto";
import { useEffect, useState } from "react";
import { Alert, BackHandler, Linking, Pressable, ScrollView, Text, View } from "react-native";
import { extractLocalMetadata, slugify, toggleMarkdownTaskLine } from "../../../web/src/lib/markdown";
import { enqueue, upsertMutation } from "../../../web/src/lib/offline";
import { buildLocalCapturedNote, localSearchNotes } from "../../../web/src/lib/syncClient";
import type { Note, PendingMutation } from "../../../web/src/types";
import { useNotes, type LocalSession } from "../services/use-notes";
import type { Palette, ThemeMode } from "../theme";
import { Button, Field } from "./controls";

interface Draft {
  note?: Note;
  title: string;
  body: string;
  notebookId: string;
  pinned: boolean;
}

export function Notes({ session, palette, theme, onTheme, onDisconnect }: {
  session: LocalSession; palette: Palette; theme: ThemeMode;
  onTheme: () => void; onDisconnect: () => Promise<void>;
}) {
  const { cache, status, edit, sync } = useNotes(session);
  const [tab, setTab] = useState<"notes" | "tasks">("notes");
  const [settings, setSettings] = useState(false);
  const [notebookId, setNotebookId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [capture, setCapture] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  function closeDraft() {
    if (!draft) return;
    if (draft.title === (draft.note?.title ?? "") && draft.body === (draft.note?.body ?? "") &&
        draft.pinned === (draft.note?.pinned ?? false) &&
        (!draft.note || draft.notebookId === draft.note.notebookId)) {
      setDraft(null);
      return;
    }
    Alert.alert("Descartar alterações?", "As alterações deste editor ainda não foram salvas.", [
      { text: "Continuar editando", style: "cancel" },
      { text: "Descartar", style: "destructive", onPress: () => setDraft(null) },
    ]);
  }

  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (draft) { closeDraft(); return true; }
      if (settings) { setSettings(false); return true; }
      return false;
    });
    return () => subscription.remove();
  }, [draft, settings]);

  const allNotes = cache?.notes.filter((note) => !note.deletedAt && !note.archived) ?? [];
  const notebooks = cache?.notebooks ?? [];
  const selectedNotebook = notebooks.find(({ id }) => id === notebookId);
  const defaultNotebook = selectedNotebook?.id ?? notebooks.find(({ id }) => id === "nb_inbox")?.id ??
    notebooks[0]?.id ?? "nb_inbox";
  const notes = (query.trim() ? localSearchNotes(allNotes, query).map(({ note }) => note) : allNotes)
    .filter((note) => !selectedNotebook || note.notebookId === selectedNotebook.id);

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível salvar neste aparelho.");
    } finally { setBusy(false); }
  }

  function saveNote(note: Note) {
    return edit((current) => ({
      ...current,
      notes: [note, ...current.notes.filter(({ id }) => id !== note.id)]
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)),
      outbox: session === "demo" ? current.outbox : enqueue(current.outbox, upsertMutation(note, randomUUID())),
    }));
  }

  function noteFromDraft(input: Draft): Note {
    const id = input.note?.id ?? `note_${randomUUID().replace(/-/g, "")}`;
    const title = input.title.trim() || "Sem título";
    const now = new Date().toISOString();
    const extraTags = input.note?.tags.filter((tag) => !input.note?.body.includes(`#${tag}`));
    return {
      id, title, slug: slugify(title), body: input.body, notebookId: input.notebookId, pinned: input.pinned,
      color: input.note?.color ?? "default", source: input.note?.source ?? "manual", archived: false,
      version: input.note?.version ?? 0, seq: input.note?.seq ?? 0,
      createdAt: input.note?.createdAt ?? now, updatedAt: now, deletedAt: null,
      conflictOf: input.note?.conflictOf ?? null, attachments: input.note?.attachments ?? [],
      ...extractLocalMetadata(id, title, input.notebookId, input.body, extraTags, allNotes),
    };
  }

  function open(note: Note) {
    setDraft({ note, title: note.title, body: note.body, notebookId: note.notebookId, pinned: note.pinned });
  }

  function remove(note: Note) {
    Alert.alert("Excluir nota?", note.title, [
      { text: "Cancelar", style: "cancel" },
      { text: "Excluir", style: "destructive", onPress: () => void act(async () => {
        const mutation: PendingMutation = { id: randomUUID(), op: "delete", noteId: note.id,
          baseVersion: note.version, clientUpdatedAt: new Date().toISOString() };
        await edit((current) => ({
          ...current, notes: current.notes.filter(({ id }) => id !== note.id),
          outbox: session === "demo" ? current.outbox : enqueue(current.outbox, mutation),
        }));
        setDraft(null);
      }) },
    ]);
  }

  const linkedNotes = draft ? allNotes.filter((note) =>
    note.id !== draft.note?.id && note.links.some((link) => slugify(link.targetTitle) === slugify(draft.title))) : [];
  const outgoing = draft ? extractLocalMetadata("", draft.title, draft.notebookId, draft.body, [], allNotes).links : [];
  const today = new Date();
  const localToday = new Date(today.getTime() - today.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  const tasks = notes.flatMap((note) => note.tasks.map((task) => ({ task, note })));
  const groups = [
    { title: "Hoje e atrasadas", items: tasks.filter(({ task }) => !task.completed && task.dueDate && task.dueDate <= localToday) },
    { title: "Próximas", items: tasks.filter(({ task }) => !task.completed && (!task.dueDate || task.dueDate > localToday)) },
    { title: "Concluídas", items: tasks.filter(({ task }) => task.completed) },
  ];
  const heading = { fontFamily: "serif", fontSize: 34, color: palette.text };
  const muted = { color: palette.muted };
  const row = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 };

  return <ScrollView keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ width: "100%", maxWidth: 760, alignSelf: "center", padding: 20, gap: 16 }}>
    <Text accessibilityRole="header" style={heading}>{draft ? "Editor Markdown" : settings ? "Sobre & Licenças" : "Caderno"}</Text>
    <Text style={muted}>{session === "demo" ? "Demonstração offline" : [session.serverName, status].filter(Boolean).join(" · ")}</Text>
    {!!error && <Text accessibilityRole="alert" style={{ color: palette.danger }}>{error}</Text>}

    {settings ? <>
      <Text style={{ color: palette.text }}>Caderno · GNU AGPL-3.0-or-later</Text>
      <Button palette={palette} onPress={() => void Linking.openURL("https://github.com/BarretoDiego/caderno")}>Repositório</Button>
      <Button palette={palette} onPress={() => void Linking.openURL("https://github.com/BarretoDiego/caderno/blob/main/THIRD-PARTY-NOTICES.md")}>
        Licenças de terceiros
      </Button>
      <Button palette={palette} onPress={onTheme}>Tema {theme === "paper" ? "Tinta" : "Papel"}</Button>
      {session !== "demo" && <Button palette={palette} onPress={() => void sync()}>Sincronizar</Button>}
      {process.env.EXPO_PUBLIC_DEMO_MODE !== "1" &&
        <Button palette={palette} disabled={busy} onPress={() => void act(onDisconnect)}>Desconectar</Button>}
      <Button palette={palette} onPress={() => setSettings(false)}>Voltar</Button>
    </> : draft ? <>
      <Field palette={palette} accessibilityLabel="Título da nota" placeholder="Título" value={draft.title}
        onChangeText={(title) => setDraft({ ...draft, title })} />
      <Field palette={palette} accessibilityLabel="Conteúdo Markdown" placeholder="Escreva em Markdown. Use [[nota]] para conectar."
        multiline textAlignVertical="top" value={draft.body} style={{ minHeight: 230, fontFamily: "monospace" }}
        onChangeText={(body) => setDraft({ ...draft, body })} />
      <View style={row}>
        <Button palette={palette} primary disabled={busy} onPress={() => void act(async () => {
          await saveNote(noteFromDraft(draft));
          setDraft(null);
        })}>Salvar</Button>
        <Button palette={palette} onPress={() => setDraft({ ...draft, pinned: !draft.pinned })}>
          {draft.pinned ? "Desafixar" : "Fixar"}
        </Button>
        {draft.note && <Button palette={palette} disabled={busy} onPress={() => remove(draft.note!)}>Excluir</Button>}
        <Button palette={palette} onPress={closeDraft}>Voltar</Button>
      </View>
      <View style={row}>{notebooks.map((notebook) => <Button key={notebook.id}
        primary={notebook.id === draft.notebookId} palette={palette}
        onPress={() => setDraft({ ...draft, notebookId: notebook.id })}>{notebook.name}</Button>)}</View>
      {outgoing.length > 0 && <Text style={muted}>Links · {outgoing.map(({ targetTitle }) => targetTitle).join(" · ")}</Text>}
      {linkedNotes.length > 0 && <Text style={muted}>Referências recebidas · {linkedNotes.map(({ title }) => title).join(" · ")}</Text>}
    </> : <>
      <View style={row}>
        <Button primary={tab === "notes"} palette={palette} onPress={() => setTab("notes")}>Notas rápidas</Button>
        <Button primary={tab === "tasks"} palette={palette} onPress={() => setTab("tasks")}>Tarefas / Hoje</Button>
        <Button palette={palette} onPress={() => setSettings(true)}>Ajustes</Button>
      </View>
      {cache ? <>
        <View style={row}>
          <Button primary={!selectedNotebook} palette={palette} onPress={() => setNotebookId(null)}>Todos</Button>
          {notebooks.map((notebook) => <Button key={notebook.id} primary={selectedNotebook?.id === notebook.id}
            palette={palette} onPress={() => setNotebookId(notebook.id)}>{notebook.name}</Button>)}
        </View>
        {tab === "notes" ? <>
          <Field palette={palette} accessibilityLabel="Captura rápida" placeholder="Capture uma ideia ou tarefa…" value={capture}
            multiline onChangeText={setCapture} />
          <View style={row}>
            <Button primary palette={palette} disabled={busy || !capture.trim()} onPress={() => void act(async () => {
              await saveNote(buildLocalCapturedNote(capture.trim(), "quick", defaultNotebook, allNotes,
                `note_${randomUUID().replace(/-/g, "")}`));
              setCapture("");
            })}>Capturar</Button>
            <Button palette={palette} onPress={() => setDraft({ title: "", body: "", pinned: false, notebookId: defaultNotebook })}>
              Nova nota
            </Button>
          </View>
          <Field palette={palette} accessibilityLabel="Buscar nas notas" placeholder="Buscar nas notas" value={query}
            onChangeText={setQuery} />
          {!notes.length && <Text style={muted}>{query ? "Nenhuma nota encontrada." : "Nenhuma nota neste caderno."}</Text>}
          {notes.map((note) => <Pressable key={note.id} accessibilityRole="button" onPress={() => open(note)}
            style={{ gap: 8, padding: 16, borderRadius: 10, borderWidth: 1, borderColor: palette.border,
              backgroundColor: palette.surface }}>
            <Text style={{ fontFamily: "serif", fontSize: 24, color: palette.text }}>{note.title}</Text>
            <Text style={muted} numberOfLines={3}>{note.body || "Nota vazia"}</Text>
            {(note.pinned || note.tags.length > 0) && <Text style={{ color: palette.accent }}>
              {[...(note.pinned ? ["Fixada"] : []), ...note.tags.map((tag) => `#${tag}`)].join(" · ")}
            </Text>}
          </Pressable>)}
        </> : groups.map(({ title, items }) => <View key={title} style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: palette.text, fontSize: 21, fontFamily: "serif" }}>{title}</Text>
          {!items.length && <Text style={muted}>Nenhuma tarefa</Text>}
          {items.map(({ task, note }) => <Pressable key={task.id} accessibilityRole="checkbox"
            accessibilityState={{ checked: task.completed, disabled: busy }} disabled={busy}
            style={{ minHeight: 44, borderBottomWidth: 1, paddingVertical: 8, borderColor: palette.border }}
            onPress={() => void act(() => saveNote(noteFromDraft({ note, title: note.title, pinned: note.pinned,
              notebookId: note.notebookId, body: toggleMarkdownTaskLine(note.body, task.lineIndex, !task.completed) })))}>
            <Text style={{ color: palette.text, fontSize: 16 }}>{task.completed ? "✓" : "□"}  {task.text}</Text>
            <Text style={muted}>{[note.title, task.dueDate].filter(Boolean).join(" · ")}</Text>
          </Pressable>)}
        </View>)}
      </> : <Text style={muted}>{status || "Carregando notas…"}</Text>}
    </>}
  </ScrollView>;
}
