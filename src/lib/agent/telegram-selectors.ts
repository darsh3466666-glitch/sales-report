/**
 * Telegram alerts — pure selectors & formatters (no DOM, no Firestore, no fetch).
 *
 * Single source of truth for the three Telegram messages, shared by:
 *  - the browser daily sender (`telegram-daily-sender.ts`, VIP + due-today)
 *  - the watcher Node script (`scripts/compute_alerts_for_watcher.ts`,
 *    alerts summary text for the Python watcher)
 *  - the verification script (`scripts/verify_telegram_alerts.ts`)
 *
 * Locked design (user, 2026-12-04 — do not change without his go-ahead):
 *  - VIP stopped: historical sales > 100,000 EGP, collection ratio 80–100%,
 *    stopped >= 60 days. Sales/collection are computed from the customer's
 *    FULL history BEFORE they stopped — NOT from the last 60 days, because a
 *    customer who stopped 60 days ago has 0 sales in the last 60 days and
 *    the old churn rule (top-20% of 60d revenue, replaced 2026-12-05 by
 *    the late-customers rule) misses them.
 *    The late-customers rule has no 112-day cap either: the full
 *    merged sales history is used, otherwise e.g. الحاج / ابراهيم ابو سريع
 *    (last purchase 2026-07-20) would be dropped.
 *  - VIP repeat policy (CONFIRMED by the user 2026-12-04): do NOT repeat
 *    daily. A message is sent only when a NEW VIP customer first crosses
 *    the 60-day threshold, keyed per customer + last-purchase date in the
 *    sent-log (vipStoppageKey). An unchanged list is NEVER resent.
 *    If a listed VIP buys again, his stoppage ends; if he later stops
 *    again for 60+ days, that is a NEW stoppage (new last-purchase date
 *    → new key) and he is alerted again. No separate "bought again"
 *    message is sent — its contents were never defined; ask the user
 *    before adding one.
 *  - "Last purchase" = last report date with sales_amount > 0. Collection-only
 *    rows (sales 0, collected > 0) do NOT count as a purchase.
 *  - "Required" for a VIP = his CURRENT outstanding balance: cashflow
 *    masterCustomers.currentBalance, falling back to the outstanding_amount
 *    on his most recent sales-report row. The master lookup is by
 *    FLEXIBLE name matching (resolveMasterBalance): exact normalized
 *    match first, else the treasury flexible scorer (scoreTreasuryMatch,
 *    both directions, >= 68) — because the same customer is spelled
 *    differently in sales history and in the master list (alias spellings).
 *    The collection ratio is computed on the PER-SPELLING sales history
 *    only and must NOT be recomputed on merged alias rows: merging
 *    ايمن منصور's two spellings gives collected 150,000 vs sales 118,500
 *    (ratio 126% > 100% — he is also paying old prev_balance debt) and
 *    would wrongly exclude him.
 *  - VIP ordering (user, 2026-12-04 — corrected, overrides BOTH earlier
 *    orderings): historical sales volume descending, then collection
 *    ratio descending, then absence duration descending as a further
 *    tie-break only. The HIGHER the sales and the STRONGER the collection,
 *    the higher the priority — so the user can call them back to win them
 *    back. Required amount plays NO part in the VIP sort: VIP and
 *    collection customers are two different things. VIP is about a good
 *    customer who stopped buying (future sales lost), NOT about the money
 *    he owes. Collection (due-today) is about money owed now, and required
 *    amount correctly orders THAT list only. Required amount is still
 *    DISPLAYED for each VIP (his current balance, see above) — as
 *    information only, never as a sort key.
 *    Due-today ordering is UNCHANGED: required amount descending.
 *  - Due-today: the weekly cashflow `customers` list ONLY (not
 *    masterCustomers — it holds 2024 due dates and empty due dates).
 *    Required = remaining (expected − collected) on that list.
 *  - Alert priority is NEVER re-implemented here: the summary formatter
 *    only re-uses `compareAlertsByPriority` from ./types.
 */
import {
  compareAlertsByPriority,
  type AgentAnomaly,
  type CashflowDueOverdueRow,
  type CashflowLateRow,
  type CashflowVipRow,
  type ExportTableSpec,
} from "./types";
import { normalizeArabicName } from "./anomaly-engine";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  FLEXIBLE_MASTER_MIN_SCORE,
  getCustomerIdentityVariants,
  isCashNorm,
  resolveCustomerIdentity,
  resolveMasterBalance,
  resolveMasterCustomerMatch,
} from "../treasury-matching";

export { FLEXIBLE_MASTER_MIN_SCORE, resolveMasterBalance };

/* ------------------------------------------------------------------ */
/* Locked thresholds                                                   */
/* ------------------------------------------------------------------ */

export const VIP_MIN_HISTORICAL_SALES = 100_000;
export const VIP_MIN_COLLECTION_RATIO = 0.8;
export const VIP_MAX_COLLECTION_RATIO = 1.0;
export const VIP_MIN_STOPPED_DAYS = 60;
/** Recoverable VIP ceiling for morning Telegram (older churn moves out of daily noise). */
export const VIP_MAX_STOPPED_DAYS = 180;
/** Telegram Late filter: strictly < 60d (zero overlap with VIP) & meaningful sales >= 50k. */
export const LATE_TELEGRAM_MAX_ABSENCE_DAYS = 59;
export const LATE_TELEGRAM_MIN_SALES = 50_000;
export const LATE_DUAL_RISK_BALANCE = 10_000;
export const DAILY_TELEGRAM_HOUR = 10;
export const DAILY_TELEGRAM_MINUTE = 45;
export const ALERTS_SUMMARY_DETAIL_COUNT = 5;
export const DUE_TODAY_DETAIL_CAP = 80;
export const TELEGRAM_TEXT_LIMIT = 4000;
export const TELEGRAM_CAPTION_LIMIT = 1024;

const MS_PER_DAY = 86_400_000;

function parseIsoDateMs(dateStr: string): number {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : NaN;
}

function daysBetween(fromDate: string, toDate: string): number {
  const from = parseIsoDateMs(fromDate);
  const to = parseIsoDateMs(toDate);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return NaN;
  return Math.round((to - from) / MS_PER_DAY);
}

