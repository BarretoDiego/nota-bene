import type { Note, TaskItem } from "../types";

export function slugify(input: string): string {
  return (
    input
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "nota"
  );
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

export function extractLocalMetadata(
  noteId: string,
  noteTitle: string,
  notebookId: string,
  body: string,
  extraTags: string[] = [],
  allNotes: Note[] = [],
): {
  tags: string[];
  links: Array<{ targetTitle: string; targetNoteId: string | null }>;
  tasks: TaskItem[];
} {
  const withoutCode = body.replace(/```[\s\S]*?```/g, "");
  const tagSet = new Set(extraTags.map(normalizeTag).filter(Boolean));
  const tagRe = /(?:^|[\s,(])#([\p{L}\p{N}_/-]{1,48})/gu;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(withoutCode)) !== null) {
    const t = normalizeTag(m[1]);
    if (t) tagSet.add(t);
  }

  const linkSet = new Set<string>();
  const linkRe = /\[\[([^[\]|#\n]+)(?:#[^[\]|]+)?(?:\|[^[\]\n]+)?\]\]/g;
  while ((m = linkRe.exec(withoutCode)) !== null) {
    const target = m[1].trim();
    if (target) linkSet.add(target);
  }
  const links = [...linkSet].map((targetTitle) => {
    const targetSlug = slugify(targetTitle);
    const match = allNotes.find(
      (n) => !n.deletedAt && (n.slug === targetSlug || n.title.toLowerCase() === targetTitle.toLowerCase()),
    );
    return { targetTitle, targetNoteId: match?.id ?? null };
  });

  const tasks: TaskItem[] = [];
  const lines = body.split(/\r?\n/);
  const todayIso = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowIso = tomorrow.toISOString().slice(0, 10);

  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const tm = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (!tm) continue;
    const text = tm[2].trim();
    const iso = /(?:@|due:|prazo:)(\d{4}-\d{2}-\d{2})\b/i.exec(text);
    let dueDate: string | null = iso ? iso[1] : null;
    if (!dueDate && /\bhoje\b/i.test(text)) dueDate = todayIso;
    if (!dueDate && /\bamanh[aã]\b/i.test(text)) dueDate = tomorrowIso;
    const priority = /(?:!alta|!urgente|!p1)\b/i.test(text)
      ? "high"
      : /(?:!baixa|!p3)\b/i.test(text)
        ? "low"
        : "normal";
    tasks.push({
      id: `${noteId}:${i}`,
      noteId,
      noteTitle,
      notebookId,
      lineIndex: i,
      text,
      completed: tm[1].toLowerCase() === "x",
      dueDate,
      priority,
    });
  }

  return { tags: [...tagSet].sort(), links, tasks };
}

export function toggleMarkdownTaskLine(body: string, lineIndex: number, completed?: boolean): string {
  const lines = body.split(/\r?\n/);
  if (lineIndex < 0 || lineIndex >= lines.length) return body;
  const m = /^(\s*[-*+]\s+\[)([ xX])(\]\s+.+)$/.exec(lines[lineIndex]);
  if (!m) return body;
  const next = completed ?? m[2].toLowerCase() !== "x";
  lines[lineIndex] = `${m[1]}${next ? "x" : " "}${m[3]}`;
  return lines.join("\n");
}
