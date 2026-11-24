import type { NoteSource } from "./types.js";

export interface ExtractedTask {
  lineIndex: number;
  text: string;
  completed: boolean;
  dueDate: string | null;
  priority: "high" | "normal" | "low";
}

export interface ExtractedMetadata {
  tags: string[];
  links: string[];
  tasks: ExtractedTask[];
}

export interface FrontmatterData {
  id: string;
  title: string;
  notebook: string;
  pinned: boolean;
  archived: boolean;
  color: string;
  source: NoteSource;
  tags: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
  conflictOf?: string | null;
}

export function slugify(input: string): string {
  const normalized = input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return normalized || "nota";
}

export function normalizeTag(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function stripFencedCodeBlocks(md: string): string {
  return md.replace(/```[\s\S]*?```/g, "");
}

/**
 * Extrai [[backlinks]], #tags e checklists (- [ ] / - [x]) de um corpo Markdown.
 */
export function extractMarkdownMetadata(
  body: string,
  extraTags: readonly string[] = [],
  referenceDate: Date = new Date(),
): ExtractedMetadata {
  const withoutCode = stripFencedCodeBlocks(body);

  // 1. Backlinks: [[Nota]] ou [[Nota|Alias]]
  const linkSet = new Set<string>();
  const linkRegex = /\[\[([^[\]|#\n]+)(?:#[^[\]|]+)?(?:\|[^[\]\n]+)?\]\]/g;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = linkRegex.exec(withoutCode)) !== null) {
    const target = linkMatch[1].trim();
    if (target) linkSet.add(target);
  }

  // 2. Tags: #tag (ignorando títulos Markdown "## Heading" e URLs com "#anchor")
  const tagSet = new Set<string>();
  for (const t of extraTags) {
    const clean = normalizeTag(t);
    if (clean) tagSet.add(clean);
  }
  const tagRegex = /(?:^|[\s,(])#([\p{L}\p{N}_/-]{1,48})/gu;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(withoutCode)) !== null) {
    const clean = normalizeTag(tagMatch[1]);
    if (clean) tagSet.add(clean);
  }

  // 3. Checklists / Tarefas linha a linha
  const tasks: ExtractedTask[] = [];
  const lines = body.split(/\r?\n/);
  let inCodeFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const m = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (!m) continue;

    const completed = m[1].toLowerCase() === "x";
    const rawText = m[2].trim();
    const dueDate = extractDueDate(rawText, referenceDate);
    const priority = extractPriority(rawText);

    tasks.push({
      lineIndex: i,
      text: rawText,
      completed,
      dueDate,
      priority,
    });
  }

  return {
    tags: [...tagSet].sort(),
    links: [...linkSet],
    tasks,
  };
}

export function formatIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function extractDueDate(text: string, refDate: Date = new Date()): string | null {
  // Explicit ISO date: @2026-11-24, due:2026-11-24, 📅 2026-11-24
  const iso = /(?:@|due:|prazo:|📅\s*)(\d{4}-\d{2}-\d{2})\b/i.exec(text);
  if (iso) return iso[1];

  // Brazilian date dd/mm/yyyy
  const br = /(?:@|due:|prazo:)?(\d{2})\/(\d{2})\/(\d{4})\b/i.exec(text);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;

  const lower = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  if (/\b(hoje|today)\b/.test(lower)) {
    return formatIsoDate(refDate);
  }
  if (/\b(amanha|tomorrow)\b/.test(lower)) {
    const next = new Date(refDate);
    next.setDate(next.getDate() + 1);
    return formatIsoDate(next);
  }
  return null;
}

export function extractPriority(text: string): "high" | "normal" | "low" {
  if (/(?:!alta|!urgente|!p1|!high)\b/i.test(text)) return "high";
  if (/(?:!baixa|!p3|!low)\b/i.test(text)) return "low";
  return "normal";
}

/** Alterna o estado [ ] <-> [x] de uma linha de checklist específica no Markdown. */
export function toggleTaskAtLine(body: string, lineIndex: number, completed?: boolean): string {
  const lines = body.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return body;
  const line = lines[lineIndex];
  const m = /^(\s*[-*+]\s+\[)([ xX])(\]\s+.+)$/.exec(line);
  if (!m) return body;
  const nextCompleted = completed ?? m[2].toLowerCase() !== "x";
  lines[lineIndex] = `${m[1]}${nextCompleted ? "x" : " "}${m[3]}`;
  return lines.join("\n");
}

function escapeYamlString(value: string): string {
  return JSON.stringify(value);
}

export function serializeNoteMarkdown(meta: FrontmatterData, body: string): string {
  const lines: string[] = [
    "---",
    `id: ${escapeYamlString(meta.id)}`,
    `title: ${escapeYamlString(meta.title)}`,
    `notebook: ${escapeYamlString(meta.notebook)}`,
    `pinned: ${meta.pinned ? "true" : "false"}`,
    `archived: ${meta.archived ? "true" : "false"}`,
    `color: ${escapeYamlString(meta.color)}`,
    `source: ${escapeYamlString(meta.source)}`,
    `version: ${meta.version}`,
    `createdAt: ${escapeYamlString(meta.createdAt)}`,
    `updatedAt: ${escapeYamlString(meta.updatedAt)}`,
  ];

  if (meta.conflictOf) {
    lines.push(`conflictOf: ${escapeYamlString(meta.conflictOf)}`);
  }

  if (meta.tags.length > 0) {
    lines.push(`tags: [${meta.tags.map((t) => escapeYamlString(t)).join(", ")}]`);
  } else {
    lines.push("tags: []");
  }

  lines.push("---", "");
  const cleanBody = body.endsWith("\n") ? body : `${body}\n`;
  return `${lines.join("\n")}${cleanBody}`;
}

export function parseNoteMarkdown(raw: string): {
  frontmatter: Partial<FrontmatterData>;
  body: string;
} {
  if (!raw.startsWith("---\n") && !raw.startsWith("---\r\n")) {
    return { frontmatter: {}, body: raw };
  }
  const endIdx = raw.indexOf("\n---", 3);
  if (endIdx === -1) {
    return { frontmatter: {}, body: raw };
  }

  const headerBlock = raw.slice(4, endIdx).trim();
  const bodyStart = raw.indexOf("\n", endIdx + 1);
  const body = bodyStart === -1 ? "" : raw.slice(bodyStart + 1).replace(/^\r?\n/, "");

  const fm: Partial<FrontmatterData> = {};
  for (const line of headerBlock.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const rawVal = line.slice(colon + 1).trim();

    const parseScalar = (v: string): string => {
      if (v.startsWith('"') && v.endsWith('"')) {
        try {
          return String(JSON.parse(v));
        } catch {
          return v.slice(1, -1);
        }
      }
      return v;
    };

    switch (key) {
      case "id":
        fm.id = parseScalar(rawVal);
        break;
      case "title":
        fm.title = parseScalar(rawVal);
        break;
      case "notebook":
        fm.notebook = parseScalar(rawVal);
        break;
      case "color":
        fm.color = parseScalar(rawVal);
        break;
      case "source":
        fm.source = parseScalar(rawVal) as NoteSource;
        break;
      case "createdAt":
        fm.createdAt = parseScalar(rawVal);
        break;
      case "updatedAt":
        fm.updatedAt = parseScalar(rawVal);
        break;
      case "conflictOf":
        fm.conflictOf = parseScalar(rawVal) || null;
        break;
      case "pinned":
        fm.pinned = rawVal === "true";
        break;
      case "archived":
        fm.archived = rawVal === "true";
        break;
      case "version": {
        const n = Number(rawVal);
        if (Number.isFinite(n)) fm.version = n;
        break;
      }
      case "tags": {
        if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
          try {
            const parsed = JSON.parse(rawVal);
            if (Array.isArray(parsed)) {
              fm.tags = parsed.map((x) => normalizeTag(String(x))).filter(Boolean);
            }
          } catch {
            fm.tags = rawVal
              .slice(1, -1)
              .split(",")
              .map((s) => normalizeTag(s.replace(/^["']|["']$/g, "")))
              .filter(Boolean);
          }
        }
        break;
      }
    }
  }

  return { frontmatter: fm, body };
}