function toDateStr(d: Date | string): string {
  if (typeof d === "string") return d.slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatMoneyEn(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function isSettledNotes(notes?: string): boolean {
  const s = String(notes || "");
  return s.includes("عميل خالص") || s.includes("تم التصفية");
}

/* ------------------------------------------------------------------ */
/* VIP / stopped customers                                             */
/* ------------------------------------------------------------------ */

export interface VipStoppedCustomer {
  customerName: string;
  totalSales: number;
  totalCollected: number;
  collectionRatio: number;
  lastPurchaseDate: string;
  firstPurchaseDate?: string;
  orderCount?: number;
  avgMonthlySales?: number;
  daysStopped: number;
  recoveryTier?: "مهم" | "متوسط" | "أرشيف";
  /** Current outstanding balance (master currentBalance, else last outstanding). */
  requiredAmount: number;
  lastOutstanding: number;
}

export interface VipSelectOptions {
  /** Optional upper cap (e.g. 180 days for recoverable morning VIP Telegram). */
  maxStoppedDays?: number;
}

export function latestSalesReportDate(salesReports: unknown): string {
  if (!Array.isArray(salesReports)) return "";
  let latest = "";
  for (const rep of salesReports) {
    const d = String(
      (rep as { report?: { report_date?: unknown } })?.report?.report_date || "",
    ).slice(0, 10);
    if (d && d > latest) latest = d;
  }
  return latest;
}

export interface VipSelectorInput {
  /** Merged sales reports (datasets.sales): [{ report: { report_date }, customers: [...] }] */
  salesReports?: unknown;
  /** Live or raw cashflow object containing masterCustomers: [...] */
  cashflow?: unknown;
}

/* ------------------------------------------------------------------ */
/* Computer-priority send window (browser messages)                    */
/* ------------------------------------------------------------------ */

/** Mobile openings wait this long after 10:45 so the computer sends first. */
export const MOBILE_SEND_DELAY_MINUTES = 15;

/** Minutes elapsed since the daily 10:45 AM send window start (negative before 10:45). */
export function minutesSinceDailyStart(now: Date): number {
  return (
    (now.getHours() - DAILY_TELEGRAM_HOUR) * 60 +
    (now.getMinutes() - DAILY_TELEGRAM_MINUTE)
  );
}

/**
 * Pure send-window gate for the browser messages (VIP + due-today + late).
 * Desktop (work PC) openings send immediately at/after 10:45.
 * Mobile openings wait until 11:00 — by then the shared sent-log
 * (Firestore ai_settings/telegram_sent) shows whether the computer
 * already sent; if it did, the phone never resends; if not, the first
 * phone opening at/after 11:00 sends. One message is sent once only.
 */
export function isDailySendWindow(now: Date, isDesktop: boolean): boolean {
  const elapsed = minutesSinceDailyStart(now);
  if (elapsed < 0) return false;
  if (isDesktop) return true;
  return elapsed >= MOBILE_SEND_DELAY_MINUTES;
}

/**
 * VIP sort (user, 2026-12-04 — corrected): historical sales desc, then
 * collection ratio desc, then absence duration desc (tie-break only).
 * Required amount is deliberately NOT in this comparator: a VIP's value
 * here is the future sales lost, not the money he owes. Exported so the
 * verify script can test the rule directly on synthetic customers.
 */
export function compareVipStoppedCustomers(
  a: VipStoppedCustomer,
  b: VipStoppedCustomer,
): number {
  return (
    b.totalSales - a.totalSales ||
    b.collectionRatio - a.collectionRatio ||
    b.daysStopped - a.daysStopped
  );
}

export function selectVipStoppedCustomers(
  input: VipSelectorInput,
  today: Date | string,
  opts?: VipSelectOptions,
): VipStoppedCustomer[] {
  const todayStr = toDateStr(today);
  const reports = Array.isArray(input.salesReports) ? input.salesReports : [];

  interface Hist {
    displayName: string;
    totalSales: number;
    totalCollected: number;
    maxPrevBalance: number;
    firstPurchaseDate: string;
    lastPurchaseDate: string;
    orderDates: Set<string>;
    lastRowDate: string;
    lastOutstanding: number;
  }
  const hist = new Map<string, Hist>();

  for (const rep of reports) {
    const repDate = String(
      (rep as { report?: { report_date?: unknown } })?.report?.report_date || "",
    );
    if (!repDate) continue;
    const customers = (rep as { customers?: unknown })?.customers;
    if (!Array.isArray(customers)) continue;
    for (const c of customers) {
      const rawName = String(
        (c as { customer_name?: unknown })?.customer_name || "",
      ).trim();
      if (!rawName) continue;
      if (isExcludedCustomer(rawName)) continue;
      const baseName = resolveCustomerIdentity(rawName);
      const masterMatch = resolveMasterCustomerMatch(baseName, input.cashflow);
      const name = masterMatch ? masterMatch.name : baseName;
      if (isCashNorm(normalizeArabicName(name))) continue;
      const norm = normalizeArabicName(name);
      if (!norm) continue;
      const sales = Number((c as { sales_amount?: unknown })?.sales_amount) || 0;
      const collected =
        Number((c as { collected_amount?: unknown })?.collected_amount) || 0;
      const prevBal =
        Number((c as { prev_balance?: unknown })?.prev_balance) || 0;
      const outstanding =
        Number((c as { outstanding_amount?: unknown })?.outstanding_amount) || 0;

      let e = hist.get(norm);
      if (!e) {
        e = {
          displayName: name,
          totalSales: 0,
          totalCollected: 0,
          maxPrevBalance: 0,
          firstPurchaseDate: "",
          lastPurchaseDate: "",
          orderDates: new Set<string>(),
          lastRowDate: "",
          lastOutstanding: 0,
        };
        hist.set(norm, e);
      }
      e.totalSales += sales;
      e.totalCollected += collected;
      if (prevBal > e.maxPrevBalance) {
        e.maxPrevBalance = prevBal;
      }
      // Most recent row overall (any sales/collection activity) wins for
      // the outstanding fallback. `>=` keeps the later row on same-date ties.
      if (!e.lastRowDate || repDate >= e.lastRowDate) {
        e.lastRowDate = repDate;
        e.lastOutstanding = outstanding;
      }
      // A purchase is a row with sales > 0 only — collection-only rows
      // (sales 0, collected > 0) do not move the last-purchase date.
      if (sales > 0) {
        e.orderDates.add(repDate);
        if (!e.firstPurchaseDate || repDate < e.firstPurchaseDate) {
          e.firstPurchaseDate = repDate;
        }
        if (!e.lastPurchaseDate || repDate > e.lastPurchaseDate) {
          e.lastPurchaseDate = repDate;
        }
      }
    }
  }

  const out: VipStoppedCustomer[] = [];
  for (const [, e] of hist) {
    if (!e.lastPurchaseDate) continue;
    const daysStopped = daysBetween(e.lastPurchaseDate, todayStr);
    if (!Number.isFinite(daysStopped) || daysStopped < VIP_MIN_STOPPED_DAYS) {
      continue;
    }
    if (
      opts?.maxStoppedDays !== undefined &&
      daysStopped > opts.maxStoppedDays
    ) {
      continue;
    }
    if (e.totalSales <= VIP_MIN_HISTORICAL_SALES) continue;
    if (e.totalSales <= 0) continue;
    const rawRatio = e.totalCollected / e.totalSales;
    if (rawRatio < VIP_MIN_COLLECTION_RATIO) continue;
    // Allow >100% collection ratio ONLY when covered by old prev_balance payments
    // (e.g. ايمن منصور paying prior debt), instead of keeping his identity split.
    if (rawRatio > VIP_MAX_COLLECTION_RATIO) {
      if (
        e.maxPrevBalance <= 0 ||
        e.totalCollected > e.totalSales + e.maxPrevBalance + 1
      ) {
        continue;
      }
    }
    const ratio = Math.min(VIP_MAX_COLLECTION_RATIO, rawRatio);
    const masterBal = resolveMasterBalance(e.displayName, input.cashflow);
    const rawRequired =
      masterBal !== undefined ? masterBal : e.lastOutstanding;
    const requiredAmount =
      Math.abs(rawRequired) < 1 ? 0 : Math.round(rawRequired);
    const activeSpanDays = Math.max(
      30,
      daysBetween(e.firstPurchaseDate || e.lastPurchaseDate, e.lastPurchaseDate),
    );
    const avgMonthlySales = Math.round(e.totalSales / (activeSpanDays / 30));
    const recoveryTier: VipStoppedCustomer["recoveryTier"] =
      daysStopped <= 120 ? "مهم" : daysStopped <= 180 ? "متوسط" : "أرشيف";
    out.push({
      customerName: e.displayName,
      totalSales: e.totalSales,
      totalCollected: e.totalCollected,
      collectionRatio: ratio,
      lastPurchaseDate: e.lastPurchaseDate,
      firstPurchaseDate: e.firstPurchaseDate,
      orderCount: e.orderDates.size,
      avgMonthlySales,
      daysStopped,
      recoveryTier,
      requiredAmount,
      lastOutstanding: e.lastOutstanding,
    });
  }

  out.sort(compareVipStoppedCustomers);
  return out;
}

/* ------------------------------------------------------------------ */
/* Due-today + overdue collection                                      */
/* ------------------------------------------------------------------ */

export interface DueTodayCustomer {
  customerName: string;
  currentBalance: number;
  expectedAmount: number;
  collectedFromSheet: number;
  totalCollected: number;
  collectedCash: number;
  collectedBank: number;
  collectedSheet: number;
  /** expected − collected, as recorded on the weekly list (`remaining`). */
  requiredAmount: number;
  dueDate: string;
  /** True when dueDate === todayStr. */
  isDueToday: boolean;
  /** True when dueDate < todayStr (past-due collection). */
  isOverdue: boolean;
  isPinned: boolean;
  rate: number;
  statusLabel: "لم يسدد" | "جزئي" | "مسدد" | "لا يوجد استحقاق";
  notes: string;
}

export interface DueTodaySelection {
  customers: DueTodayCustomer[];
  totalRequired: number;
  dueTodayCount: number;
  overdueCount: number;
  overflowCount: number;
  overflowTotal: number;
}

function isBankCustomerPure(customerName: string, notes?: string): boolean {
  const normName = normalizeArabicName(customerName || "").toLowerCase();
  const normNotes = String(notes || "").toLowerCase();
  return (
    normName.includes("يونس") ||
    normName.includes("عبدالتواب") ||
    normName.includes("عبد التواب") ||
    normName.includes("عيد التواب") ||
    normName.includes("ميدوم") ||
    normName.includes("ايه بي ديري") ||
    normName.includes("ديري") ||
    normName.includes("الخيرات") ||
    normName.includes("بنك") ||
    normNotes.includes("بنك") ||
    normNotes.includes("تحويل")
  );
}

function isBankPaymentPure(typeOrDesc?: string, description?: string): boolean {
  const normType = String(typeOrDesc || "").trim().toLowerCase();
  const normDesc = String(description || "").trim().toLowerCase();
  const isPureCash =
    /^(كاش|نقدي|نقدى|نقدية|نقديه|خزينة|خزينه|cash)$/i.test(normType) &&
    !/بنك|bank|تحويل|ايداع|إيداع|شيك|سويفت|swift|انستاباي|instapay|ب[\s_.]?مصر|تنمي[ةه]|زراع[يى]|[أا]هل[يى]|قاهر[ةه]|cib|qnb/i.test(normDesc);
  if (isPureCash) return false;
  const bankPatterns = [
    /بنك/,
    /bank/i,
    /ب[\s_.]?مصر/,
    /تنمي[ةه]/,
    /زراع[يى]/,
    /[أا]هل[يى]/,
    /قاهر[ةه]/,
    /[إا]سكندري[ةه]/,
    /cib/i,
    /تجار[يى]/,
    /qnb/i,
    /قطر/,
    /فيصل/,
    /برك[ةه]/,
    /[أا]بو[\s_.]?ظب[يى]/,
    /adib/i,
    /عرب[يى][\s_.]?[أا]فريق[يى]/,
    /aaib/i,
    /تحويل/,
    /[إا]يداع/,
    /شيك/,
    /سويفت|swift/i,
    /انستاباي|instapay/i,
    /حساب/,
  ];
  for (const pat of bankPatterns) {
    if (pat.test(normType) || pat.test(normDesc)) return true;
  }
  if (normType && !/^(كاش|نقدي|نقدى|نقدية|نقديه|خزينة|خزينه|cash)$/i.test(normType)) {
    return true;
  }
  return false;
}

function normalizeStatusLabel(
  rawStatus: unknown,
  expectedAmount: number,
  totalCollected: number,
  remaining: number,
): "لم يسدد" | "جزئي" | "مسدد" | "لا يوجد استحقاق" {
  const s = String(rawStatus || "").trim();
  if (s === "لم يسدد") return "لم يسدد";
  if (s === "جزئي") return "جزئي";
  if (s === "مكتمل" || s === "فائض" || s === "مسدد") return "مسدد";
  if (s === "لا يوجد استحقاق") return "لا يوجد استحقاق";
  if (expectedAmount <= 0 && totalCollected <= 0) return "لا يوجد استحقاق";
  if (totalCollected <= 0) return "لم يسدد";
  if (remaining <= 0 || totalCollected >= expectedAmount) return "مسدد";
  return "جزئي";
}

function statusSortRank(status: DueTodayCustomer["statusLabel"]): number {
  switch (status) {
    case "لم يسدد":
      return 1;
    case "جزئي":
      return 2;
    case "مسدد":
      return 3;
    default:
      return 4;
  }
}

export function selectDueTodayCustomers(
  cashflow: unknown,
  today: Date | string,
): DueTodaySelection {
  const todayStr = toDateStr(today);
  const list = (cashflow as { customers?: unknown })?.customers;
  const raw: unknown[] = Array.isArray(list) ? list : [];

  const matched: Array<DueTodayCustomer & { origIndex: number }> = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const c = raw[idx] as Record<string, unknown>;
    const dueDate = String(c?.dueDate || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || dueDate > todayStr) continue;
    const isDueToday = dueDate === todayStr;
    const isOverdueDate = dueDate < todayStr;
    const notes = String(c?.notes || "");
    if (isOverdueDate && isSettledNotes(notes)) continue;

    const expectedAmount = Number(c?.expectedAmount) || 0;
    const collectedFromSheetRaw = Number(c?.collectedFromSheet);
    const collectedFromSheet = Number.isFinite(collectedFromSheetRaw)
      ? collectedFromSheetRaw
      : 0;
    const collectedFromTreasuryRaw = Number(c?.collectedFromTreasury);
    const collectedFromTreasury = Number.isFinite(collectedFromTreasuryRaw)
      ? collectedFromTreasuryRaw
      : 0;
    const totalCollectedRaw = Number(
      c?.totalCollected ?? c?.collectedFromSheet,
    );
    const totalCollected = Number.isFinite(totalCollectedRaw)
      ? totalCollectedRaw
      : collectedFromSheet;

    const rawRem = c?.remaining;
    const hasRemaining =
      rawRem !== null && rawRem !== undefined && rawRem !== "";
    const remainingNum = hasRemaining ? Number(rawRem) : NaN;
    const remaining = Number.isFinite(remainingNum)
      ? remainingNum
      : expectedAmount - totalCollected;
    const requiredAmount = Math.max(0, remaining);

    const rawRate = Number(c?.rate);
    const rate = Number.isFinite(rawRate)
      ? rawRate
      : expectedAmount > 0
        ? totalCollected / expectedAmount
        : 0;

    // Mirror CashFlowTable "اليوم والمتأخرين" filter exactly:
    // - due_today: c.dueDate === todayStr (ALL statuses: unpaid, partial, paid)
    // - overdue: c.dueDate < todayStr && c.remaining > 0 && c.rate < 0.9
    const isOverdue = isOverdueDate && remaining > 0 && rate < 0.9;
    if (!isDueToday && !isOverdue) continue;

    const customerName = String(c?.customerName || "").trim();
    let collectedCash = 0;
    let collectedBank = 0;
    const txs = c?.treasuryTransactions;
    if (Array.isArray(txs) && txs.length > 0) {
      for (const tx of txs) {
        const t = tx as { type?: string; description?: string; amount?: number };
        if (isBankPaymentPure(t.type, t.description)) {
          collectedBank += Number(t.amount) || 0;
        } else {
          collectedCash += Number(t.amount) || 0;
        }
      }
    } else if (collectedFromTreasury > 0) {
      if (isBankCustomerPure(customerName, notes)) {
        collectedBank = collectedFromTreasury;
      } else {
        collectedCash = collectedFromTreasury;
      }
    }
    const collectedSheet = Math.max(0, totalCollected - collectedFromTreasury);

    const statusLabel = normalizeStatusLabel(
      c?.status,
      expectedAmount,
      totalCollected,
      remaining,
    );
    const origIndex = Number.isFinite(Number(c?.index)) ? Number(c.index) : idx + 1;

    matched.push({
      customerName,
      currentBalance: Number(c?.currentBalance) || 0,
      expectedAmount,
      collectedFromSheet,
      totalCollected,
      collectedCash,
      collectedBank,
      collectedSheet,
      requiredAmount,
      dueDate,
      isDueToday,
      isOverdue,
      isPinned: Boolean(c?.isPinned),
      rate,
      statusLabel,
      notes,
      origIndex,
    });
  }

  // Mirror CashFlowTable default sort:
  // status (لم يسدد -> جزئي -> مسدد) -> expectedAmount desc -> totalCollected desc -> dueDate asc -> index asc
  matched.sort((a, b) => {
    const statusDiff = statusSortRank(a.statusLabel) - statusSortRank(b.statusLabel);
    if (statusDiff !== 0) return statusDiff;
    const expectedDiff = (b.expectedAmount || 0) - (a.expectedAmount || 0);
    if (expectedDiff !== 0) return expectedDiff;
    const collectedDiff = (b.totalCollected || 0) - (a.totalCollected || 0);
    if (collectedDiff !== 0) return collectedDiff;
    const dateDiff = (a.dueDate || "9999-99-99").localeCompare(
      b.dueDate || "9999-99-99",
    );
    if (dateDiff !== 0) return dateDiff;
    return a.origIndex - b.origIndex;
  });

  const cleaned: DueTodayCustomer[] = matched.map(({ origIndex: _i, ...rest }) => rest);
  const totalRequired = cleaned.reduce((s, c) => s + c.requiredAmount, 0);
  const dueTodayCount = cleaned.filter((c) => c.isDueToday).length;
  const overdueCount = cleaned.length - dueTodayCount;
  const detailed = cleaned.slice(0, DUE_TODAY_DETAIL_CAP);
  const overflow = cleaned.slice(DUE_TODAY_DETAIL_CAP);
  return {
    customers: detailed,
    totalRequired,
    dueTodayCount,
    overdueCount,
    overflowCount: overflow.length,
    overflowTotal: overflow.reduce((s, c) => s + c.requiredAmount, 0),
  };
}

/* ------------------------------------------------------------------ */
/* Late customers (متأخرون عن موعد الشراء) — user decision 2026-12-05 */
/* ------------------------------------------------------------------ */

/**
 * One late customer, converted from an anomaly-engine `late_customers`
 * anomaly (same rule, same list as the in-report alert — the engine is
 * the single source of truth; see anomaly-engine.ts step (e2)):
 * any customer late past his normal buying time, full merged history,
 * >= 2 order dates, daysSinceLastPurchase > max(14, 2 * median gap).
 */
export interface LateCustomer {
  customerName: string;
  lastPurchaseDate: string;
  /** Days since last purchase (vs latest report date). */
  daysStopped: number;
  /** Median days between his orders (his "normal time"). */
  medianGapDays: number;
  /** daysStopped − medianGapDays: how late past his usual time. */
  daysOverdue: number;
  /** Historical sales across the full merged history. */
  totalSales: number;
  /** Current outstanding balance (Master_Data or latest sales balance). */
  currentBalance: number;
  orderCount?: number;
  riskTier?: "خطر مزدوج" | "فرصة مبيعات";
  inDueSheet?: boolean;
}

/** Detailed rows shown in the late-customers table (same cap as due-today). */
export const LATE_DETAIL_CAP = 20;

export function lateCustomerFromAnomaly(
  a: AgentAnomaly,
): LateCustomer | null {
  if (a.category !== "late_customers") return null;
  const name = String(a.customerName || a.entityName || "").trim();
  const meta = (a.meta ?? {}) as Record<string, unknown>;
  const lastPurchaseDate = String(meta.lastPurchaseDate || "").slice(0, 10);
  const daysStopped = Number(meta.daysSinceLastPurchase);
  const medianGapDays = Number(meta.medianOrderGapDays);
  const daysOverdue = Number(meta.daysOverdue);
  const totalSales = Number(meta.totalSales);
  const orderCountRaw = Number(meta.orderCount);
  const balRaw = Number(meta.currentBalance ?? 0);
  const currentBalance = Number.isFinite(balRaw) ? balRaw : 0;
  if (
    !name ||
    !lastPurchaseDate ||
    !Number.isFinite(daysStopped) ||
    !Number.isFinite(medianGapDays) ||
    !Number.isFinite(daysOverdue) ||
    !Number.isFinite(totalSales)
  ) {
    return null;
  }
  return {
    customerName: name,
    lastPurchaseDate,
    daysStopped,
    medianGapDays,
    daysOverdue,
    totalSales,
    currentBalance,
    orderCount: Number.isFinite(orderCountRaw) ? orderCountRaw : undefined,
    riskTier: currentBalance > LATE_DUAL_RISK_BALANCE ? "خطر مزدوج" : "فرصة مبيعات",
  };
}

/**
 * Telegram Late selector (actionable immediate recovery):
 * - Strictly < 60 days stopped (zero overlap with VIP 60–180d!)
 * - Historical sales >= 50,000 EGP (meaningful buyers only)
 * - Tags customers already listed in today's due/overdue cashflow sheet
 * - Sorted: dual-risk (balance > 10k) first, then historical sales desc
 */
export function selectLateCustomersForTelegram(
  anomalies: AgentAnomaly[],
  dueCustomers: DueTodayCustomer[] = [],
): LateCustomer[] {
  const dueNorms = new Set(
    dueCustomers
      .map((c) => normalizeArabicName(resolveCustomerIdentity(c.customerName)))
      .filter(Boolean),
  );
  const list = anomalies
    .map((a) => lateCustomerFromAnomaly(a))
    .filter((c): c is LateCustomer => c !== null)
    .filter(
      (c) =>
        c.daysStopped <= LATE_TELEGRAM_MAX_ABSENCE_DAYS &&
        c.totalSales >= LATE_TELEGRAM_MIN_SALES,
    )
    .map((c) => {
      const norm = normalizeArabicName(resolveCustomerIdentity(c.customerName));
      return {
        ...c,
        riskTier:
          c.currentBalance > LATE_DUAL_RISK_BALANCE
            ? ("خطر مزدوج" as const)
            : ("فرصة مبيعات" as const),
        inDueSheet: Boolean(norm && dueNorms.has(norm)),
      };
    });

  list.sort((a, b) => {
    const rA = a.riskTier === "خطر مزدوج" ? 1 : 2;
    const rB = b.riskTier === "خطر مزدوج" ? 1 : 2;
    if (rA !== rB) return rA - rB;
    return b.totalSales - a.totalSales || b.currentBalance - a.currentBalance;
  });
  return list;
}

/* ------------------------------------------------------------------ */
/* Table specs (bot chat table shape → rendered as image or fallback)  */
/* ------------------------------------------------------------------ */

export function selectVipArchiveCustomers(
  input: VipSelectorInput,
  today: Date | string,
): VipStoppedCustomer[] {
  return selectVipStoppedCustomers(input, today).filter(
    (c) => c.daysStopped > VIP_MAX_STOPPED_DAYS,
  );
}

export function monthlyVipArchiveSentKey(dateStr: string): string {
  return `vip_archive:${dateStr.slice(0, 7)}`;
}

export function buildVipArchiveTableSpec(
  customers: VipStoppedCustomer[],
  dateStr: string,
): ExportTableSpec {
  const base = buildVipTableSpec(customers, dateStr);
  return {
    ...base,
    id: `vip_archive_${dateStr.slice(0, 7)}`,
    title: `أرشيف عملاء VIP القدامى (> 6 شهور) — ${dateStr}`,
    subtitle: `${customers.length} عميل متوقف منذ أكثر من 180 يوماً — إجمالي مبيعات تاريخية ${formatMoneyEn(customers.reduce((s, c) => s + c.totalSales, 0))} ج.م`,
    variant: "cashflow-vip-archive",
    vipRows: (base.vipRows ?? []).map((r) => ({ ...r, recoveryTier: "أرشيف" })),
  };
}

export function formatVipArchiveTextBlock(
  customers: VipStoppedCustomer[],
  dateStr: string,
): string {
  const lines: string[] = [
    `أرشيف عملاء VIP القدامى (> 6 شهور) — ${dateStr}`,
    `${customers.length} عميل — إجمالي مبيعات تاريخية ${formatMoneyEn(customers.reduce((s, c) => s + c.totalSales, 0))} ج.م`,
    "",
  ];
  customers.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.customerName}`);
    lines.push(`آخر شراء: ${c.lastPurchaseDate} | غياب: ${c.daysStopped} يوم | طلبات: ${c.orderCount ?? 0}`);
    lines.push(`مبيعات تاريخية: ${formatMoneyEn(c.totalSales)} | تحصيل: ${Math.round(c.collectionRatio * 100)}%`);
    lines.push("");
  });
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
}

export function buildVipTableSpec(
  customers: VipStoppedCustomer[],
  dateStr: string,
  /** Total VIPs currently stopped (may exceed the listed NEW ones). */
  totalCurrentlyStopped?: number,
): ExportTableSpec {
  const hotCount = customers.filter((c) => (c.recoveryTier ?? (c.daysStopped <= 120 ? "مهم" : "متوسط")) === "مهم").length;
  const medCount = customers.length - hotCount;
  const vipRows: CashflowVipRow[] = customers.map((c, i) => ({
    rank: i + 1,
    customerName: c.customerName,
    currentBalance: Math.round(c.requiredAmount || 0),
    totalSales: Math.round(c.totalSales),
    avgMonthlySales: Math.round(c.avgMonthlySales ?? c.totalSales / 12),
    orderCount: c.orderCount ?? 0,
    collectionRatio: c.collectionRatio,
    lastPurchaseDate: c.lastPurchaseDate,
    daysStopped: c.daysStopped,
    recoveryTier:
      c.recoveryTier ??
      (c.daysStopped <= 120 ? "مهم" : c.daysStopped <= 180 ? "متوسط" : "أرشيف"),
  }));
  const breakdown =
    customers.length > 0 && (hotCount > 0 || medCount > 0)
      ? ` (${hotCount} مهم 60–120 يوم${medCount > 0 ? ` + ${medCount} متوسط 121–180 يوم` : ""})`
      : "";
  return {
    id: `vip_stopped_${dateStr}`,
    title: `عملاء VIP متوقفون قابلون للاسترجاع — ${dateStr}`,
    subtitle:
      `${customers.length} عميل${breakdown}` +
      (totalCurrentlyStopped !== undefined &&
      totalCurrentlyStopped > customers.length
        ? ` — من إجمالي ${totalCurrentlyStopped} متوقف حالياً`
        : ""),
    variant: "cashflow-vip",
    vipRows,
    columns: [
      { key: "rank", header: "م", type: "number", align: "center" },
      { key: "balance", header: "الرصيد الحالي", type: "currency", align: "center" },
      { key: "customer", header: "العميل", type: "string", align: "right" },
      { key: "sales", header: "مبيعات تاريخية", type: "currency", align: "center" },
      { key: "avgMonthly", header: "متوسط/شهر", type: "currency", align: "center" },
      { key: "orders", header: "الطلبات", type: "number", align: "center" },
      { key: "collection", header: "التحصيل", type: "percent", align: "center" },
      { key: "lastPurchase", header: "آخر شراء / الغياب", type: "string", align: "center" },
      { key: "tier", header: "الاسترجاع", type: "string", align: "center" },
    ],
    rows: vipRows.map((r) => ({
      rank: r.rank,
      balance: r.currentBalance,
      customer: r.customerName,
      sales: r.totalSales,
      avgMonthly: r.avgMonthlySales,
      orders: r.orderCount,
      collection: `${Math.round(r.collectionRatio * 100)}%`,
      lastPurchase: `${r.lastPurchaseDate} (${r.daysStopped} يوم)`,
      tier: r.recoveryTier,
    })),
    totalsRow: {
      rank: "",
      balance: vipRows.reduce((s, r) => s + r.currentBalance, 0),
      customer: "الإجمالي",
      sales: vipRows.reduce((s, r) => s + r.totalSales, 0),
      avgMonthly: vipRows.reduce((s, r) => s + r.avgMonthlySales, 0),
      orders: vipRows.reduce((s, r) => s + r.orderCount, 0),
      collection: "",
      lastPurchase: "",
      tier: "",
    },
    generatedAt: dateStr,
  };
}

export function buildLateTableSpec(
  customers: LateCustomer[],
  dateStr: string,
): ExportTableSpec {
  const detailed = customers.slice(0, LATE_DETAIL_CAP);
  const overflow = customers.slice(LATE_DETAIL_CAP);
  const totalSales = customers.reduce((s, c) => s + c.totalSales, 0);
  const totalBalance = customers.reduce((s, c) => s + (c.currentBalance || 0), 0);
  const dualCount = customers.filter(
    (c) => (c.riskTier ?? (c.currentBalance > LATE_DUAL_RISK_BALANCE ? "خطر مزدوج" : "فرصة مبيعات")) === "خطر مزدوج",
  ).length;
  const salesOnlyCount = customers.length - dualCount;
  const lateRows: CashflowLateRow[] = detailed.map((c, i) => ({
    rank: i + 1,
    customerName: c.customerName,
    currentBalance: Math.round(c.currentBalance || 0),
    totalSales: Math.round(c.totalSales),
    orderCount: c.orderCount ?? 0,
    lastPurchaseDate: c.lastPurchaseDate,
    daysStopped: c.daysStopped,
    medianGapDays: Math.round(c.medianGapDays * 10) / 10,
    daysOverdue: c.daysOverdue,
    riskTier:
      c.riskTier ??
      (c.currentBalance > LATE_DUAL_RISK_BALANCE ? "خطر مزدوج" : "فرصة مبيعات"),
    inDueSheet: Boolean(c.inDueSheet),
  }));
  const breakdown =
    customers.length > 0
      ? ` (${dualCount} خطر مزدوج + ${salesOnlyCount} فرصة مبيعات)`
      : "";
  return {
    id: `late_customers_${dateStr}`,
    title: `عملاء متأخرون عن موعد الشراء — ${dateStr}`,
    subtitle:
      `${customers.length} عميل${breakdown}` +
      (overflow.length > 0
        ? ` — موضح أدناه أعلى ${LATE_DETAIL_CAP} فقط`
        : ""),
    variant: "cashflow-late",
    lateRows,
    columns: [
      { key: "rank", header: "م", type: "number", align: "center" },
      { key: "balance", header: "الرصيد الحالي", type: "currency", align: "center" },
      { key: "customer", header: "العميل", type: "string", align: "right" },
      { key: "sales", header: "مبيعات تاريخية", type: "currency", align: "center" },
      { key: "lastPurchase", header: "آخر شراء", type: "date", align: "center" },
      { key: "daysStopped", header: "الغياب / المعتاد", type: "string", align: "center" },
      { key: "daysOverdue", header: "التأخير", type: "string", align: "center" },
      { key: "priority", header: "الأولوية", type: "string", align: "center" },
    ],
    rows: lateRows.map((r) => ({
      rank: r.rank,
      balance: r.currentBalance,
      customer: r.customerName,
      sales: r.totalSales,
      lastPurchase: r.lastPurchaseDate,
      daysStopped: `${r.daysStopped} / ${r.medianGapDays} يوم`,
      daysOverdue: `${r.daysOverdue} يوم`,
      priority: r.riskTier,
    })),
    totalsRow: {
      rank: "",
      balance: Math.round(totalBalance),
      customer: "الإجمالي",
      sales: Math.round(totalSales),
      lastPurchase: "",
      daysStopped: "",
      daysOverdue: "",
      priority: "",
    },
    generatedAt: dateStr,
  };
}

function dueBreakdownLabel(selection: DueTodaySelection): string {
  const { dueTodayCount, overdueCount } = selection;
  if (dueTodayCount > 0 && overdueCount > 0) {
    return ` (${dueTodayCount} اليوم + ${overdueCount} متأخر)`;
  }
  if (overdueCount > 0) return " (متأخر)";
  return "";
}

export function buildDueTodayTableSpec(
  selection: DueTodaySelection,
  dateStr: string,
): ExportTableSpec {
  const totalCount = selection.customers.length + selection.overflowCount;
  const breakdown = dueBreakdownLabel(selection);
  const dueOverdueRows: CashflowDueOverdueRow[] = selection.customers.map(
    (c, i) => ({
      rank: i + 1,
      customerName: c.customerName,
      currentBalance: Math.round(c.currentBalance),
      expectedAmount: Math.round(c.expectedAmount),
      totalCollected: Math.round(c.totalCollected),
      collectedCash: Math.round(c.collectedCash),
      collectedBank: Math.round(c.collectedBank),
      collectedSheet: Math.round(c.collectedSheet),
      dueDate: c.dueDate,
      isDueToday: c.isDueToday,
      isOverdue: c.isOverdue,
      isPinned: c.isPinned,
      rate: c.rate,
      statusLabel: c.statusLabel,
      remaining: Math.round(c.requiredAmount),
      notes: c.notes,
    }),
  );
  return {
    id: `due_today_${dateStr}`,
    title: `تحصيل اليوم والمتأخرون — ${dateStr}`,
    subtitle:
      `${totalCount} عميل${breakdown} — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م` +
      (selection.overflowCount > 0
        ? ` — موضح أدناه أعلى ${DUE_TODAY_DETAIL_CAP} فقط`
        : ""),
    variant: "cashflow-due-overdue",
    dueOverdueRows,
    columns: [
      { key: "rank", header: "م", type: "number", align: "center" },
      { key: "balance", header: "الرصيد الحالي", type: "currency", align: "center" },
      { key: "customer", header: "العميل", type: "string", align: "right" },
      { key: "expected", header: "المتوقع", type: "currency", align: "center" },
      { key: "collected", header: "المحصل", type: "currency", align: "center" },
      { key: "dueDate", header: "موعد السداد", type: "string", align: "center" },
      { key: "rate", header: "نسبة السداد", type: "percent", align: "center" },
      { key: "status", header: "حالة السداد", type: "string", align: "center" },
    ],
    rows: selection.customers.map((c, i) => ({
      rank: i + 1,
      balance: Math.round(c.currentBalance),
      customer: c.customerName,
      expected: Math.round(c.expectedAmount),
      collected: Math.round(c.totalCollected),
      dueDate: c.isDueToday ? `${c.dueDate} اليوم` : c.dueDate,
      rate: `${(c.rate * 100).toFixed(1)}%`,
      status: c.statusLabel,
    })),
    generatedAt: dateStr,
  };
}

/* ------------------------------------------------------------------ */
/* Text formats (summary + per-customer fallback blocks)               */
/* ------------------------------------------------------------------ */

export function formatVipSummaryText(
  customers: VipStoppedCustomer[],
  dateStr: string,
  /** Total VIPs currently stopped (may exceed the listed NEW ones). */
  totalCurrentlyStopped?: number,
): string {
  const extra =
    totalCurrentlyStopped !== undefined &&
    totalCurrentlyStopped > customers.length
      ? `\nإجمالي المتوقفين حالياً: ${totalCurrentlyStopped} عميل.`
      : "";
  return (
    `عملاء VIP متوقفون جدد — ${dateStr}\n` +
    `${customers.length} عميل${extra}\n` +
    `التفاصيل في صورة الجدول المرفقة.`
  ).slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatVipTextBlock(
  customers: VipStoppedCustomer[],
  dateStr: string,
  /** Total VIPs currently stopped (may exceed the listed NEW ones). */
  totalCurrentlyStopped?: number,
): string {
  const lines: string[] = [
    `عملاء VIP متوقفون جدد — ${dateStr}`,
    `${customers.length} عميل`,
    ...(totalCurrentlyStopped !== undefined &&
    totalCurrentlyStopped > customers.length
      ? [`إجمالي المتوقفين حالياً: ${totalCurrentlyStopped} عميل.`]
      : []),
    "",
  ];
  customers.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.customerName}`);
    lines.push(
      `آخر شراء: ${c.lastPurchaseDate} | غياب: ${c.daysStopped} يوم`,
    );
    lines.push(
      `مبيعات تاريخية: ${formatMoneyEn(c.totalSales)} | تحصيل: ${Math.round(c.collectionRatio * 100)}%`,
    );
    lines.push("");
  });
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatDueTodaySummaryText(
  selection: DueTodaySelection,
  dateStr: string,
): string {
  const totalCount = selection.customers.length + selection.overflowCount;
  const breakdown = dueBreakdownLabel(selection);
  return (
    `تحصيل اليوم والمتأخرون — ${dateStr}\n` +
    `${totalCount} عميل${breakdown} — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م\n` +
    `التفاصيل في صورة الجدول المرفقة.`
  ).slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatDueTodayTextBlock(
  selection: DueTodaySelection,
  dateStr: string,
): string {
  const totalCount = selection.customers.length + selection.overflowCount;
  const breakdown = dueBreakdownLabel(selection);
  const header = [
    `تحصيل اليوم والمتأخرون — ${dateStr}`,
    `${totalCount} عميل${breakdown} — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م`,
    "",
  ].join("\n");

  const blocks: string[] = [];
  let usedLen = header.length;
  let omittedCount = selection.overflowCount;
  let omittedTotal = selection.overflowTotal;

  for (let i = 0; i < selection.customers.length; i++) {
    const c = selection.customers[i]!;
    const blockLines = [
      `${i + 1}. ${c.customerName}`,
      `الاستحقاق: ${c.dueDate} (${c.isOverdue ? "متأخر" : "اليوم"}) | الرصيد: ${formatMoneyEn(c.currentBalance)} | المطلوب: ${formatMoneyEn(c.requiredAmount)}`,
      ...(c.notes.trim() ? [`ملاحظة: ${c.notes.trim()}`] : []),
    ];
    const block = blockLines.join("\n") + "\n\n";
    // Reserve room for an overflow footer line if needed.
    if (usedLen + block.length > TELEGRAM_TEXT_LIMIT - 120) {
      for (let j = i; j < selection.customers.length; j++) {
        omittedCount += 1;
        omittedTotal += selection.customers[j]!.requiredAmount;
      }
      break;
    }
    blocks.push(block);
    usedLen += block.length;
  }

  let out = header + "\n" + blocks.join("");
  if (omittedCount > 0) {
    out += `و ${omittedCount} عملاء آخرين بإجمالي ${formatMoneyEn(omittedTotal)} ج.م`;
  }
  return out.trim().slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatLateSummaryText(
  customers: LateCustomer[],
  dateStr: string,
): string {
  const overflow = customers.length - Math.min(customers.length, LATE_DETAIL_CAP);
  return (
    `عملاء متأخرون عن موعد الشراء — ${dateStr}\n` +
    `${customers.length} عميل` +
    (overflow > 0 ? ` — موضح في الجدول أعلى ${LATE_DETAIL_CAP} فقط` : "") +
    `\nالتفاصيل في صورة الجدول المرفقة.`
  ).slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatLateTextBlock(
  customers: LateCustomer[],
  dateStr: string,
): string {
  const detailed = customers.slice(0, LATE_DETAIL_CAP);
  const overflow = customers.slice(LATE_DETAIL_CAP);
  const lines: string[] = [
    `عملاء متأخرون عن موعد الشراء — ${dateStr}`,
    `${customers.length} عميل`,
    "",
  ];
  detailed.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.customerName}`);
    lines.push(
      `الرصيد: ${formatMoneyEn(c.currentBalance || 0)} | آخر شراء: ${c.lastPurchaseDate} | غياب: ${c.daysStopped} يوم | متوسط الفترة: ${Math.round(c.medianGapDays * 10) / 10} يوم`,
    );
    lines.push(
      `متأخر عن موعده: ${c.daysOverdue} يوم | مبيعات تاريخية: ${formatMoneyEn(c.totalSales)}`,
    );
    lines.push("");
  });
  if (overflow.length > 0) {
    lines.push(
      `و ${overflow.length} عملاء آخرين بإجمالي مبيعات تاريخية ${formatMoneyEn(overflow.reduce((s, c) => s + c.totalSales, 0))} ج.م`,
    );
  }
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
}

/* ------------------------------------------------------------------ */
/* Alerts summary (watcher) — danger + warning only, report priority   */
/* ------------------------------------------------------------------ */

const CATEGORY_LABELS: Record<string, string> = {
  unit_error: "خطأ وحدة",
  price_deviation: "انحراف سعر",
  market_shift: "تغيّر سوق",
  late_customers: "متأخر عن موعد الشراء",
  reconciliation: "تسوية",
  cashflow: "كاش فلو",
  // Computed-cashflow overdue list (NOT the removed old per-customer
  // overdue cards — that detector was deleted 2026-12-03 and stays deleted).
  cashflow_overdue: "متأخر تحصيل",
  inventory: "مخزون",
};

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category;
}

/**
 * One grouped summary message. Input must already be the NEW alerts for
 * this cycle (sent-log filtering happens in the caller) and sorted by
 * `compareAlertsByPriority` — the engine sorts them that way.
 * Only danger + warning are included (user decision 2026-12-04, point 4).
 *
 * Inventory shortages ARE included, by severity (inventory-adapter.ts):
 *  - critical stock = danger (مخزون حرج) → included
 *  - low stock = warning (مخزون منخفض) → included
 *  - near-lead = info (قرب حد التوريد) → EXCLUDED
 *  - idle items = info (أصناف راكدة) → EXCLUDED
 * Reconciliation shortage alerts are GONE entirely: high-deficit was
 * cancelled 2026-12-03 and moderate was removed 2026-12-04 — the adapter
 * emits no inv_recon_* anomaly at all now. No new inventory alert type
 * is added here.
 * Verified on the 2026-12-03 sample after the removal: 16 inventory
 * alerts in the summary (3 critical, 4 low, 9 invoice price drift) and
 * the only info alerts (near-lead + idle) excluded.
 */
export function formatAlertsSummaryText(
  anomalies: AgentAnomaly[],
  reportDate: string,
): string {
  const relevant = anomalies.filter(
    (a) => a.severity === "danger" || a.severity === "warning",
  );
  const dangerCount = relevant.filter((a) => a.severity === "danger").length;
  const warningCount = relevant.filter(
    (a) => a.severity === "warning",
  ).length;
  const sorted = [...relevant].sort(compareAlertsByPriority);
  const detail = sorted.slice(0, ALERTS_SUMMARY_DETAIL_COUNT);
  const rest = sorted.slice(ALERTS_SUMMARY_DETAIL_COUNT);

  const lines: string[] = [
    `تنبيهات التقرير — ${reportDate}`,
    `خطر: ${dangerCount} | تحذير: ${warningCount}`,
    "",
  ];
  for (const a of detail) {
    const sev = a.severity === "danger" ? "خطر" : "تحذير";
    lines.push(`[${sev}] ${a.title}`);
  }
  if (rest.length > 0) {
    const grouped = new Map<string, number>();
    for (const a of rest) {
      grouped.set(a.category, (grouped.get(a.category) ?? 0) + 1);
    }
    const parts = Array.from(grouped.entries()).map(
      ([cat, n]) => `${categoryLabel(cat)}: ${n}`,
    );
    lines.push("");
    lines.push(`باقي التنبيهات (${rest.length}): ${parts.join("، ")}`);
  }
  lines.push("");
  lines.push("افتح التقرير للتفاصيل.");
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
}

/* ------------------------------------------------------------------ */
/* Sent-log helpers (pure) — the stores live in telegram-sent-log.ts   */
/* (browser) and in sales_watcher.py (watcher alerts).                 */
/* ------------------------------------------------------------------ */

/** Daily message key, e.g. `due:2026-12-04` (due-today and late-customers
 * repeat daily — each day's snapshot gets its own key). */
export function dailySentKey(
  kind: "vip" | "due" | "late",
  dateStr: string,
): string {
  return `${kind}:${dateStr.slice(0, 10)}`;
}

function slugCustomerName(name: string): string {
  return (
    normalizeArabicName(name)
      .replace(/\s+/g, "_")
      // Keep letters (incl. Arabic), digits, underscore, hyphen only, so the
      // key is safe as a Firestore document field name (no dots/slashes).
      .replace(/[^\p{L}\p{N}_-]/gu, "")
      .slice(0, 48) || "customer"
  );
}

/**
 * Sent-log key for ONE VIP stoppage: `vip:<customer-slug>:<lastPurchaseDate>`.
 * A customer who stops, resumes buying, then stops again gets a NEW key
 * (new last-purchase date) and is alerted again — once per stoppage.
 * This is the CONFIRMED repeat policy (user, 2026-12-04): no daily repeat.
 */
export function vipStoppageKey(
  customerName: string,
  lastPurchaseDate: string,
): string {
  return `vip:${slugCustomerName(customerName)}:${lastPurchaseDate.slice(0, 10)}`;
}

/** VIPs in the list whose stoppage (or any identity alias) has never been sent before. */
export function filterNewVipStopped(
  customers: VipStoppedCustomer[],
  sentKeys: ReadonlySet<string>,
): VipStoppedCustomer[] {
  return customers.filter((c) =>
    !getCustomerIdentityVariants(c.customerName).some((variant) =>
      sentKeys.has(vipStoppageKey(variant, c.lastPurchaseDate)),
    ),
  );
}

/** Alert IDs not yet recorded in the sent log. */
export function filterNewAlertIds(
  ids: string[],
  sentIds: ReadonlySet<string>,
): string[] {
  return ids.filter((id) => id && !sentIds.has(id));
}
