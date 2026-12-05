import type { ReactNode } from "react";
import { Play } from "lucide-react";

export interface AgentCommandAction {
  label: string;
  prompt?: string;
  openTab?: "alerts" | "settings";
}

const TOOL_COMMAND_MAP: Record<string, AgentCommandAction> = {
  get_sales_overview: {
    label: "عرض ملخص المبيعات",
    prompt: "ملخص المبيعات اليوم",
  },
  get_customer_statement: {
    label: "كشف حساب عميل",
    prompt: "كشف حساب أهم العملاء اليوم",
  },
  get_product_price_range: {
    label: "نطاق أسعار الأصناف",
    prompt: "نطاقات أسعار الأصناف اليوم",
  },
  get_sales_anomalies: {
    label: "تنبيهات الأسعار والوحدات",
    prompt: "تنبيهات الأسعار والوحدات",
  },
  get_cashflow_status: {
    label: "تحصيل الكاش فلو الأسبوعي",
    prompt: "تحصيل الكاش فلو الأسبوعي",
  },
  get_cashflow_overdue: {
    label: "فحص متأخري الكاش فلو",
    prompt: "من هم العملاء المتأخرون في الكاش فلو؟",
  },
  get_cashflow_anomalies: {
    label: "عرض تنبيهات الكاش فلو",
    prompt: "عرض تنبيهات الكاش فلو",
  },
  get_inventory_status: {
    label: "أصناف المخزون الحرجة",
    prompt: "أصناف المخزون الحرجة",
  },
  get_inventory_reconciliations: {
    label: "تفاصيل عجز التسويات",
    prompt: "عرض تفاصيل عجز التسويات والمخزون",
  },
  get_source_db_schema: {
    label: "فحص شيتات المصدر",
    prompt: "ما البيانات المتوفرة في الشيتات المصدرية من بداية السنة؟",
  },
  search_source_db: {
    label: "بحث في فواتير السنة",
    prompt: "ابحث في الفواتير المصدرية عن أعلى الحركات",
  },
  query_source_db_sql: {
    label: "تحليل بيانات بداية السنة",
    prompt: "حلل مبيعات الأصناف من بداية السنة من قاعدة المصدر",
  },
  propose_pricing_config_update: {
    label: "تعديل قواعد التسعير",
    openTab: "settings",
  },
  propose_cashflow_goal: {
    label: "مراجعة مستهدف الكاش فلو",
    prompt: "تحصيل الكاش فلو الأسبوعي",
  },
};

