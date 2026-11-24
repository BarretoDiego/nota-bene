import type { Note, Notebook } from "../types";
import { extractLocalMetadata, slugify } from "./markdown";

const today = new Date().toISOString().slice(0, 10);
const tomorrowDate = new Date();
tomorrowDate.setDate(tomorrowDate.getDate() + 1);
const tomorrow = tomorrowDate.toISOString().slice(0, 10);

export const DEMO_NOTEBOOKS: Notebook[] = [
  {
    id: "nb_inbox",
    slug: "caixa-de-entrada",
    name: "Caixa de Entrada",
    icon: "inbox",
    color: "amber",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
  },
  {
    id: "nb_notes",
    slug: "notas",
    name: "Notas",
    icon: "file-text",
    color: "stone",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
  },
  {
    id: "nb_projects",
    slug: "projetos",
    name: "Projetos",
    icon: "folder",
    color: "emerald",
    createdAt: "2026-11-20T09:00:00.000Z",
    updatedAt: "2026-11-20T09:00:00.000Z",
  },
];

function makeDemoNote(input: {
  id: string;
  title: string;
  body: string;
  notebookId: string;
  pinned?: boolean;
  color?: string;
  source?: Note["source"];
  tags?: string[];
  updatedAt: string;
  seq: number;
}): Note {
  const meta = extractLocalMetadata(input.id, input.title, input.notebookId, input.body, input.tags ?? []);
  return {
    id: input.id,
    slug: slugify(input.title),
    title: input.title,
    body: input.body,
    notebookId: input.notebookId,
    pinned: Boolean(input.pinned),
    archived: false,
    color: input.color ?? "default",
    source: input.source ?? "manual",
    filePath: `${input.notebookId}/${slugify(input.title)}.md`,
    version: 1,
    seq: input.seq,
    createdAt: input.updatedAt,
    updatedAt: input.updatedAt,
    deletedAt: null,
    conflictOf: null,
    tags: meta.tags,
    links: meta.links,
    tasks: meta.tasks,
    attachments: [],
  };
}

export function createDemoNotes(): Note[] {
  const raw: Note[] = [
    makeDemoNote({
      id: "demo_welcome",
      title: "Bem-vindo ao Caderno",
      notebookId: "nb_inbox",
      pinned: true,
      color: "amber",
      seq: 1,
      updatedAt: "2026-11-24T09:00:00.000Z",
      body: `O **Caderno** é o seu segundo cérebro privado, local-first e 100% open source (**GNU AGPL-3.0**).

Todas as notas vivem como arquivos **Markdown** limpos no seu servidor pessoal — sem lock-in, com busca instantânea FTS5, \`[[backlinks]]\` e sincronização delta pela **Tailscale**.

### Explore o Modo Demonstração
- [ ] Experimente alternar entre **Notas Rápidas**, **Editor** e **Tarefas** @${today} !alta
- [ ] Clique no link [[Arquitetura do Segundo Cérebro]] para navegar pelos backlinks @${today}
- [ ] Teste a captura rápida estilo **Dita** digitando uma frase com "Lembrar de..." @${tomorrow}
- [x] Modo claro (Papel) e escuro (Tinta) prontos no topo #caderno #boas-vindas`,
    }),
    makeDemoNote({
      id: "demo_arch",
      title: "Arquitetura do Segundo Cérebro",
      notebookId: "nb_projects",
      pinned: true,
      color: "emerald",
      seq: 2,
      updatedAt: "2026-11-24T08:30:00.000Z",
      body: `A organização do meu vault segue três pilares simples:

1. **Caixa de Entrada**: capturas rápidas e ditados por voz vindos do **Dita** (veja [[Rotina de Captura por Voz]]).
2. **Notas permanentes**: ideias conectadas via \`[[backlinks]]\` e \`#tags\`.
3. **Projetos ativos**: listas de execução com prazos que aparecem automaticamente na aba **Tarefas / Hoje**.

### Próximos passos
- [ ] Configurar backup criptografado semanal do vault Markdown @${tomorrow}
- [ ] Indexar notas antigas no Ollama local (\`nomic-embed-text\`) #homelab #arquitetura #obsidian`,
    }),
    makeDemoNote({
      id: "demo_voice",
      title: "Rotina de Captura por Voz",
      notebookId: "nb_inbox",
      source: "dita-voice",
      color: "amber",
      seq: 3,
      updatedAt: "2026-11-24T08:10:00.000Z",
      tags: ["dita", "voz", "produtividade"],
      body: `Ditado capturado direto do teclado **Dita** enquanto caminhava. Conectado com [[Arquitetura do Segundo Cérebro]].

### Tarefas extraídas
- [ ] Comprar café em grãos especiais @${today}
- [ ] Revisar lista de leitura de dezembro @${tomorrow} !alta #dita #voz #produtividade`,
    }),
    makeDemoNote({
      id: "demo_reading",
      title: "Lista de Leitura & Referências",
      notebookId: "nb_notes",
      color: "sky",
      seq: 4,
      updatedAt: "2026-11-23T19:45:00.000Z",
      body: `Anotações de livros e artigos técnicos para consultar com a busca semântica local do Ollama.

- *How to Take Smart Notes* — Sönke Ahrens (método Zettelkasten, base para [[Arquitetura do Segundo Cérebro]])
- *Local-First Software* — Ink & Switch: seus dados pertencem a você e funcionam offline.

- [ ] Exportar destaques da semana para o Caderno @${today} #leitura #zettelkasten`,
    }),
  ];

  // Resolve targetNoteId entre as notas demo
  return raw.map((note) => ({
    ...note,
    links: note.links.map((l) => {
      const target = raw.find(
        (cand) => cand.slug === slugify(l.targetTitle) || cand.title.toLowerCase() === l.targetTitle.toLowerCase(),
      );
      return { ...l, targetNoteId: target?.id ?? null };
    }),
  }));
}
