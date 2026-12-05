/**
 * Daily summary message (4th Telegram message) — DETERMINISTIC, ZERO LLM.
 *
 * A comprehensive summary of the day covering the report's sections
 * (sales, cashflow, inventory), computed ONLY from the report numbers
 * (the engine's CompactContextDigest — same style as the deterministic
 * get_sales_overview / get_cashflow_status / get_inventory_status tools).
 * It NEVER calls the LLM and uses NO LLM key; sending (when enabled) is
 * via the Telegram Bot API with the Telegram bot token.
 *
 * SEPARATE message from the alerts summary, with NO alerts in it: alert
 * details stay in the alerts message. The inventory section carries
 * COUNTS ONLY (critical/low item counts) — no item names, no alert
 * titles. The cashflow overdue count is deliberately left OUT for the
 * same reason (it is an alert-adjacent number; one line can add it if
 * the user asks).
 *
 * EXTENSIBILITY (per-section builder / registry pattern): each section is
 * one contributor function. When a new report section is added later,
 * register ONE new contributor for it — the summary builder itself never
 * needs rewriting. Contributors run in registration order.
 *
 * SENDER / TIMING — CONFIRMED by the user 2026-12-04: the WATCHER,
 * after the day's report stabilises (complete successful watcher cycle),
 * like the alerts summary — because this summarises TODAY, not
 * yesterday. (The builder itself works in the browser too — it only
 * needs the digest + datasets — but the sender is the watcher.)
 *
 * EXACT CONTENT (chosen for an accountant, user-delegated 2026-12-04):
 *  - Sales: date, total sales, invoice count, customer count, collected
 *    (+collection %), total receivables, total qty, top 3 products,
 *    top 3 debtors (by outstanding).
 *  - Cashflow: week, weekly goal, expected, collected (+% of goal),
 *    remaining to goal, customer count, plus the TREASURY reconciliation:
 *    وارد الخزينة (sum of the week's treasury receipts), المحصل
 *    (computed collected), الفرق (in − collected; 0 after the 2026-12-04
 *    flexible-matching fix — this line is the daily proof the fix holds).
 *    NO outflow line: no outflow/masroof records exist in the weekly
 *    treasury data (the list is receipts only, by channel: كاش، ب مصر،
 *    الاهلي، زراعي، تنمية، اتصالات كاش) — nothing is invented. If
 *    outflows are ever recorded in the data, add one line here.
 *  - Inventory: counts ONLY (items, critical, low, avg shortage kg/ton).
 */
import type { CompactContextDigest } from "./types";
import { formatMoneyEn, TELEGRAM_TEXT_LIMIT } from "./telegram-selectors";
import { isExcludedCustomer } from "../excel-parser";
import { isCashNorm, normalizeArabicName } from "../treasury-matching";

export interface DailySummarySection {
  id: string;
  title: string;
  lines: string[];
}

export interface DailySummaryContext {
  digest: CompactContextDigest;
  datasets?: Record<string, unknown>;
}

export type DailySummaryContributor = (
  ctx: DailySummaryContext,
) => DailySummarySection | null;

