import { extractDueDate, formatIsoDate, normalizeTag } from "./markdown.js";

export interface CaptureInput {
  text: string;
  title?: string;
  notebookId?: string;
  tags?: string[];
  mode: "voice" | "quick";
  autoExtractTasks?: boolean;
  existingTitles?: Array<{ id: string; title: string; slug: string }>;
  referenceDate?: Date;
}

export interface ParsedCapture {
  title: string;
  body: string;
  tags: string[];
  extractedTasksCount: number;
  linkedTitles: string[];
}

const TASK_LEAD_RE =
  /^(?:lembrar(?:\s+de)?|comprar|fazer|enviar|ligar(?:\s+para)?|agendar|revisar|pagar|marcar|preciso(?:\s+de)?|tenho\s+que|tarefa\s*:?|todo\s*:?|checklist\s*:?)\s+/i;

/**
 * Transforma texto ditado pelo Dita ou captura rápida em uma nota Markdown estruturada:
 * - Converte comandos falados ("hashtag ideias") em `#ideias`.
 * - Detecta intenções de tarefas ("lembrar de...", "comprar...", "preciso...", listas) em `- [ ] ...` com prazo ISO.
 * - Liga automaticamente menções a notas existentes via `[[Backlinks]]`.
 */
export function parseCaptureInput(input: CaptureInput): ParsedCapture {
  const refDate = input.referenceDate ?? new Date();
  let raw = (input.text ?? "").trim();
  if (!raw) {
    throw new Error("Texto da captura não pode estar vazio");
  }

  // Converte "hashtag palavra" falado no Dita para #palavra
  const extraTags = new Set<string>((input.tags ?? []).map(normalizeTag).filter(Boolean));
  if (input.mode === "voice") {
    extraTags.add("voz");
    extraTags.add("dita");
  } else {
    extraTags.add("rapida");
  }

  raw = raw.replace(/\b(?:hashtag|tag)\s+([\p{L}\p{N}_-]{2,32})/giu, (_m, word: string) => {
    const clean = normalizeTag(word);
    if (clean) extraTags.add(clean);
    return `#${clean}`;
  });

  // Divide em linhas ou sentenças quando ditado em um único bloco com tarefas
  const autoTasks = input.autoExtractTasks !== false;
  const rawSegments = raw
    .split(/\r?\n|(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ])|;\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const taskLines: string[] = [];
  const proseLines: string[] = [];

  for (const segment of rawSegments) {
    // Se já é checklist Markdown, preserva
    if (/^[-*+]\s+\[[ xX]\]\s+/.test(segment)) {
      taskLines.push(segment);
      continue;
    }

    if (autoTasks && TASK_LEAD_RE.test(segment)) {
      const cleaned = segment
        .replace(/^(?:tarefa\s*:?|todo\s*:?|checklist\s*:?)\s*/i, "")
        .replace(/[.]+$/, "")
        .trim();
      const due = extractDueDate(cleaned, refDate);
      const hasExplicitIso = /@\d{4}-\d{2}-\d{2}/.test(cleaned);
      const formattedDue = due && !hasExplicitIso ? ` @${due}` : "";
      taskLines.push(`- [ ] ${cleaned}${formattedDue}`);
      continue;
    }

    proseLines.push(segment);
  }

  // Gera título editorial conciso
  const firstCandidate =
    input.title?.trim() ||
    proseLines[0] ||
    (taskLines[0] ? taskLines[0].replace(/^[-*+]\s+\[[ xX]\]\s+/, "") : raw);

  const generatedTitle = firstCandidate
    .replace(/#[\p{L}\p{N}_/-]+/gu, "")
    .replace(/@\d{4}-\d{2}-\d{2}/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72) || `Nota ${formatIsoDate(refDate)}`;

  // Monta corpo Markdown limpo
  const sections: string[] = [];
  if (proseLines.length > 0) {
    sections.push(proseLines.join("\n\n"));
  }
  if (taskLines.length > 0) {
    if (proseLines.length > 0) {
      sections.push("### Tarefas extraídas\n\n" + taskLines.join("\n"));
    } else {
      sections.push(taskLines.join("\n"));
    }
  }

  let body = sections.join("\n\n");

  // Vincula automaticamente menções a títulos de notas existentes (mínimo 4 chars) como [[Backlinks]]
  const linkedTitles: string[] = [];
  if (input.existingTitles && input.existingTitles.length > 0) {
    const sorted = [...input.existingTitles]
      .filter((t) => t.title.length >= 4)
      .sort((a, b) => b.title.length - a.title.length);

    for (const candidate of sorted) {
      if (body.includes(`[[${candidate.title}]]`)) {
        linkedTitles.push(candidate.title);
        continue;
      }
      const escaped = candidate.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<!\\[\\[)\\b(${escaped})\\b(?!\\]\\])`, "i");
      if (re.test(body)) {
        body = body.replace(re, `[[${candidate.title}]]`);
        linkedTitles.push(candidate.title);
      }
    }
  }

  return {
    title: generatedTitle,
    body,
    tags: [...extraTags].sort(),
    extractedTasksCount: taskLines.length,
    linkedTitles,
  };
}
