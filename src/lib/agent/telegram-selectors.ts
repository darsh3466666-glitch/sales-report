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
  type ExportTableSpec,
} from "./types";
import { normalizeArabicName } from "./anomaly-engine";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  expandFusedTokens,
  isCashNorm,
  scoreTreasuryMatch,
} from "../treasury-matching";

/* ------------------------------------------------------------------ */
/* Locked thresholds                                                   */
/* ------------------------------------------------------------------ */

export const VIP_MIN_HISTORICAL_SALES = 100_000;
export const VIP_MIN_COLLECTION_RATIO = 0.8;
export const VIP_MAX_COLLECTION_RATIO = 1.0;
export const VIP_MIN_STOPPED_DAYS = 60;
export const DAILY_TELEGRAM_HOUR = 10;
export const ALERTS_SUMMARY_DETAIL_COUNT = 5;
export const DUE_TODAY_DETAIL_CAP = 20;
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
  daysStopped: number;
  /** Current outstanding balance (master currentBalance, else last outstanding). */
  requiredAmount: number;
  lastOutstanding: number;
}

export interface VipSelectorInput {
  /** Merged sales reports (datasets.sales): [{ report: { report_date }, customers: [...] }] */
  salesReports?: unknown;
  /** Raw cashflow_data.json (datasets.cashflow): { masterCustomers: [...] } */
  cashflow?: unknown;
}

function masterBalanceByNormalizedName(
  cashflow: unknown,
): Map<string, number> {
  const map = new Map<string, number>();
  const list = (cashflow as { masterCustomers?: unknown })?.masterCustomers;
  if (!Array.isArray(list)) return map;
  for (const mc of list) {
    const name = String((mc as { customerName?: unknown })?.customerName || "").trim();
    if (!name) continue;
    const norm = normalizeArabicName(name);
    if (!norm) continue;
    const bal = Number((mc as { currentBalance?: unknown })?.currentBalance) || 0;
    if (!map.has(norm)) map.set(norm, bal);
  }
  return map;
}

function masterEntries(cashflow: unknown): { name: string; balance: number }[] {
  const list = (cashflow as { masterCustomers?: unknown })?.masterCustomers;
  if (!Array.isArray(list)) return [];
  const out: { name: string; balance: number }[] = [];
  for (const mc of list) {
    const name = String((mc as { customerName?: unknown })?.customerName || "").trim();
    if (!name) continue;
    out.push({
      name,
      balance: Number((mc as { currentBalance?: unknown })?.currentBalance) || 0,
    });
  }
  return out;
}

/**
 * Core name tokens: normalized, leading honorific stripped, parens/dash/
 * slashes treated as separators — but unlike cleanCustomerMatchingName,
 * NOTHING after a paren/dash is discarded (the branch/village word is
 * identity evidence: "محمد خالد (الغمري)" is a different person from
 * "محمد خالد قرني").
 */
function coreNameTokens(name: string): string[] {
  const cleaned = normalizeArabicName(name)
    .replace(
      /^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د)[\.\/\\\s\-_]+/g,
      "",
    )
    .replace(/^[\.\/\\\-_]+/, "");
  return expandFusedTokens(
    cleaned
      .replace(/[()\-–—_/,]+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w.length >= 2),
  );
}

/** Same token equality as treasury-matching wordsMatch (non-fuzzy part). */
function tokenMatches(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const stem = (w: string) => w.replace(/ي+$/, "");
  if (stem(a) === stem(b)) return true;
  const stripAl = (w: string) =>
    w.startsWith("ال") && w.length >= 4 ? w.slice(2) : w;
  return stripAl(stem(a)) === stripAl(stem(b));
}

function allTokensCovered(
  needleTokens: string[],
  haystackTokens: string[],
): boolean {
  return needleTokens.every((t) =>
    haystackTokens.some((h) => tokenMatches(t, h)),
  );
}

/** Minimum flexible-match score (treasury scorer, either direction). */
export const FLEXIBLE_MASTER_MIN_SCORE = 68;

