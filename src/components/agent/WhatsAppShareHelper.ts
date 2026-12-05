import type {
  AgentAnomaly,
  AgentQueryResult,
  AlertSeverity,
  ExportRowRecord,
  ExportRowValue,
  ExportTableSpec,
} from "@/lib/agent/types";
import { fmtNumber } from "@/lib/formatters";

const SEVERITY_LABELS: Record<AlertSeverity, string> = {
  danger: "🔴 حرج",
  warning: "🟡 تحذير",
  info: "🔵 معلومة",
};

function formatCellValue(val: ExportRowValue, type?: string): string {
  if (val === null || val === undefined || val === "") return "—";
  if (typeof val === "boolean") return val ? "نعم" : "لا";
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return "—";
    if (type === "currency") {
      return `${fmtNumber(val, Math.abs(val) >= 100 ? 0 : 2)} ج.م`;
    }
    if (type === "percent") {
      const pct = Math.abs(val) <= 1 ? val * 100 : val;
      return `${pct.toFixed(1)}%`;
    }
    return fmtNumber(val, Number.isInteger(val) ? 0 : 2);
  }
  return String(val);
}

function formatTableBlock(table: ExportTableSpec, maxRows = 12): string[] {
  const lines: string[] = [];
  if (table.title) {
    lines.push(`📊 *${table.title}*`);
  }
  if (table.subtitle) {
    lines.push(table.subtitle);
  }

  if (table.kpis && table.kpis.length > 0) {
    lines.push("");
    for (const kpi of table.kpis) {
      const kpiVal =
        typeof kpi.value === "number" ? fmtNumber(kpi.value, 2) : kpi.value;
      lines.push(`• ${kpi.label}: *${kpiVal}*`);
    }
  }

  if (table.rows.length > 0 && table.columns.length > 0) {
    lines.push("");
    const previewRows = table.rows.slice(0, maxRows);
    const [primaryCol, ...otherCols] = table.columns;

    previewRows.forEach((row: ExportRowRecord, idx: number) => {
      const headVal = formatCellValue(row[primaryCol.key], primaryCol.type);
      const rest = otherCols
        .slice(0, 4)
        .map(
          (col) => `${col.header}: ${formatCellValue(row[col.key], col.type)}`,
        )
        .join(" | ");
      lines.push(`${idx + 1}. *${headVal}*${rest ? ` — ${rest}` : ""}`);
    });

    if (table.rows.length > maxRows) {
      lines.push(
        `... وعدد ${fmtNumber(table.rows.length - maxRows)} صف إضافي (التفاصيل الكاملة في ملف Excel / PDF).`,
      );
    }
  }

  if (table.totalsRow && table.columns.length > 0) {
    const totalsText = table.columns
      .map((col) => {
        const v = table.totalsRow?.[col.key];
        if (v === undefined || v === null || v === "") return null;
        return `${col.header}: ${formatCellValue(v, col.type)}`;
      })
      .filter(Boolean)
      .join(" | ");
    if (totalsText) {
      lines.push("");
      lines.push(`📌 *الإجمالي:* ${totalsText}`);
    }
  }

  return lines;
}

/**
 * Formats an ExportTableSpec into clean RTL Arabic text suitable for WhatsApp.
 */
export function formatTableSpecForWhatsApp(
  table: ExportTableSpec,
  maxRows = 12,
): string {
  const lines = formatTableBlock(table, maxRows);
  lines.push("");
  lines.push("— شركة النور للأعلاف");
  return lines.join("\n").trim();
}

/**
 * Formats a single anomaly card into concise RTL Arabic WhatsApp text.
 */
export function formatSingleAnomalyForWhatsApp(anomaly: AgentAnomaly): string {
  const badge = SEVERITY_LABELS[anomaly.severity] ?? "🔔 تنبيه";
  const parts: string[] = [`${badge} *${anomaly.title}*`, anomaly.message];

  const metaParts: string[] = [];
  if (anomaly.customerName) metaParts.push(`العميل: ${anomaly.customerName}`);
  if (anomaly.productName) metaParts.push(`الصنف: ${anomaly.productName}`);
  if (anomaly.date) metaParts.push(`التاريخ: ${anomaly.date}`);
  if (typeof anomaly.deviationPct === "number") {
    const sign = anomaly.deviationPct > 0 ? "+" : "";
    metaParts.push(`الانحراف: ${sign}${anomaly.deviationPct.toFixed(1)}%`);
  }
  if (metaParts.length > 0) {
    parts.push(`• ${metaParts.join(" | ")}`);
  }

  return parts.join("\n");
}

/**
 * Formats a list of AgentAnomaly items into an executive Arabic WhatsApp brief.
 */
export function formatAnomaliesForWhatsApp(
  anomalies: AgentAnomaly[],
  title = "ملخص تنبيهات الرقابة الذكية",
  maxItems = 15,
): string {
  const lines: string[] = [`🔔 *${title}*`];

  if (!anomalies.length) {
    lines.push("لا توجد تنبيهات نشطة حالياً.");
    return lines.join("\n");
  }

  const dangerCount = anomalies.filter((a) => a.severity === "danger").length;
  const warningCount = anomalies.filter((a) => a.severity === "warning").length;
  const infoCount = anomalies.filter((a) => a.severity === "info").length;

  lines.push(
    `الإجمالي: *${fmtNumber(anomalies.length)}* (🔴 حرج: ${dangerCount} | 🟡 تحذير: ${warningCount} | 🔵 ملاحظة: ${infoCount})`,
  );
  lines.push("");

  for (const item of anomalies.slice(0, maxItems)) {
    lines.push(formatSingleAnomalyForWhatsApp(item));
    lines.push("");
  }

  if (anomalies.length > maxItems) {
    lines.push(
      `... وعدد ${fmtNumber(anomalies.length - maxItems)} تنبيه إضافي داخل لوحة المساعد.`,
    );
  }

  lines.push("— شركة النور للأعلاف");
  return lines.join("\n").trim();
}

