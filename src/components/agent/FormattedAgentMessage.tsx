import type { ReactNode } from "react";

function renderInlineMarkdown(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const raw = match[0];
    if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(
        <strong key={key++} className="font-black text-foreground">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push(
        <strong key={key++} className="font-extrabold text-foreground">
          {raw.slice(1, -1)}
        </strong>,
      );
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push(
        <code
          key={key++}
          className="px-1.5 py-0.5 mx-0.5 rounded-md bg-card border border-border/40 font-mono text-[11px] font-bold tabular-nums text-foreground"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    }
    lastIdx = pattern.lastIndex;
  }

  if (lastIdx < text.length) {
    tokens.push(text.slice(lastIdx));
  }
  return tokens;
}

function isMarkdownDivider(line: string): boolean {
  return /^[-*_]{3,}$/.test(line.trim());
}

function isTableSeparatorRow(cells: string[]): boolean {
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parsePipeRow(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") || !trimmed.includes("|", 1)) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((c) => c.trim());
}

function stripOuterBold(text: string): string {
  const t = text.trim();
  if (t.startsWith("**") && t.endsWith("**") && t.length > 4) {
    return t.slice(2, -2).trim();
  }
  return t;
}

/**
 * Mobile-first Markdown & pipe-table renderer for executive Arabic agent replies.
 * Renders headings, lists, and Markdown tables into structured mobile cards without HTML injection.
 */
export function FormattedAgentMessage({ text }: { text: string }) {
  const lines = String(text || "").split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let idx = 0;
  let blockKey = 0;

  while (idx < lines.length) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      idx++;
      continue;
    }

    if (isMarkdownDivider(trimmed)) {
      blocks.push(<hr key={blockKey++} className="border-border/30 my-1.5" />);
      idx++;
      continue;
    }

    // Markdown pipe table -> compact key-value mobile cards (for 2 cols) or bordered mini-table
    const firstTableRow = parsePipeRow(trimmed);
    if (firstTableRow) {
      const tableRows: string[][] = [];
      while (idx < lines.length) {
        const parsed = parsePipeRow(lines[idx]);
        if (!parsed) break;
        if (!isTableSeparatorRow(parsed)) {
          tableRows.push(parsed);
        }
        idx++;
      }

      if (tableRows.length >= 2) {
        const [header, ...dataRows] = tableRows;
        if (header.length === 2) {
          blocks.push(
            <div
              key={blockKey++}
              className="rounded-xl border border-border/40 bg-card divide-y divide-border/25 overflow-hidden my-1"
            >
              {dataRows.map((row, rIdx) => (
                <div
                  key={rIdx}
                  className="flex items-baseline justify-between gap-3 px-2.5 py-1.5 text-[11px] sm:text-xs"
                >
                  <span className="font-bold text-muted-foreground shrink-0">
                    {stripOuterBold(row[0] ?? "")}
                  </span>
                  <span className="font-black text-foreground text-left tabular-nums break-words">
                    {renderInlineMarkdown(row[1] ?? "")}
                  </span>
                </div>
              ))}
            </div>,
          );
        } else {
          blocks.push(
            <div
              key={blockKey++}
              className="rounded-xl border border-border/40 bg-card overflow-x-auto my-1"
            >
              <table className="w-full text-right text-[11px] border-collapse">
                <thead>
                  <tr className="bg-[var(--surface-elevated)]/70 border-b border-border/30 font-black text-muted-foreground">
                    {header.map((h, cIdx) => (
                      <th key={cIdx} className="py-1.5 px-2 whitespace-nowrap">
                        {stripOuterBold(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/20">
                  {dataRows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {header.map((_, cIdx) => (
                        <td key={cIdx} className="py-1.5 px-2 font-bold tabular-nums">
                          {renderInlineMarkdown(row[cIdx] ?? "")}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>,
          );
        }
        continue;
      }
    }

    // Markdown headings or standalone bold header line ending with colon (e.g. **الخلاصة:**)
    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    const standaloneBoldHeader =
      !headingMatch && /^\*\*[^*]{2,55}:?\*\*[:：]?$/.test(trimmed);
    if (headingMatch || standaloneBoldHeader) {
      const titleText = headingMatch
        ? stripOuterBold(headingMatch[1])
        : trimmed.replace(/\*\*/g, "").trim();
      blocks.push(
        <div
          key={blockKey++}
          className="text-xs sm:text-[13px] font-black text-primary-dark border-r-2 border-primary/60 pr-2 pt-1.5 first:pt-0"
        >
          {titleText}
        </div>,
      );
      idx++;
      continue;
    }

    // Bullet lists (-, *, •)
    if (/^(?:[-*•])\s+/.test(trimmed)) {
      const items: string[] = [];
      while (idx < lines.length) {
        const m = lines[idx].trim().match(/^(?:[-*•])\s+(.+)$/);
        if (!m) break;
        items.push(m[1]);
        idx++;
      }
      blocks.push(
        <ul key={blockKey++} className="space-y-1 pr-1">
          {items.map((item, iIdx) => (
            <li
              key={iIdx}
              className="flex items-start gap-1.5 text-xs sm:text-sm font-semibold leading-relaxed"
            >
              <span className="text-primary font-black mt-0.5 shrink-0">•</span>
              <span className="min-w-0 flex-1 break-words">
                {renderInlineMarkdown(item)}
              </span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Numbered lists (1., 2., ...)
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: Array<{ num: string; text: string }> = [];
      while (idx < lines.length) {
        const m = lines[idx].trim().match(/^(\d+)[.)]\s+(.+)$/);
        if (!m) break;
        items.push({ num: m[1], text: m[2] });
        idx++;
      }
      blocks.push(
        <ol key={blockKey++} className="space-y-1.5 pr-0.5">
          {items.map((item, iIdx) => (
            <li
              key={iIdx}
              className="flex items-start gap-2 text-xs sm:text-sm font-semibold leading-relaxed"
            >
              <span className="min-w-[18px] h-[18px] mt-0.5 rounded-full bg-primary/15 text-primary-dark text-[10px] font-black inline-flex items-center justify-center shrink-0 tabular-nums">
                {item.num}
              </span>
              <span className="min-w-0 flex-1 break-words">
                {renderInlineMarkdown(item.text)}
              </span>
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Standard paragraph line
    blocks.push(
      <p
        key={blockKey++}
        className="text-xs sm:text-sm font-bold leading-relaxed break-words"
      >
        {renderInlineMarkdown(trimmed)}
      </p>,
    );
    idx++;
  }

  return <div className="space-y-1.5">{blocks}</div>;
}