/**
 * Resolve a sales-history customer name to his CURRENT master balance.
 *
 * 1. Exact normalized-name match wins (237 of 248 sample customers).
 * 2. Else flexible matching: scoreTreasuryMatch in BOTH directions
 *    (the scorer is asymmetric — e.g. ايمن's alias scores 72 one way
 *    and 0 the other) with score >= 68, AND every core token of the
 *    master name must be present in the sales name. The coverage guard
 *    is what stops a wrong-branch match from stealing a balance:
 *    "محمد خالد قرني(صالح مسعود)" scores 72 against
 *    "محمد خالد (الغمري)" but الغمري is not in his name, so it is
 *    REJECTED; "محمد حماد قرني" scores 68 against "سامي قرني" but
 *    سامي is not in his name, so it is REJECTED.
 *    If two different master entries tie at the top score, the match is
 *    ambiguous and nothing is returned (caller falls back to the last
 *    outstanding_amount) — never guess a balance.
 *
 * Evidence for the alias case (user, 2026-12-04): ايمن منصور البحيرة's
 * outstanding was 255,750 on 2026-08-30 (sales row, collection only,
 * prev_balance 305,750); he then paid 50,000 on 2026-10-24 under the
 * alias spelling 'الحاج /ايمن منصور - البحيرة', and that alias's master
 * entry has currentBalance 155,750, due 2026-12-02. So his correct
 * required amount is 155,750, NOT 255,750.
 */
export function resolveMasterBalance(
  customerName: string,
  cashflow: unknown,
): number | undefined {
  const norm = normalizeArabicName(customerName);
  if (!norm) return undefined;
  const exact = masterBalanceByNormalizedName(cashflow).get(norm);
  if (exact !== undefined) return exact;

  const entries = masterEntries(cashflow);
  if (entries.length === 0) return undefined;
  const salesTokens = coreNameTokens(customerName);
  if (salesTokens.length === 0) return undefined;

  interface Cand {
    balance: number;
    score: number;
    tokenCount: number;
  }
  const cands: Cand[] = [];
  for (const e of entries) {
    const score = Math.max(
      scoreTreasuryMatch(customerName, e.name),
      scoreTreasuryMatch(e.name, customerName),
    );
    if (score < FLEXIBLE_MASTER_MIN_SCORE) continue;
    const masterTokens = coreNameTokens(e.name);
    if (masterTokens.length === 0) continue;
    if (!allTokensCovered(masterTokens, salesTokens)) continue;
    cands.push({ balance: e.balance, score, tokenCount: masterTokens.length });
  }
  if (cands.length === 0) return undefined;
  cands.sort((a, b) => b.score - a.score || b.tokenCount - a.tokenCount);
  const top = cands[0]!;
  const tied = cands.filter(
    (c) => c.score === top.score && c.tokenCount === top.tokenCount,
  );
  if (tied.length > 1 && new Set(tied.map((c) => c.balance)).size > 1) {
    return undefined; // ambiguous — never guess a balance
  }
  return top.balance;
}

/* ------------------------------------------------------------------ */
/* Computer-priority send window (browser messages)                    */
/* ------------------------------------------------------------------ */

/** Mobile openings wait this long after 10:00 so the computer sends first. */
export const MOBILE_SEND_DELAY_MINUTES = 15;

/**
 * Pure send-window gate for the browser messages (VIP + due-today).
 * Desktop (work PC) openings send immediately at/after 10:00.
 * Mobile openings wait until 10:15 — by then the shared sent-log
 * (Firestore ai_settings/telegram_sent) shows whether the computer
 * already sent; if it did, the phone never resends; if not, the first
 * phone opening at/after 10:15 sends. One message is sent once only.
 */