/**
 * Converts Markdown formatting inside AI replies into clean mobile-ready WhatsApp syntax.
 * Replaces `**bold**` with `*bold*`, strips headings/dividers, and converts pipe tables into `• key: value`.
 */
function formatAgentTextForWhatsApp(raw: string): string {
  const toolLabels: Record<string, string> = {
    get_sales_overview: "ملخص المبيعات",
    get_customer_statement: "كشف حساب عميل",
    get_product_price_range: "نطاق أسعار الصنف",
    get_sales_anomalies: "تنبيهات الأسعار والوحدات",
    get_cashflow_status: "تحصيل الكاش فلو",
    get_cashflow_overdue: "متأخرو الكاش فلو",
    get_cashflow_anomalies: "تنبيهات الكاش فلو",
    get_inventory_status: "حالة المخزون",
    get_inventory_reconciliations: "عجز التسويات",
    get_source_db_schema: "فحص الشيتات المصدرية",
    search_source_db: "بحث الفواتير المصدرية",
    query_source_db_sql: "تحليل بيانات السنة",
    propose_pricing_config_update: "تعديل قواعد التسعير",
    propose_cashflow_goal: "تعديل مستهدف الكاش فلو",
  };
  const out: string[] = [];
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length > 0 && out[out.length - 1] !== "") out.push("");
      continue;
    }
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^\[+أزرار[:：]\s*.+?\]+$/.test(trimmed)) continue;

    if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
      const cells = trimmed
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (cells.length >= 2) {
        const cleaned = cells.map((c) => c.replace(/\*\*/g, "").replace(/`/g, "").trim());
        if (cleaned[0] === "العنصر" && cleaned[1] === "القيمة") continue;
        out.push(`• ${cleaned[0]}: *${cleaned.slice(1).join(" — ")}*`);
      }
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      out.push(`*${headingMatch[1].replace(/\*\*/g, "").trim()}*`);
      continue;
    }

    const normalized = trimmed
      .replace(/^-\s+/, "• ")
      .replace(/\*\*([^*]+)\*\*/g, "*$1*")
      .replace(/`([^`]+)`/g, "$1")
      .replace(
        /\b(?:get_sales_overview|get_customer_statement|get_product_price_range|get_sales_anomalies|get_cashflow_status|get_cashflow_overdue|get_cashflow_anomalies|get_inventory_status|get_inventory_reconciliations|get_source_db_schema|search_source_db|query_source_db_sql|propose_pricing_config_update|propose_cashflow_goal)\b/g,
        (m) => toolLabels[m] ?? m,
      );
    out.push(normalized);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Formats an AgentQueryResult into clean RTL Arabic WhatsApp text.
 */
export function formatQueryResultForWhatsApp(
  result: AgentQueryResult,
  question?: string,
): string {
  const lines: string[] = [];

  if (question && question.trim()) {
    lines.push(`❓ *${question.trim()}*`);
  }

  if (result.answer) {
    lines.push(formatAgentTextForWhatsApp(result.answer));
  }

  if (result.kpis && result.kpis.length > 0) {
    lines.push("");
    for (const kpi of result.kpis) {
      lines.push(`• ${kpi.label}: *${kpi.value}*`);
    }
  }

  if (result.table && result.table.rows.length > 0) {
    lines.push("");
    lines.push(...formatTableBlock(result.table, 10));
  } else if (result.workbook?.tables?.[0]) {
    lines.push("");
    lines.push(...formatTableBlock(result.workbook.tables[0], 10));
  }

  if (result.anomalies && result.anomalies.length > 0) {
    lines.push("");
    lines.push(`⚠️ *أبرز التنبيهات (${result.anomalies.length}):*`);
    for (const a of result.anomalies.slice(0, 5)) {
      lines.push(
        `• ${SEVERITY_LABELS[a.severity]} ${a.title}: ${a.message}`,
      );
    }
  }

  lines.push("");
  lines.push("— المساعد المالي الذكي | شركة النور للأعلاف");
  return lines.join("\n").trim();
}

/**
 * Unified formatter accepting AgentQueryResult, AgentAnomaly[], or ExportTableSpec.
 */
export function formatWhatsAppSummary(
  input: AgentQueryResult | AgentAnomaly[] | ExportTableSpec,
  titleOrQuestion?: string,
): string {
  if (Array.isArray(input)) {
    return formatAnomaliesForWhatsApp(input, titleOrQuestion);
  }
  if ("columns" in input && "rows" in input) {
    return formatTableSpecForWhatsApp(input);
  }
  return formatQueryResultForWhatsApp(input, titleOrQuestion);
}

/**
 * Copies formatted Arabic text to clipboard with execCommand fallback for restricted browsers.
 */
export async function copyWhatsAppSummary(text: string): Promise<boolean> {
  if (!text || typeof window === "undefined") return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback to textarea selection copy below
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.left = "-9999px";
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Opens WhatsApp Web / App share intent with RTL Arabic summary text.
 */
export function openWhatsAppShare(text: string): void {
  if (!text || typeof window === "undefined") return;
  const maxSafeChars = 3500;
  const payload =
    text.length > maxSafeChars
      ? `${text.slice(0, maxSafeChars - 40)}\n\n... (تم اختصار الرسالة لحد الرابط)`
      : text;
  const url = `https://wa.me/?text=${encodeURIComponent(payload)}`;
  window.open(url, "_blank", "noopener,noreferrer");
}
