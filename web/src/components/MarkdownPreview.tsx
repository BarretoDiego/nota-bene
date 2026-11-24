import React from "react";

interface Props {
  body: string;
  onOpenWikiLink: (title: string) => void;
  onToggleTaskLine: (lineIndex: number, nextCompleted: boolean) => void;
  onSelectTag: (tag: string) => void;
}

function renderInline(
  text: string,
  onOpenWikiLink: (title: string) => void,
  onSelectTag: (tag: string) => void,
): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const tokenRe =
    /(\[\[([^[\]|#\n]+)(?:\|([^[\]\n]+))?\]\]|\*\*([^*]+)\*\*|`([^`]+)`|(?:^|\s)#([\p{L}\p{N}_/-]{1,48}))/gu;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    if (match[2]) {
      const target = match[2].trim();
      const label = (match[3] || target).trim();
      parts.push(
        <button
          key={key++}
          type="button"
          className="wikilink-btn"
          onClick={() => onOpenWikiLink(target)}
        >
          [[{label}]]
        </button>,
      );
    } else if (match[4]) {
      parts.push(<strong key={key++}>{match[4]}</strong>);
    } else if (match[5]) {
      parts.push(
        <code
          key={key++}
          style={{
            fontFamily: "var(--font-mono)",
            background: "var(--bg-subtle)",
            padding: "1px 5px",
            borderRadius: 5,
            fontSize: "0.88em",
          }}
        >
          {match[5]}
        </code>,
      );
    } else if (match[6]) {
      const leading = match[0].startsWith(" ") ? " " : "";
      const tag = match[6];
      parts.push(leading);
      parts.push(
        <button
          key={key++}
          type="button"
          className="tag-pill"
          style={{ display: "inline", padding: "1px 7px" }}
          onClick={() => onSelectTag(tag)}
        >
          #{tag}
        </button>,
      );
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

export function MarkdownPreview({
  body,
  onOpenWikiLink,
  onToggleTaskLine,
  onSelectTag,
}: Props) {
  const lines = body.split(/\r?\n/);

  return (
    <div className="markdown-preview">
      {lines.map((line, idx) => {
        if (!line.trim()) return <div key={idx} style={{ height: 10 }} />;

        const taskMatch = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === "x";
          return (
            <label
              key={idx}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 9,
                margin: "6px 0",
                cursor: "pointer",
                textDecoration: checked ? "line-through" : "none",
                color: checked ? "var(--text-soft)" : "var(--text)",
              }}
            >
              <input
                type="checkbox"
                className="task-checkbox"
                checked={checked}
                onChange={() => onToggleTaskLine(idx, !checked)}
              />
              <span>{renderInline(taskMatch[2], onOpenWikiLink, onSelectTag)}</span>
            </label>
          );
        }

        if (line.startsWith("### ")) {
          return <h3 key={idx}>{renderInline(line.slice(4), onOpenWikiLink, onSelectTag)}</h3>;
        }
        if (line.startsWith("## ")) {
          return <h2 key={idx}>{renderInline(line.slice(3), onOpenWikiLink, onSelectTag)}</h2>;
        }
        if (line.startsWith("# ")) {
          return <h1 key={idx}>{renderInline(line.slice(2), onOpenWikiLink, onSelectTag)}</h1>;
        }
        if (/^\s*[-*+]\s+/.test(line)) {
          return (
            <div key={idx} style={{ paddingLeft: 16, margin: "4px 0" }}>
              • {renderInline(line.replace(/^\s*[-*+]\s+/, ""), onOpenWikiLink, onSelectTag)}
            </div>
          );
        }
        return (
          <p key={idx} style={{ margin: "6px 0" }}>
            {renderInline(line, onOpenWikiLink, onSelectTag)}
          </p>
        );
      })}
    </div>
  );
}