export function isDailySendWindow(now: Date, isDesktop: boolean): boolean {
  if (now.getHours() < DAILY_TELEGRAM_HOUR) return false;
  if (isDesktop) return true;
  const minutesSince10 =
    (now.getHours() - DAILY_TELEGRAM_HOUR) * 60 + now.getMinutes();
  return minutesSince10 >= MOBILE_SEND_DELAY_MINUTES;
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
): VipStoppedCustomer[] {
  const todayStr = toDateStr(today);
  const reports = Array.isArray(input.salesReports) ? input.salesReports : [];

  interface Hist {
    displayName: string;
    totalSales: number;
    totalCollected: number;
    lastPurchaseDate: string;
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
      const name = String(
        (c as { customer_name?: unknown })?.customer_name || "",
      ).trim();
      if (!name) continue;
      if (isExcludedCustomer(name)) continue;
      if (isCashNorm(normalizeArabicName(name))) continue;
      const norm = normalizeArabicName(name);
      if (!norm) continue;
      const sales = Number((c as { sales_amount?: unknown })?.sales_amount) || 0;
      const collected =
        Number((c as { collected_amount?: unknown })?.collected_amount) || 0;
      const outstanding =
        Number((c as { outstanding_amount?: unknown })?.outstanding_amount) || 0;

      let e = hist.get(norm);
      if (!e) {
        e = {
          displayName: name,
          totalSales: 0,
          totalCollected: 0,
          lastPurchaseDate: "",
          lastRowDate: "",
          lastOutstanding: 0,
        };
        hist.set(norm, e);
      }
      e.totalSales += sales;
      e.totalCollected += collected;
      // Most recent row overall (any sales/collection activity) wins for
      // the outstanding fallback. `>=` keeps the later row on same-date ties.
      if (!e.lastRowDate || repDate >= e.lastRowDate) {
        e.lastRowDate = repDate;
        e.lastOutstanding = outstanding;
      }
      // A purchase is a row with sales > 0 only — collection-only rows
      // (sales 0, collected > 0) do not move the last-purchase date.
      if (sales > 0 && (!e.lastPurchaseDate || repDate > e.lastPurchaseDate)) {
        e.lastPurchaseDate = repDate;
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
    if (e.totalSales <= VIP_MIN_HISTORICAL_SALES) continue;
    if (e.totalSales <= 0) continue;
    const ratio = e.totalCollected / e.totalSales;
    if (ratio < VIP_MIN_COLLECTION_RATIO || ratio > VIP_MAX_COLLECTION_RATIO) {
      continue;
    }
    // Balance via flexible matching (alias spellings resolve to the
    // master entry — see resolveMasterBalance); ratio stays per-spelling.
    const masterBal = resolveMasterBalance(e.displayName, input.cashflow);
    const requiredAmount =
      masterBal !== undefined ? masterBal : e.lastOutstanding;
    out.push({
      customerName: e.displayName,
      totalSales: e.totalSales,
      totalCollected: e.totalCollected,
      collectionRatio: ratio,
      lastPurchaseDate: e.lastPurchaseDate,
      daysStopped,
      requiredAmount,
      lastOutstanding: e.lastOutstanding,
    });
  }

  // User order (2026-12-04 — corrected): historical sales desc, then
  // collection ratio desc, then absence duration desc (tie-break only).
  // Required amount is DISPLAYED for each VIP but plays NO part in the
  // sort — VIP (win back a good stopped customer) and collection
  // (money owed now) are two different things; required amount orders
  // the due-today list only.
  out.sort(compareVipStoppedCustomers);
  return out;
}

/* ------------------------------------------------------------------ */
/* Due-today collection                                                */
/* ------------------------------------------------------------------ */

export interface DueTodayCustomer {
  customerName: string;
  currentBalance: number;
  expectedAmount: number;
  collectedFromSheet: number;
  /** expected − collected, as recorded on the weekly list (`remaining`). */
  requiredAmount: number;
  dueDate: string;
  notes: string;
}

export interface DueTodaySelection {
  customers: DueTodayCustomer[];
  totalRequired: number;
  overflowCount: number;
  overflowTotal: number;
}

export function selectDueTodayCustomers(
  cashflow: unknown,
  today: Date | string,
): DueTodaySelection {
  const todayStr = toDateStr(today);
  const list = (cashflow as { customers?: unknown })?.customers;
  const raw: unknown[] = Array.isArray(list) ? list : [];

  const matched: DueTodayCustomer[] = [];
  for (const c of raw) {
    const dueDate = String(
      (c as { dueDate?: unknown })?.dueDate || "",
    ).slice(0, 10);
    if (dueDate !== todayStr) continue;
    const notes = String((c as { notes?: unknown })?.notes || "");
    if (isSettledNotes(notes)) continue;
    const expectedAmount =
      Number((c as { expectedAmount?: unknown })?.expectedAmount) || 0;
    const collectedFromSheet =
      Number((c as { collectedFromSheet?: unknown })?.collectedFromSheet) || 0;
    const remaining = Number((c as { remaining?: unknown })?.remaining);
    const requiredAmount =
      Number.isFinite(remaining) && remaining > 0
        ? remaining
        : expectedAmount - collectedFromSheet;
    if (requiredAmount <= 0) continue;
    matched.push({
      customerName: String(
        (c as { customerName?: unknown })?.customerName || "",
      ).trim(),
      currentBalance:
        Number((c as { currentBalance?: unknown })?.currentBalance) || 0,
      expectedAmount,
      collectedFromSheet,
      requiredAmount,
      dueDate,
      notes,
    });
  }

  matched.sort((a, b) => b.requiredAmount - a.requiredAmount);
  const totalRequired = matched.reduce((s, c) => s + c.requiredAmount, 0);
  const detailed = matched.slice(0, DUE_TODAY_DETAIL_CAP);
  const overflow = matched.slice(DUE_TODAY_DETAIL_CAP);
  return {
    customers: detailed,
    totalRequired,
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
  };
}

/* ------------------------------------------------------------------ */
/* Table specs (bot chat table shape → rendered as image or fallback)  */
/* ------------------------------------------------------------------ */

export function buildVipTableSpec(
  customers: VipStoppedCustomer[],
  dateStr: string,
  /** Total VIPs currently stopped (may exceed the listed NEW ones). */
  totalCurrentlyStopped?: number,
): ExportTableSpec {
  const totalRequired = customers.reduce((s, c) => s + c.requiredAmount, 0);
  return {
    id: `vip_stopped_${dateStr}`,
    title: `عملاء VIP متوقفون جدد — ${dateStr}`,
    subtitle:
      `${customers.length} عميل — إجمالي المطلوب ${formatMoneyEn(totalRequired)} ج.م` +
      (totalCurrentlyStopped !== undefined &&
      totalCurrentlyStopped > customers.length
        ? ` — من إجمالي ${totalCurrentlyStopped} متوقف حالياً`
        : ""),
    columns: [
      { key: "rank", header: "#", type: "number", align: "center" },
      { key: "customer", header: "العميل", type: "string" },
      { key: "required", header: "المطلوب (ج.م)", type: "currency" },
      { key: "lastPurchase", header: "آخر شراء", type: "date", align: "center" },
      { key: "daysStopped", header: "متوقف (يوم)", type: "number", align: "center" },
      { key: "sales", header: "مبيعات تاريخية (ج.م)", type: "currency" },
      { key: "collection", header: "تحصيل %", type: "percent", align: "center" },
    ],
    rows: customers.map((c, i) => ({
      rank: i + 1,
      customer: c.customerName,
      required: Math.round(c.requiredAmount),
      lastPurchase: c.lastPurchaseDate,
      daysStopped: c.daysStopped,
      sales: Math.round(c.totalSales),
      collection: `${Math.round(c.collectionRatio * 100)}%`,
    })),
    totalsRow: {
      rank: "",
      customer: "الإجمالي",
      required: Math.round(totalRequired),
      lastPurchase: "",
      daysStopped: "",
      sales: Math.round(
        customers.reduce((s, c) => s + c.totalSales, 0),
      ),
      collection: "",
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
  return {
    id: `late_customers_${dateStr}`,
    title: `عملاء متأخرون عن موعد الشراء — ${dateStr}`,
    subtitle:
      `${customers.length} عميل` +
      (overflow.length > 0
        ? ` — موضح أدناه أعلى ${LATE_DETAIL_CAP} فقط`
        : ""),
    columns: [
      { key: "rank", header: "#", type: "number", align: "center" },
      { key: "customer", header: "العميل", type: "string" },
      { key: "lastPurchase", header: "آخر شراء", type: "date", align: "center" },
      { key: "daysStopped", header: "متوقف (يوم)", type: "number", align: "center" },
      { key: "medianGap", header: "متوسط الفترة (يوم)", type: "number", align: "center" },
      { key: "daysOverdue", header: "متأخر (يوم)", type: "number", align: "center" },
      { key: "sales", header: "مبيعات تاريخية (ج.م)", type: "currency" },
    ],
    rows: detailed.map((c, i) => ({
      rank: i + 1,
      customer: c.customerName,
      lastPurchase: c.lastPurchaseDate,
      daysStopped: c.daysStopped,
      medianGap: Math.round(c.medianGapDays * 10) / 10,
      daysOverdue: c.daysOverdue,
      sales: Math.round(c.totalSales),
    })),
    totalsRow: {
      rank: "",
      customer: "الإجمالي",
      lastPurchase: "",
      daysStopped: "",
      medianGap: "",
      daysOverdue: "",
      sales: Math.round(totalSales),
    },
    generatedAt: dateStr,
  };
}

export function buildDueTodayTableSpec(
  selection: DueTodaySelection,
  dateStr: string,
): ExportTableSpec {
  const totalCount = selection.customers.length + selection.overflowCount;
  return {
    id: `due_today_${dateStr}`,
    title: `تحصيل اليوم — ${dateStr}`,
    subtitle:
      `${totalCount} عميل — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م` +
      (selection.overflowCount > 0
        ? ` — موضح أدناه أعلى ${DUE_TODAY_DETAIL_CAP} فقط`
        : ""),
    columns: [
      { key: "rank", header: "#", type: "number", align: "center" },
      { key: "customer", header: "العميل", type: "string" },
      { key: "balance", header: "الرصيد (ج.م)", type: "currency" },
      { key: "required", header: "المطلوب (ج.م)", type: "currency" },
      { key: "notes", header: "ملاحظات", type: "string" },
    ],
    rows: selection.customers.map((c, i) => ({
      rank: i + 1,
      customer: c.customerName,
      balance: Math.round(c.currentBalance),
      required: Math.round(c.requiredAmount),
      notes: c.notes,
    })),
    totalsRow: {
      rank: "",
      customer: "الإجمالي",
      balance: Math.round(
        selection.customers.reduce((s, c) => s + c.currentBalance, 0),
      ),
      required: Math.round(selection.totalRequired),
      notes:
        selection.overflowCount > 0
          ? `و ${selection.overflowCount} عملاء آخرين بإجمالي ${formatMoneyEn(selection.overflowTotal)} ج.م`
          : "",
    },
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
  const totalRequired = customers.reduce((s, c) => s + c.requiredAmount, 0);
  const extra =
    totalCurrentlyStopped !== undefined &&
    totalCurrentlyStopped > customers.length
      ? `\nإجمالي المتوقفين حالياً: ${totalCurrentlyStopped} عميل.`
      : "";
  return (
    `عملاء VIP متوقفون جدد — ${dateStr}\n` +
    `${customers.length} عميل — إجمالي المطلوب ${formatMoneyEn(totalRequired)} ج.م${extra}\n` +
    `التفاصيل في صورة الجدول المرفقة.`
  ).slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatVipTextBlock(
  customers: VipStoppedCustomer[],
  dateStr: string,
  /** Total VIPs currently stopped (may exceed the listed NEW ones). */
  totalCurrentlyStopped?: number,
): string {
  const totalRequired = customers.reduce((s, c) => s + c.requiredAmount, 0);
  const lines: string[] = [
    `عملاء VIP متوقفون جدد — ${dateStr}`,
    `${customers.length} عميل — إجمالي المطلوب ${formatMoneyEn(totalRequired)} ج.م`,
    ...(totalCurrentlyStopped !== undefined &&
    totalCurrentlyStopped > customers.length
      ? [`إجمالي المتوقفين حالياً: ${totalCurrentlyStopped} عميل.`]
      : []),
    "",
  ];
  customers.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.customerName}`);
    lines.push(
      `المطلوب: ${formatMoneyEn(c.requiredAmount)} | آخر شراء: ${c.lastPurchaseDate} | غياب: ${c.daysStopped} يوم`,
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
  return (
    `تحصيل اليوم — ${dateStr}\n` +
    `${totalCount} عميل — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م\n` +
    `التفاصيل في صورة الجدول المرفقة.`
  ).slice(0, TELEGRAM_TEXT_LIMIT);
}

export function formatDueTodayTextBlock(
  selection: DueTodaySelection,
  dateStr: string,
): string {
  const totalCount = selection.customers.length + selection.overflowCount;
  const lines: string[] = [
    `تحصيل اليوم — ${dateStr}`,
    `${totalCount} عميل — إجمالي المطلوب ${formatMoneyEn(selection.totalRequired)} ج.م`,
    "",
  ];
  selection.customers.forEach((c, i) => {
    lines.push(`${i + 1}. ${c.customerName}`);
    lines.push(
      `الرصيد: ${formatMoneyEn(c.currentBalance)} | المطلوب: ${formatMoneyEn(c.requiredAmount)}`,
    );
    if (c.notes.trim()) lines.push(`ملاحظة: ${c.notes.trim()}`);
    lines.push("");
  });
  if (selection.overflowCount > 0) {
    lines.push(
      `و ${selection.overflowCount} عملاء آخرين بإجمالي ${formatMoneyEn(selection.overflowTotal)} ج.م`,
    );
  }
  return lines.join("\n").trim().slice(0, TELEGRAM_TEXT_LIMIT);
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
      `آخر شراء: ${c.lastPurchaseDate} | غياب: ${c.daysStopped} يوم | متوسط الفترة: ${Math.round(c.medianGapDays * 10) / 10} يوم`,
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

/** VIPs in the list whose stoppage has never been sent before. */
export function filterNewVipStopped(
  customers: VipStoppedCustomer[],
  sentKeys: ReadonlySet<string>,
): VipStoppedCustomer[] {
  return customers.filter(
    (c) => !sentKeys.has(vipStoppageKey(c.customerName, c.lastPurchaseDate)),
  );
}

/** Alert IDs not yet recorded in the sent log. */
export function filterNewAlertIds(
  ids: string[],
  sentIds: ReadonlySet<string>,
): string[] {
  return ids.filter((id) => id && !sentIds.has(id));
}
