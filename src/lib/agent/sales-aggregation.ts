/**
 * Read-only sales aggregation over the daily report snapshots.
 *
 * Pure functions only: they sum the numbers already present in
 * `datasets.sales` (per-day reports) and never write anything.
 *
 * Window convention (documented, so eval expectations are reproducible):
 * "آخر N يوم" means the N calendar days ending on the latest report date,
 * i.e. reports with `0 <= ageDays < N` where ageDays is the rounded day
 * difference from the latest report. This matches the natural reading of
 * "آخر 7 أيام" (7 days, not 8). The older customer-statement tool uses
 * `age <= days` for its own window and is left untouched.
 */
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  mapToTargetPricingProduct,
  normalizeRawProductName,
} from "@/components/dashboard/daily-pricing/pricing-types";
import { normalizeArabicName } from "./anomaly-engine";
import { resolveCustomerIdentity } from "../treasury-matching";
import { normalizeQueryText, stripArabicTerms } from "./query-intent";

export interface ProductSalesAggregate {
  productName: string;
  days: number;
  fromDate: string;
  toDate: string;
  reportCount: number;
  lines: number;
  qty: number;
  value: number;
  avgPrice: number | null;
}

export interface DateRangeSalesAggregate {
  fromDate: string;
  toDate: string;
  reportCount: number;
  totalSales: number;
  totalCollected: number;
  totalQty: number;
  days: Array<{ date: string; sales: number; collected: number; qty: number }>;
}

export interface ProductPriceOnDate {
  productName: string;
  date: string;
  lines: number;
  qty: number;
  value: number;
  avgPrice: number | null;
  minPrice: number | null;
  maxPrice: number | null;
}

export interface ProductPriceWindowComparison {
  productName: string;
  days: number;
  recent: { fromDate: string; toDate: string; avgPrice: number | null; qty: number; value: number };
  previous: { fromDate: string; toDate: string; avgPrice: number | null; qty: number; value: number };
  diff: number | null;
  diffPct: number | null;
}

export interface ProductCustomerPrice {
  customer: string;
  qty: number;
  value: number;
  avgPrice: number;
}

function reportDate(rep: any): string {
  return String(rep?.report?.report_date || "");
}

function ageDays(latestMs: number, dateStr: string): number {
  const ms = Date.parse(dateStr);
  if (!Number.isFinite(ms)) return Infinity;
  return Math.round((latestMs - ms) / 86_400_000);
}

export function getSortedReportsForAggregation(reports: any[]): any[] {
  return [...(reports || [])]
    .filter((r) => r?.report?.report_date)
    .sort((a, b) =>
      String(b.report.report_date).localeCompare(String(a.report.report_date)),
    );
}

function latestMs(reports: any[]): number {
  const sorted = getSortedReportsForAggregation(reports);
  return sorted.length ? Date.parse(reportDate(sorted[0])) : NaN;
}

/** Reports with `backDays <= age < backDays + days` (see module doc). */
export function reportsInWindow(
  reports: any[],
  days: number,
  backDays = 0,
): any[] {
  const lm = latestMs(reports);
  if (!Number.isFinite(lm)) return [];
  return getSortedReportsForAggregation(reports).filter((r) => {
    const age = ageDays(lm, reportDate(r));
    return age >= backDays && age < backDays + days;
  });
}

function normProduct(s: string): string {
  return normalizeArabicName(String(s || ""))
    .replace(/ذ/g, "ز")
    .toLowerCase();
}

function productLinesInWindow(
  reports: any[],
  productName: string,
  days: number,
  backDays = 0,
): Array<{ qty: number; total: number; unitPrice: number; customer: string; date: string }> {
  const q = normProduct(productName);
  if (!q) return [];
  const out: Array<{ qty: number; total: number; unitPrice: number; customer: string; date: string }> = [];
  for (const rep of reportsInWindow(reports, days, backDays)) {
    for (const cp of rep.customerProducts || []) {
      if (!cp?.product_name) continue;
      if (normProduct(cp.product_name) !== q) continue;
      const qty = Number(cp.quantity) || 0;
      const total = Number(cp.total_amount) || 0;
      const up =
        cp.unit_price !== undefined &&
        cp.unit_price !== null &&
        Number(cp.unit_price) > 0
          ? Number(cp.unit_price)
          : qty > 0
            ? total / qty
            : 0;
      out.push({
        qty,
        total,
        unitPrice: up,
        customer: resolveCustomerIdentity(String(cp.customer_name || "")),
        date: reportDate(rep),
      });
    }
  }
  return out;
}