const TOOL_TOKEN_REGEX =
  /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`|\b(?:get_sales_overview|get_customer_statement|get_product_price_range|get_sales_anomalies|get_cashflow_status|get_cashflow_overdue|get_cashflow_anomalies|get_inventory_status|get_inventory_reconciliations|get_source_db_schema|search_source_db|query_source_db_sql|propose_pricing_config_update|propose_cashflow_goal)\b)/g;

function renderActionChip(
  action: AgentCommandAction,
  key: number,
  onRunCommand?: (action: AgentCommandAction) => void,
): ReactNode {
  if (!onRunCommand) {
    return (
      <span key={key} className="font-black text-primary-dark">
        {action.label}
      </span>
    );
  }
  return (
    <button
      key={key}
      type="button"
      onClick={() => onRunCommand(action)}
      className="inline-flex items-center gap-1 mx-0.5 px-2.5 py-0.5 min-h-[28px] rounded-full bg-primary/15 border border-primary/40 hover:bg-primary/25 text-primary-dark text-[11px] font-black align-middle cursor-pointer transition-colors"
    >
      <Play className="w-2.5 h-2.5 shrink-0 fill-current" />
      <span>{action.label}</span>
    </button>
  );
}

function renderInlineMarkdown(
  text: string,
  onRunCommand?: (action: AgentCommandAction) => void,
): ReactNode[] {
  const tokens: ReactNode[] = [];
  const pattern = new RegExp(TOOL_TOKEN_REGEX.source, "g");
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push(text.slice(lastIdx, match.index));
    }
    const raw = match[0];
    if (TOOL_COMMAND_MAP[raw]) {
      tokens.push(renderActionChip(TOOL_COMMAND_MAP[raw], key++, onRunCommand));
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      const inner = raw.slice(2, -2);
      if (TOOL_COMMAND_MAP[inner.trim()]) {
        tokens.push(
          renderActionChip(TOOL_COMMAND_MAP[inner.trim()], key++, onRunCommand),
        );
      } else {
        tokens.push(
          <strong key={key++} className="font-black text-foreground">
            {inner}
          </strong>,
        );
      }
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push(
        <strong key={key++} className="font-extrabold text-foreground">
          {raw.slice(1, -1)}
        </strong>,
      );
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      const codeInner = raw.slice(1, -1).trim();
      if (TOOL_COMMAND_MAP[codeInner]) {
        tokens.push(
          renderActionChip(TOOL_COMMAND_MAP[codeInner], key++, onRunCommand),
        );
      } else {
        tokens.push(
          <code
            key={key++}
            className="px-1.5 py-0.5 mx-0.5 rounded-md bg-card border border-border/40 font-mono text-[11px] font-bold tabular-nums text-foreground"
          >
            {codeInner}
          </code>,
        );
      }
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
 * Mobile-first Markdown & interactive command renderer for executive Arabic agent replies.
 * Renders headings, lists, Markdown tables into cards, and executable action chips (`[أزرار: ...]`).
 */
export function FormattedAgentMessage({
  text,
  onRunCommand,
}: {
  text: string;
  onRunCommand?: (action: AgentCommandAction) => void;
}) {
  const lines = String(text || "").split(/\r?\n/);
  const blocks: ReactNode[] = [];
  const extractedButtons: AgentCommandAction[] = [];
  let idx = 0;
  let blockKey = 0;

  while (idx < lines.length) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      idx++;
      continue;
    }

    // Parse `[أزرار: خيار 1 | خيار 2]` into dedicated clickable action buttons
    const buttonsMatch = trimmed.match(/^\[+أزرار[:：]\s*(.+?)\]+$/);
    if (buttonsMatch) {
      const parts = buttonsMatch[1]
        .split("|")
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && !p.includes("إيقاف التوريد"));
      for (const label of parts) {
        extractedButtons.push({
          label,
          prompt: label,
          openTab:
            label.includes("الإعدادات") || label.includes("قواعد التسعير")
              ? "settings"
              : undefined,
        });
      }
      idx++;
      continue;
    }

    if (isMarkdownDivider(trimmed)) {
      blocks.push(<hr key={blockKey++} className="border-border/30 my-1.5" />);
      idx++;
      continue;
    }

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
                    {renderInlineMarkdown(row[1] ?? "", onRunCommand)}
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
                          {renderInlineMarkdown(row[cIdx] ?? "", onRunCommand)}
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
                {renderInlineMarkdown(item, onRunCommand)}
              </span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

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
                {renderInlineMarkdown(item.text, onRunCommand)}
              </span>
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    blocks.push(
      <p
        key={blockKey++}
        className="text-xs sm:text-sm font-bold leading-relaxed break-words"
      >
        {renderInlineMarkdown(trimmed, onRunCommand)}
      </p>,
    );
    idx++;
  }

  return (
    <div className="space-y-1.5">
      {blocks}
      {extractedButtons.length > 0 && onRunCommand && (
        <div className="flex flex-wrap gap-1.5 pt-1.5">
          {extractedButtons.map((btn, bIdx) => (
            <button
              key={bIdx}
              type="button"
              onClick={() => onRunCommand(btn)}
              className="min-h-[34px] px-3 py-1 rounded-full bg-primary/15 border border-primary/40 hover:bg-primary/25 text-primary-dark text-[11px] font-black inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Play className="w-3 h-3 shrink-0 fill-current" />
              <span>{btn.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