function pct(rate: number): string {
  if (!Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

/** Latest daily sales report from the raw datasets (for invoice count & top buyer). */
function latestSalesEntry(
  datasets?: Record<string, unknown>,
): { report: Record<string, unknown>; customers: Array<Record<string, unknown>> } | null {
  const sales = datasets?.sales;
  if (!Array.isArray(sales)) return null;
  let latest: {
    report: Record<string, unknown>;
    customers: Array<Record<string, unknown>>;
  } | null = null;
  let latestDate = "";
  for (const rep of sales) {
    const r = (rep as { report?: Record<string, unknown> })?.report;
    const d = String(r?.report_date || "");
    if (r && d && d >= latestDate) {
      latestDate = d;
      latest = {
        report: r,
        customers: Array.isArray((rep as { customers?: unknown })?.customers)
          ? ((rep as { customers: Array<Record<string, unknown>> }).customers)
          : [],
      };
    }
  }
  return latest;
}

/** Treasury inflow (وارد الخزينة): sum of the week's treasury receipts (live or raw). */
function treasuryInflow(datasets?: Record<string, unknown>): number | null {
  const cf = (datasets?.liveCashflow ?? datasets?.cashflow) as
    | { weeklyTreasuryTransactions?: unknown }
    | undefined;
  const tx = cf?.weeklyTreasuryTransactions;
  if (!Array.isArray(tx)) return null;
  return tx.reduce(
    (sum, t) => sum + (Number((t as { amount?: unknown })?.amount) || 0),
    0,
  );
}

function salesContributor(ctx: DailySummaryContext): DailySummarySection | null {
  const s = ctx.digest.sales;
  if (!s) return null;
  const top = (s.topProducts || []).slice(0, 3);
  const debtors = (s.topDebtors || []).slice(0, 3);
  const latestEntry = latestSalesEntry(ctx.datasets);
  const latestReport = latestEntry?.report ?? null;
  const invoiceCount =
    latestReport && latestReport.report_date === s.reportDate
      ? Number(latestReport.invoice_count) || 0
      : 0;
  let topBuyer: { name: string; sales: number } | null = null;
  if (latestEntry && latestReport?.report_date === s.reportDate) {
    for (const c of latestEntry.customers) {
      const name = String(c?.customer_name || "").trim();
      const salesAmt = Number(c?.sales_amount) || 0;
      if (!name || salesAmt <= 0 || isExcludedCustomer(name)) continue;
      if (isCashNorm(normalizeArabicName(name))) continue;
      if (!topBuyer || salesAmt > topBuyer.sales) {
        topBuyer = { name, sales: salesAmt };
      }
    }
  }
  return {
    id: "sales",
    title: "المبيعات",
    lines: [
      `إجمالي المبيعات: ${formatMoneyEn(s.totalSales)} ج.م`,
      ...(invoiceCount > 0
        ? [`عدد الفواتير: ${invoiceCount} — عدد العملاء: ${s.customerCount}`]
        : [`عدد العملاء: ${s.customerCount}`]),
      ...(topBuyer
        ? [`أكبر عميل: ${topBuyer.name} (${formatMoneyEn(topBuyer.sales)} ج.م)`]
        : []),
      `المحصل: ${formatMoneyEn(s.totalCollected)} ج.م (${pct(s.collectionRate)})`,
      `إجمالي المدينين: ${formatMoneyEn(s.totalReceivables)} ج.م`,
      `الكمية: ${formatMoneyEn(s.totalQty)} كجم`,
      ...(top.length
        ? [
            `أعلى الأصناف: ${top
              .map((p) => `${p.name} (${formatMoneyEn(p.amount)} ج.م)`)
              .join("، ")}`,
          ]
        : []),
      ...(debtors.length
        ? [
            `أعلى المدينين: ${debtors
              .map((d) => `${d.name} (${formatMoneyEn(d.outstanding)} ج.م)`)
              .join("، ")}`,
          ]
        : []),
    ],
  };
}

function cashflowContributor(
  ctx: DailySummaryContext,
): DailySummarySection | null {
  const c = ctx.digest.cashflow;
  if (!c) return null;
  const goalPct =
    c.weeklyGoal > 0 ? (c.totalCollected / c.weeklyGoal) * 100 : 0;
  const inflow = treasuryInflow(ctx.datasets);
  const diff = inflow !== null ? inflow - c.totalCollected : null;
  return {
    id: "cashflow",
    title: "الكاش فلو",
    lines: [
      `الأسبوع: ${c.weekStart} إلى ${c.weekEnd}`,
      `المستهدف الأسبوعي: ${formatMoneyEn(c.weeklyGoal)} ج.م`,
      `المتوقع: ${formatMoneyEn(c.totalExpected)} ج.م`,
      `المحصل: ${formatMoneyEn(c.totalCollected)} ج.م (${goalPct.toFixed(1)}% من المستهدف)`,
      `المتبقي للهدف: ${formatMoneyEn(c.remainingToTarget)} ج.م`,
      ...(inflow !== null && diff !== null
        ? [
            `الخزينة — الوارد: ${formatMoneyEn(inflow)} ج.م | الفرق مع المحصل: ${formatMoneyEn(diff)} ج.م`,
          ]
        : []),
      `عدد العملاء: ${c.customerCount}`,
    ],
  };
}

function inventoryContributor(
  ctx: DailySummaryContext,
): DailySummarySection | null {
  const inv = ctx.digest.inventory;
  if (!inv) return null;
  // COUNTS ONLY — no item names, no alert titles (alerts have their own message).
  return {
    id: "inventory",
    title: "المخزون",
    lines: [
      `عدد الأصناف: ${inv.itemCount}`,
      `أصناف حرجة: ${inv.criticalCount} — أصناف منخفضة: ${inv.lowCount}`,
      ...(inv.shortageAvgKgPerTon !== undefined
        ? [`متوسط عجز التوريد: ${inv.shortageAvgKgPerTon.toFixed(2)} كجم/طن`]
        : []),
    ],
  };
}

export function getDefaultDailySummaryContributors(): DailySummaryContributor[] {
  return [salesContributor, cashflowContributor, inventoryContributor];
}

/** Module registry: starts with the three default sections, in order. */
const registry: DailySummaryContributor[] = getDefaultDailySummaryContributors();

/** Add ONE contributor for a new section — no builder rewrite needed. */
export function registerDailySummaryContributor(
  contributor: DailySummaryContributor,
): void {
  registry.push(contributor);
}

/** Test/support hook: restore the registry to the three default sections. */
export function resetDailySummaryContributors(): void {
  registry.length = 0;
  registry.push(...getDefaultDailySummaryContributors());
}

export function getDailySummaryContributors(): DailySummaryContributor[] {
  return [...registry];
}

/**
 * Pure deterministic builder: same digest → same text, no LLM, no I/O.
 * `contributors` defaults to the registry; pass an explicit list to
 * build with a different/isolated set (tests do this).
 */
export function buildDailySummaryText(
  digest: CompactContextDigest,
  datasets?: Record<string, unknown>,
  contributors: DailySummaryContributor[] = getDailySummaryContributors(),
): string {
  const reportDate =
    digest.sales?.reportDate ||
    digest.cashflow?.weekEnd ||
    new Date().toISOString().slice(0, 10);
  const ctx: DailySummaryContext = { digest, datasets };
  const sections: DailySummarySection[] = [];
  for (const contributor of contributors) {
    try {
      const section = contributor(ctx);
      if (section && section.lines.length > 0) sections.push(section);
    } catch (err) {
      // One broken section must never kill the whole summary.
      console.warn(
        `[daily-summary] contributor failed, skipped:`,
        err,
      );
    }
  }
  const lines: string[] = [`ملخص اليوم — ${reportDate}`, ""];
  for (const section of sections) {
    lines.push(`— ${section.title} —`);
    lines.push(...section.lines);
    lines.push("");
  }
  lines.push("التفاصيل في التقرير.");
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
}