export function aggregateProductSales(
  reports: any[],
  productName: string,
  days: number,
  backDays = 0,
): ProductSalesAggregate | null {
  const sorted = getSortedReportsForAggregation(reports);
  if (!sorted.length) return null;
  const windowReports = reportsInWindow(reports, days, backDays);
  if (!windowReports.length) return null;
  const lines = productLinesInWindow(reports, productName, days, backDays);
  if (!lines.length) return null;
  const qty = lines.reduce((s, l) => s + l.qty, 0);
  const value = lines.reduce((s, l) => s + l.total, 0);
  const dates = windowReports.map((r) => reportDate(r)).sort();
  return {
    productName,
    days,
    fromDate: dates[0],
    toDate: dates[dates.length - 1],
    reportCount: windowReports.length,
    lines: lines.length,
    qty,
    value,
    avgPrice: qty > 0 ? value / qty : null,
  };
}

export function aggregateDateRangeSales(
  reports: any[],
  fromDate: string,
  toDate: string,
): DateRangeSalesAggregate | null {
  const sorted = getSortedReportsForAggregation(reports);
  const sel = sorted.filter((r) => {
    const d = reportDate(r);
    return d >= fromDate && d <= toDate;
  });
  if (!sel.length) return null;
  const days = sel
    .map((r) => ({
      date: reportDate(r),
      sales: Number(r.report?.total_sales) || 0,
      collected: Number(r.report?.total_collected) || 0,
      qty: Number(r.report?.total_qty) || 0,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    fromDate,
    toDate,
    reportCount: sel.length,
    totalSales: days.reduce((s, d) => s + d.sales, 0),
    totalCollected: days.reduce((s, d) => s + d.collected, 0),
    totalQty: days.reduce((s, d) => s + d.qty, 0),
    days,
  };
}

export function bestSalesDay(
  reports: any[],
  days: number,
): { date: string; sales: number; collected: number } | null {
  const windowReports = reportsInWindow(reports, days);
  if (!windowReports.length) return null;
  let best: any = null;
  for (const r of windowReports) {
    const sales = Number(r.report?.total_sales) || 0;
    if (!best || sales > (Number(best.report?.total_sales) || 0)) best = r;
  }
  if (!best) return null;
  return {
    date: reportDate(best),
    sales: Number(best.report?.total_sales) || 0,
    collected: Number(best.report?.total_collected) || 0,
  };
}

export function productPriceOnDate(
  reports: any[],
  productName: string,
  date: string,
): ProductPriceOnDate | null {
  const sorted = getSortedReportsForAggregation(reports);
  const rep = sorted.find((r) => reportDate(r) === date);
  if (!rep) return null;
  const q = normProduct(productName);
  const lines = (rep.customerProducts || []).filter(
    (cp: any) => cp?.product_name && normProduct(cp.product_name) === q,
  );
  if (!lines.length) return null;
  const qty = lines.reduce((s: number, cp: any) => s + (Number(cp.quantity) || 0), 0);
  const value = lines.reduce((s: number, cp: any) => s + (Number(cp.total_amount) || 0), 0);
  const prices = lines
    .map((cp: any) => {
      const qv = Number(cp.quantity) || 0;
      const tv = Number(cp.total_amount) || 0;
      return cp.unit_price !== undefined && cp.unit_price !== null && Number(cp.unit_price) > 0
        ? Number(cp.unit_price)
        : qv > 0
          ? tv / qv
          : 0;
    })
    .filter((p: number) => p > 0);
  return {
    productName,
    date,
    lines: lines.length,
    qty,
    value,
    avgPrice: qty > 0 ? value / qty : null,
    minPrice: prices.length ? Math.min(...prices) : null,
    maxPrice: prices.length ? Math.max(...prices) : null,
  };
}

export function compareProductPriceWindows(
  reports: any[],
  productName: string,
  days: number,
): ProductPriceWindowComparison | null {
  const recentLines = productLinesInWindow(reports, productName, days, 0);
  const prevLines = productLinesInWindow(reports, productName, days, days);
  if (!recentLines.length && !prevLines.length) return null;
  const sum = (lines: Array<{ qty: number; total: number }>) => ({
    qty: lines.reduce((s, l) => s + l.qty, 0),
    value: lines.reduce((s, l) => s + l.total, 0),
  });
  const r = sum(recentLines);
  const p = sum(prevLines);
  const rAvg = r.qty > 0 ? r.value / r.qty : null;
  const pAvg = p.qty > 0 ? p.value / p.qty : null;
  const sorted = getSortedReportsForAggregation(reports);
  const latest = sorted.length ? reportDate(sorted[0]) : "";
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const latestDate = new Date(latest + "T00:00:00Z");
  const recentFrom = new Date(latestDate);
  recentFrom.setUTCDate(recentFrom.getUTCDate() - (days - 1));
  const prevTo = new Date(recentFrom);
  prevTo.setUTCDate(prevTo.getUTCDate() - 1);
  const prevFrom = new Date(prevTo);
  prevFrom.setUTCDate(prevFrom.getUTCDate() - (days - 1));
  return {
    productName,
    days,
    recent: { fromDate: fmt(recentFrom), toDate: latest, avgPrice: rAvg, qty: r.qty, value: r.value },
    previous: { fromDate: fmt(prevFrom), toDate: fmt(prevTo), avgPrice: pAvg, qty: p.qty, value: p.value },
    diff: rAvg !== null && pAvg !== null ? rAvg - pAvg : null,
    diffPct:
      rAvg !== null && pAvg !== null && pAvg !== 0
        ? ((rAvg - pAvg) / pAvg) * 100
        : null,
  };
}

export function productCustomerPrices(
  reports: any[],
  productName: string,
  days: number,
): ProductCustomerPrice[] {
  const lines = productLinesInWindow(reports, productName, days, 0);
  const byCustomer = new Map<string, { qty: number; value: number }>();
  for (const l of lines) {
    if (!l.customer) continue;
    const e = byCustomer.get(l.customer) || { qty: 0, value: 0 };
    e.qty += l.qty;
    e.value += l.total;
    byCustomer.set(l.customer, e);
  }
  const rows: ProductCustomerPrice[] = [];
  for (const [customer, e] of byCustomer) {
    if (e.qty <= 0) continue;
    rows.push({ customer, qty: e.qty, value: e.value, avgPrice: e.value / e.qty });
  }
  rows.sort((a, b) => a.avgPrice - b.avgPrice);
  return rows;
}

const SHARED_PRODUCT_FILLER_TERMS = [
  "نهارده",
  "يوم",
  "امبارح",
  "امس",
  "رينج",
  "نطاق",
  "اصناف",
  "صنف",
  "منتجات",
  "منتج",
  "اسعار",
  "سعر",
];

function stripAlPrefix(s: string): string {
  return s
    .replace(/(?:^|\s)ال/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Shared product resolver across query-engine, sales-adapter, and
 * quantity-slip matching. Handles canonical pricing products, exact/normalized
 * matches, and abbreviated multi-word heads (e.g. "علف التسمين" -> "علف تسمين النور").
 */
export function resolveAllSalesProductNames(
  rawOrNormInput: string,
  reports: any[],
): string[] {
  const norm = normalizeQueryText(rawOrNormInput);
  const cleanedNorm = stripArabicTerms(norm, SHARED_PRODUCT_FILLER_TERMS);
  const cleanedRaw = stripArabicTerms(
    normalizeArabicName(rawOrNormInput).replace(/[؟?!.,،؛:]/g, " "),
    SHARED_PRODUCT_FILLER_TERMS,
  );
  const normNoAl = stripAlPrefix(cleanedNorm);
  const rawNoAl = stripAlPrefix(cleanedRaw);

  const prodNames = new Set<string>();
  for (const rep of reports || []) {
    for (const cp of rep.customerProducts || []) {
      if (cp?.product_name && !isExcludedCustomer(cp.product_name)) {
        prodNames.add(String(cp.product_name));
      }
    }
  }

  const matched: string[] = [];
  const pushUnique = (name: string) => {
    const key = stripAlPrefix(normProduct(name));
    if (
      !matched.some((m) => stripAlPrefix(normProduct(m)) === key)
    ) {
      matched.push(name);
    }
  };

  // Canonical commodity mapping when user asks directly for a single item/short phrase
  const mappedDirect =
    (cleanedRaw ? mapToTargetPricingProduct(cleanedRaw) : null) ||
    (rawNoAl ? mapToTargetPricingProduct(rawNoAl) : null) ||
    (cleanedNorm ? mapToTargetPricingProduct(cleanedNorm) : null) ||
    (normNoAl ? mapToTargetPricingProduct(normNoAl) : null);
  if (mappedDirect) {
    // Prefer the exact casing seen in customerProducts if present
    const actual = Array.from(prodNames).find(
      (p) => normProduct(p) === normProduct(mappedDirect),
    );
    pushUnique(actual || mappedDirect);
  }

  const sorted = Array.from(prodNames).sort(
    (a, b) => normalizeArabicName(b).length - normalizeArabicName(a).length,
  );
  for (const p of sorted) {
    const pn = stripAlPrefix(normProduct(p));
    const pr = stripAlPrefix(normalizeRawProductName(p));
    const words = pn.split(" ").filter(Boolean);
    const head = words.length >= 3 ? words.slice(0, 2).join(" ") : "";
    const hit =
      (pn.length >= 3 && normNoAl.includes(pn)) ||
      (pr.length >= 3 && rawNoAl.toLowerCase().includes(pr)) ||
      (head.length >= 6 && normNoAl.includes(head)) ||
      // Abbreviated single/short input (e.g. "تسمين" or "خميره") inside product name
      (normNoAl.length >= 4 &&
        !normNoAl.includes(" ") &&
        (pn.includes(normNoAl) || pr.includes(normNoAl)));
    if (hit) {
      if (
        matched.some((m) => stripAlPrefix(normProduct(m)).includes(pn))
      ) {
        continue;
      }
      pushUnique(p);
    }
  }

  return matched;
}

export function resolveSalesProductName(
  rawOrNormInput: string,
  reports: any[],
): string | null {
  return resolveAllSalesProductNames(rawOrNormInput, reports)[0] ?? null;
}
