import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  parseNoteMarkdown,
  serializeNoteMarkdown,
  slugify,
  type FrontmatterData,
} from "./markdown.js";

/**
 * Camada de persistência local-first em arquivos Markdown legíveis em disco (sem lock-in).
 * Cada nota é salva em `<vaultDir>/<notebook-slug>/<note-slug>--<shortId>.md`.
 */
export class MarkdownVault {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true });
  }

  computeRelativePath(notebookSlug: string, title: string, noteId: string): string {
    const safeNotebook = slugify(notebookSlug || "caixa-de-entrada");
    const safeTitle = slugify(title || "sem-titulo");
    const shortId = createHash("sha256").update(noteId).digest("hex").slice(0, 32);
    return join(safeNotebook, `${safeTitle}--${shortId}.md`);
  }

  writeNoteFile(
    meta: FrontmatterData,
    body: string,
    previousRelPath?: string | null,
  ): string {
    const relPath = this.computeRelativePath(meta.notebook, meta.title, meta.id);
    const absPath = this.safeResolve(relPath);
    mkdirSync(dirname(absPath), { recursive: true });

    const markdown = serializeNoteMarkdown(meta, body);
    const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, markdown, "utf8");
    renameSync(tmpPath, absPath);

    // Se a nota mudou de título ou de caderno, remove o arquivo anterior para não duplicar no disco
    if (previousRelPath && previousRelPath !== relPath) {
      this.deleteNoteFile(previousRelPath);
    }

    return relPath;
  }

  deleteNoteFile(relPath: string | null | undefined): void {
    if (!relPath) return;
    try {
      const absPath = this.safeResolve(relPath);
      if (existsSync(absPath)) {
        unlinkSync(absPath);
      }
    } catch {
      // Ignora caso o arquivo já tenha sido removido manualmente
    }
  }

  readNoteFile(relPath: string): { frontmatter: Partial<FrontmatterData>; body: string } | null {
    try {
      const absPath = this.safeResolve(relPath);
      if (!existsSync(absPath)) return null;
      const raw = readFileSync(absPath, "utf8");
      return parseNoteMarkdown(raw);
    } catch {
      return null;
    }
  }

  /** Percorre recursivamente o vault e retorna todos os arquivos `.md` encontrados. */
  scanAllFiles(): Array<{
    relPath: string;
    notebookSlug: string;
    frontmatter: Partial<FrontmatterData>;
    body: string;
  }> {
    const results: Array<{
      relPath: string;
      notebookSlug: string;
      frontmatter: Partial<FrontmatterData>;
      body: string;
    }> = [];

    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const relPath = relative(this.rootDir, full);
          const segments = relPath.split(/[\\/]/);
          const notebookSlug = segments.length > 1 ? segments[0] : "caixa-de-entrada";
          const raw = readFileSync(full, "utf8");
          const parsed = parseNoteMarkdown(raw);
          results.push({
            relPath,
            notebookSlug,
            frontmatter: parsed.frontmatter,
            body: parsed.body,
          });
        }
      }
    };

    walk(this.rootDir);
    return results;
  }

  private safeResolve(relPath: string): string {
    const abs = resolve(this.rootDir, relPath);
    if (!abs.startsWith(this.rootDir)) {
      throw new Error("Path traversal blocked in MarkdownVault");
    }
    return abs;
  }
}
