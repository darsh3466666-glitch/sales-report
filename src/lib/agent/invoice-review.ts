import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AgentQueryKpi,
  type AgentQueryMeta,
  type AgentQueryResult,
  type AgentToolContext,
  type ExportRowRecord,
  type ExportTableSpec,
  type ExtractedInvoiceLine,
  type ExtractedInvoicePayload,
  type InvoiceUnit,
} from "./types";
import {
  chooseLineBaseline,
  computeProductPriceBaselines,
  detectUnitScaleMismatch,
  findProductOverride,
  isServiceLine,
  normalizeArabicName,
  resolveOverrideBounds,
  type ProductPriceBaseline,
} from "./anomaly-engine";
import { isExcludedInventoryItem } from "./adapters/inventory-adapter";
import { getExtendedCustomerKeys, resolveCustomerMatch } from "./customer-match";
import { resolveSalesProductName } from "./sales-aggregation";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  mapToTargetPricingProduct,
  normalizeRawProductName,
} from "@/components/dashboard/daily-pricing/pricing-types";

export interface ReviewedInvoiceLine {
  rawName: string;
  matchedProduct: string | null;
  isService: boolean;
  qty: number | null;
  unit: InvoiceUnit;
  bagWeightKg: number | null;
  normalizedQtyKg: number | null;
  unitPrice: number | null;
  priceUnit: InvoiceUnit;
  normalizedUnitPricePerKg: number | null;
  printedLineTotal: number | null;
  expectedLineTotal: number | null;
  arithmeticStatus: "ok" | "mismatch" | "unclear";
  arithmeticNote?: string;
  priceStatus:
    | "ok"
    | "unit_error"
    | "deviation"
    | "no_baseline"
    | "unclear"
    | "service";
  referencePricePerKg: number | null;
  referenceRangeText: string;
  deviationPct: number | null;
  priceNote?: string;
  issues: string[];
}

export interface ReviewedInvoiceSummary {
  index: number;
  invoiceType: "sales" | "purchase" | "unknown";
  partyName: string | null;
  invoiceDate: string | null;
  invoiceNumber: string | null;
  tier: "wholesale" | "retail" | "ambiguous" | "purchase" | "unknown";
  invoiceTotalKg: number;
  lines: ReviewedInvoiceLine[];
  sumLines: number | null;
  discount: number;
  freight: number;
  tax: number;
  expectedNetTotal: number | null;
  printedTotal: number | null;
  previousBalanceOrReturn: number | null;
  totalTolerance: number;
  totalStatus: "ok" | "mismatch" | "includes_prev_balance" | "unclear";
  totalNote?: string;
  unclearFields: string[];
  verdict: "ok" | "needs_review" | "unclear";
}

export interface ReviewInvoicesOutput {
  reviews: ReviewedInvoiceSummary[];
  result: AgentQueryResult;
  extractedNumbers: number[];
  primaryPartyName: string | null;
  productNames: string[];
  slipMatch?: AgentQueryMeta["slipMatch"];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmtNum(n: number | null | undefined, decimals = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "غير واضح";
  const rounded = decimals === 0 ? Math.round(n) : round2(n);
  return rounded.toLocaleString("en-US", {
    maximumFractionDigits: decimals,
  });
}

function unitLabelAr(unit: InvoiceUnit): string {
  if (unit === "kg") return "كجم";
  if (unit === "ton") return "طن";
  if (unit === "bag") return "شيكارة";
  return "غير واضحة";
}

function resolveRefInventoryUnitFactor(rawUnit: string): {
  kind: "kg" | "piece" | "unknown";
  kgFactor: number;
} {
  const u = normalizeArabicName(rawUnit).toLowerCase();
  if (!u || u.includes("كيلو") || u.includes("كجم") || u === "kg") {
    return { kind: "kg", kgFactor: 1 };
  }
  if (u.includes("طن") || u === "ton") {
    return { kind: "kg", kgFactor: 1000 };
  }
  if (
    u.includes("شكار") ||
    u.includes("قطع") ||
    u.includes("عدد") ||
    u.includes("بكت")
  ) {
    return { kind: "piece", kgFactor: 1 };
  }
  return { kind: "unknown", kgFactor: 1 };
}

function matchSalesBaseline(
  rawName: string,
  baselinesByProduct: Record<string, ProductPriceBaseline>,
): ProductPriceBaseline | null {
  const mapped = mapToTargetPricingProduct(rawName);
  if (mapped && baselinesByProduct[mapped]) return baselinesByProduct[mapped];

  const normRaw = normalizeRawProductName(rawName);
  const normAr = normalizeArabicName(rawName);
  for (const b of Object.values(baselinesByProduct)) {
    if (
      normalizeRawProductName(b.productKey) === normRaw ||
      normalizeRawProductName(b.displayName) === normRaw ||
      normalizeArabicName(b.displayName) === normAr
    ) {
      return b;
    }
  }
  for (const b of Object.values(baselinesByProduct)) {
    const bNorm = normalizeRawProductName(b.displayName);
    const bAr = normalizeArabicName(b.displayName);
    if (
      (normRaw.length >= 3 && bNorm.includes(normRaw)) ||
      (bNorm.length >= 3 && normRaw.includes(bNorm)) ||
      (normAr.length >= 3 && bAr.includes(normAr)) ||
      (bAr.length >= 3 && normAr.includes(bAr))
    ) {
      return b;
    }
  }
  return null;
}

function matchInventoryPurchaseItem(
  rawName: string,
  inventoryDataset: any,
): {
  name: string;
  unit: string;
  latestPrice: number;
  avgPrice: number;
} | null {
  const items = Array.isArray(inventoryDataset?.invoices?.items)
    ? inventoryDataset.invoices.items
    : [];
  const qNorm = normalizeRawProductName(rawName);
  const qAr = normalizeArabicName(rawName);
  let partialMatch: any = null;

  for (const item of items) {
    if (!item?.name || isExcludedInventoryItem(item.name, "")) continue;
    const iNorm = normalizeRawProductName(item.name);
    const iAr = normalizeArabicName(item.name);
    if (iNorm === qNorm || iAr === qAr) {
      partialMatch = item;
      break;
    }
    if (
      !partialMatch &&
      ((qNorm.length >= 3 && iNorm.includes(qNorm)) ||
        (iNorm.length >= 3 && qNorm.includes(iNorm)) ||
        (qAr.length >= 3 && iAr.includes(qAr)) ||
        (iAr.length >= 3 && qAr.includes(iAr)))
    ) {
      partialMatch = item;
    }
  }

  if (!partialMatch) return null;
  return {
    name: String(partialMatch.name),
    unit: String(partialMatch.unit || "كيلو"),
    latestPrice: Number(partialMatch.latest_price) || 0,
    avgPrice: Number(partialMatch.avg_price) || 0,
  };
}

function normalizeQuantityKg(line: ExtractedInvoiceLine): {
  normalizedQtyKg: number | null;
  issue?: string;
} {
  if (line.qty === null || !Number.isFinite(line.qty) || line.qty <= 0) {
    return { normalizedQtyKg: null, issue: "الكمية غير واضحة بالصورة — يحتاج تأكيد" };
  }
  if (line.unit === "kg") {
    return { normalizedQtyKg: round2(line.qty) };
  }
  if (line.unit === "ton") {
    return { normalizedQtyKg: round2(line.qty * 1000) };
  }
  if (line.unit === "bag") {
    if (line.bagWeightKg !== null && Number.isFinite(line.bagWeightKg) && line.bagWeightKg > 0) {
      return { normalizedQtyKg: round2(line.qty * line.bagWeightKg) };
    }
    return {
      normalizedQtyKg: null,
      issue: "وحدة/وزن شيكارة غير محدد بالصورة — يحتاج تأكيد",
    };
  }
  return {
    normalizedQtyKg: null,
    issue: "وحدة الكمية غير واضحة بالصورة — يحتاج تأكيد",
  };
}

function normalizePricePerKg(
  line: ExtractedInvoiceLine,
  normalizedQtyKg: number | null,
): {
  normalizedPricePerKg: number | null;
  issue?: string;
} {
  const up = line.unitPrice;
  if (up === null || !Number.isFinite(up) || up <= 0) {
    return { normalizedPricePerKg: null, issue: "سعر الوحدة غير واضح بالصورة — يحتاج تأكيد" };
  }
  if (line.priceUnit === "kg") {
    return { normalizedPricePerKg: round2(up) };
  }
  if (line.priceUnit === "ton") {
    return { normalizedPricePerKg: round2(up / 1000) };
  }
  if (line.priceUnit === "bag") {
    if (line.bagWeightKg !== null && Number.isFinite(line.bagWeightKg) && line.bagWeightKg > 0) {
      return { normalizedPricePerKg: round2(up / line.bagWeightKg) };
    }
    return {
      normalizedPricePerKg: null,
      issue: "سعر الشيكارة بدون وزن محدد بالصورة — يحتاج تأكيد",
    };
  }
  // priceUnit === "unknown": only treat as proven if unit itself is unambiguous
  // AND qty * unitPrice exactly equals printed lineTotal (±1 EGP). Never guess.
  if (
    line.qty !== null &&
    line.lineTotal !== null &&
    Math.abs(line.qty * up - line.lineTotal) <= 1
  ) {
    if (line.unit === "kg") return { normalizedPricePerKg: round2(up) };
    if (line.unit === "ton") return { normalizedPricePerKg: round2(up / 1000) };
    if (
      line.unit === "bag" &&
      line.bagWeightKg !== null &&
      line.bagWeightKg > 0
    ) {
      return { normalizedPricePerKg: round2(up / line.bagWeightKg) };
    }
  }
  if (
    normalizedQtyKg !== null &&
    normalizedQtyKg > 0 &&
    line.lineTotal !== null &&
    Math.abs(normalizedQtyKg * up - line.lineTotal) <= 1
  ) {
    return { normalizedPricePerKg: round2(up) };
  }
  if (
    normalizedQtyKg !== null &&
    normalizedQtyKg > 0 &&
    line.lineTotal !== null &&
    Math.abs((normalizedQtyKg / 1000) * up - line.lineTotal) <= 1
  ) {
    return { normalizedPricePerKg: round2(up / 1000) };
  }
  return {
    normalizedPricePerKg: null,
    issue: "وحدة السعر غير واضحة بالصورة — يحتاج تأكيد",
  };
}

function checkLineArithmetic(
  line: ExtractedInvoiceLine,
  normalizedQtyKg: number | null,
): {
  expectedLineTotal: number | null;
  status: "ok" | "mismatch" | "unclear";
  note?: string;
} {
  const { qty, unitPrice, lineTotal, unit, priceUnit, bagWeightKg } = line;
  if (qty === null || unitPrice === null || lineTotal === null) {
    return {
      expectedLineTotal:
        qty !== null && unitPrice !== null ? round2(qty * unitPrice) : null,
      status: "unclear",
      note: "بيانات حساب السطر ناقصة أو غير واضحة بالصورة",
    };
  }

  const direct = round2(qty * unitPrice);
  const kgPriceWithQtyKg =
    normalizedQtyKg !== null ? round2(normalizedQtyKg * unitPrice) : null;
  const tonPriceWithQtyKg =
    normalizedQtyKg !== null
      ? round2((normalizedQtyKg / 1000) * unitPrice)
      : null;

  // Pick the formula implied by (unit, priceUnit) when both are explicitly known
  let primaryExpected: number | null = null;
  if (priceUnit === "kg" && normalizedQtyKg !== null) {
    primaryExpected = kgPriceWithQtyKg;
  } else if (priceUnit === "ton" && normalizedQtyKg !== null) {
    primaryExpected = tonPriceWithQtyKg;
  } else if (priceUnit === "bag" && unit === "bag") {
    primaryExpected = direct;
  } else if (
    priceUnit === "bag" &&
    normalizedQtyKg !== null &&
    bagWeightKg !== null &&
    bagWeightKg > 0
  ) {
    primaryExpected = round2((normalizedQtyKg / bagWeightKg) * unitPrice);
  } else if (priceUnit === "unknown") {
    const candidates = [direct, kgPriceWithQtyKg, tonPriceWithQtyKg].filter(
      (v): v is number => v !== null,
    );
    const matched = candidates.find((c) => Math.abs(c - lineTotal) <= 1);
    if (matched !== undefined) {
      return { expectedLineTotal: matched, status: "ok" };
    }
    return {
      expectedLineTotal: direct,
      status: "mismatch",
      note: `الحساب (${fmtNum(direct)} ج.م) لا يطابق المطبوع (${fmtNum(lineTotal)} ج.م)`,
    };
  } else {
    primaryExpected = direct;
  }

  if (primaryExpected !== null && Math.abs(primaryExpected - lineTotal) <= 1) {
    return { expectedLineTotal: primaryExpected, status: "ok" };
  }

  // Fallback check across all legitimate unit/priceUnit cross-interpretations
  const altCandidates = [
    { val: direct, desc: `${fmtNum(qty)} × ${fmtNum(unitPrice)}` },
    ...(kgPriceWithQtyKg !== null
      ? [
          {
            val: kgPriceWithQtyKg,
            desc: `${fmtNum(normalizedQtyKg)} كجم × ${fmtNum(unitPrice)} ج.م/كجم`,
          },
        ]
      : []),
    ...(tonPriceWithQtyKg !== null
      ? [
          {
            val: tonPriceWithQtyKg,
            desc: `${fmtNum((normalizedQtyKg || 0) / 1000, 3)} طن × ${fmtNum(unitPrice)} ج.م/طن`,
          },
        ]
      : []),
  ];
  const altMatch = altCandidates.find((c) => Math.abs(c.val - lineTotal) <= 1);
  if (altMatch) {
    return { expectedLineTotal: altMatch.val, status: "ok" };
  }

  const refVal = primaryExpected ?? direct;
  return {
    expectedLineTotal: refVal,
    status: "mismatch",
    note: `خطأ حسابي: المحسوب ${fmtNum(refVal)} ج.م مقابل المطبوع ${fmtNum(lineTotal)} ج.م`,
  };
}

function collectPayloadNumbers(inv: ExtractedInvoicePayload, out: Set<number>): void {
  const push = (n: number | null | undefined) => {
    if (n !== null && n !== undefined && Number.isFinite(n)) {
      out.add(round2(n));
    }
  };
  push(inv.subtotal);
  push(inv.discount);
  push(inv.freight);
  push(inv.tax);
  push(inv.printedTotal);
  push(inv.previousBalanceOrReturn);
  for (const l of inv.lines) {
    push(l.qty);
    push(l.bagWeightKg);
    push(l.unitPrice);
    push(l.lineTotal);
  }
}

function resolveCairoTodayIso(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function isQuantitySlipPayload(inv: ExtractedInvoicePayload): boolean {
  if (inv.documentKind === "quantity_slip") return true;
  return (
    inv.lines.length > 0 &&
    inv.printedTotal === null &&
    inv.subtotal === null &&
    inv.lines.every((l) => l.unitPrice === null && l.lineTotal === null)
  );
}

function normalizeSlipProductToken(raw: string): string {
  return normalizeRawProductName(normalizeArabicName(raw))
    .replace(/ذ/g, "ز")
    .replace(/(?:^|\s)ال/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchSlipProductToCustomerLines(
  rawName: string,
  targetReport: any,
  customerLines: Array<{ product: string; qty: number }>,
): string | null {
  if (!customerLines.length) return null;
  const prodNamesInCustomer = customerLines.map((c) => c.product);

  // Tier 1: shared sales product resolver scoped to target report
  const resolved = resolveSalesProductName(rawName, [targetReport]);
  if (resolved) {
    const resNorm = normalizeSlipProductToken(resolved);
    const exactCust = prodNamesInCustomer.find(
      (p) => normalizeSlipProductToken(p) === resNorm,
    );
    if (exactCust) return exactCust;
  }

  // Tier 2: canonical pricing map + normalized token/prefix overlap on customer lines
  const mapped = mapToTargetPricingProduct(rawName);
  const rawNorm = normalizeSlipProductToken(mapped || rawName);
  if (!rawNorm) return null;

  for (const p of prodNamesInCustomer) {
    const pn = normalizeSlipProductToken(p);
    if (pn === rawNorm) return p;
  }
  const rawTokens = rawNorm.split(" ").filter((t) => t.length >= 3);
  for (const p of prodNamesInCustomer) {
    const pn = normalizeSlipProductToken(p);
    if (pn.includes(rawNorm) || rawNorm.includes(pn)) return p;
    if (rawTokens.length > 0 && rawTokens.every((t) => pn.includes(t))) {
      return p;
    }
  }
  return null;
}

function reviewQuantitySlips(
  invoices: ExtractedInvoicePayload[],
  salesReports: any[],
  context: AgentToolContext,
): ReviewInvoicesOutput {
  const todayIso = resolveCairoTodayIso();
  const reportsUpToToday = salesReports.filter(
    (r) => String(r?.report?.report_date || "") <= todayIso,
  );
  const effectiveReports =
    reportsUpToToday.length > 0 ? reportsUpToToday : salesReports;

  const allCustomerNames = new Set<string>();
  for (const rep of salesReports) {
    for (const c of rep.customers || []) {
      if (c?.customer_name && !isExcludedCustomer(c.customer_name)) {
        allCustomerNames.add(String(c.customer_name));
      }
    }
  }
  const rawCf = context.datasets?.cashflow as any;
  for (const c of rawCf?.customers || []) {
    if (c?.customerName) allCustomerNames.add(String(c.customerName));
  }
  for (const m of rawCf?.masterCustomers || []) {
    if (m?.customerName) allCustomerNames.add(String(m.customerName));
  }
  const allCandidates = Array.from(allCustomerNames);

  const extractedNumberSet = new Set<number>();
  const reviews: ReviewedInvoiceSummary[] = [];
  const allProductNames = new Set<string>();
  const answerLines: string[] = [];
  const tableRows: ExportRowRecord[] = [];
  let primaryPartyName: string | null = null;
  let primarySlipMatch: AgentQueryMeta["slipMatch"] | undefined;
  let totalOkLines = 0;
  let totalMismatchLines = 0;
  let totalUnclearLines = 0;

  invoices.forEach((inv, invIdx) => {
    collectPayloadNumbers(inv, extractedNumberSet);
    if (!primaryPartyName && inv.partyName) primaryPartyName = inv.partyName;

    const custRes = inv.partyName
      ? resolveCustomerMatch({
          queryOrSentence: inv.partyName,
          candidates: allCandidates,
          longMemory: context.longMemory,
          stripSentenceFiller: true,
        })
      : { status: "none" as const, canonicalName: null, candidates: [] };

    const matchedCustomer =
      custRes.status === "matched" ? custRes.canonicalName : null;
    if (matchedCustomer) primaryPartyName = matchedCustomer;

    // Resolve target date: explicit invoiceDate first; otherwise latest available
    // report on or before today (preferring latest report within recent 3 reports
    // where this customer actually has lines when undated).
    let targetReport: any = null;
    if (inv.invoiceDate) {
      targetReport =
        effectiveReports.find(
          (r) => String(r?.report?.report_date || "") === inv.invoiceDate,
        ) ?? null;
    } else if (effectiveReports.length > 0) {
      if (matchedCustomer) {
        const targetKeys = getExtendedCustomerKeys(matchedCustomer);
        targetReport =
          effectiveReports.slice(0, 3).find((rep) =>
            (rep.customerProducts || []).some(
              (cp: any) =>
                cp?.customer_name &&
                getExtendedCustomerKeys(cp.customer_name).some((k) =>
                  targetKeys.includes(k),
                ),
            ),
          ) ?? effectiveReports[0];
      } else {
        targetReport = effectiveReports[0];
      }
    }

    const targetDate = String(
      targetReport?.report?.report_date || inv.invoiceDate || "غير محدد",
    );

    const custProductsMap = new Map<string, number>();
    let sameDayInvoiceCount = 0;
    const sameDayInvoiceNos: string[] = [];

    if (targetReport && matchedCustomer) {
      const targetKeys = getExtendedCustomerKeys(matchedCustomer);
      for (const cp of targetReport.customerProducts || []) {
        if (!cp?.customer_name || !cp?.product_name) continue;
        if (isExcludedCustomer(cp.product_name) || isServiceLine(matchedCustomer, cp.product_name)) {
          continue;
        }
        const hit = getExtendedCustomerKeys(cp.customer_name).some((k) =>
          targetKeys.includes(k),
        );
        if (!hit) continue;
        const pName = String(cp.product_name);
        const qty = Number(cp.quantity) || 0;
        custProductsMap.set(pName, (custProductsMap.get(pName) || 0) + qty);
        extractedNumberSet.add(round2(qty));
      }
      for (const invRow of targetReport.invoices || []) {
        const cName = String(invRow?.customer_name || "");
        if (!cName) continue;
        const hit = getExtendedCustomerKeys(cName).some((k) =>
          targetKeys.includes(k),
        );
        if (hit) {
          sameDayInvoiceCount++;
          if (invRow?.invoice_no) sameDayInvoiceNos.push(String(invRow.invoice_no));
        }
      }
    }

    const custLines = Array.from(custProductsMap.entries()).map(
      ([product, qty]) => ({ product, qty }),
    );
    const reportTotalKg = round2(
      custLines.reduce((s, l) => s + l.qty, 0),
    );
    extractedNumberSet.add(reportTotalKg);

    const preNormalized = inv.lines.map((line) => {
      const isService = isServiceLine(inv.partyName, line.rawName);
      const qtyNorm = isService
        ? { normalizedQtyKg: line.qty }
        : normalizeQuantityKg(line);
      return { line, isService, qtyNorm };
    });

    const nonServiceLines = preNormalized.filter((x) => !x.isService);
    const unresolvedBagLines = nonServiceLines.filter(
      (x) => x.qtyNorm.normalizedQtyKg === null,
    ).length;
    const allLinesResolvedKg =
      nonServiceLines.length > 0 && unresolvedBagLines === 0;
    const slipTotalKg = round2(
      nonServiceLines.reduce(
        (s, x) => s + (x.qtyNorm.normalizedQtyKg ?? 0),
        0,
      ),
    );
    extractedNumberSet.add(slipTotalKg);

    const reviewedLines: ReviewedInvoiceLine[] = [];
    const matchedSlipTotalsByProduct = new Map<string, number>();
    let matchedLineCount = 0;
    let unmatchedLineCount = 0;

    // First pass: accumulate slip kg per matched report product (handles multiple slip rows for same item)
    const lineMatchPairs = preNormalized.map(({ line, isService, qtyNorm }) => {
      const matchedProduct =
        !isService && targetReport && matchedCustomer
          ? matchSlipProductToCustomerLines(line.rawName, targetReport, custLines)
          : null;
      if (matchedProduct) {
        allProductNames.add(matchedProduct);
        if (qtyNorm.normalizedQtyKg !== null) {
          matchedSlipTotalsByProduct.set(
            matchedProduct,
            (matchedSlipTotalsByProduct.get(matchedProduct) || 0) +
              qtyNorm.normalizedQtyKg,
          );
        }
      }
      return { line, isService, qtyNorm, matchedProduct };
    });

    for (const { line, isService, qtyNorm, matchedProduct } of lineMatchPairs) {
      const issues: string[] = [];
      if (line.clarity === "unclear") {
        issues.push(
          line.clarityNote || `بند "${line.rawName}" غير واضح بالصورة`,
        );
      }
      if (qtyNorm.issue) {
        issues.push(
          line.unit === "bag" && !line.bagWeightKg
            ? `${line.qty ?? ""} شيكارة بدون وزن مطبوع — لم يُدمج في الوزن الكلي`
            : qtyNorm.issue,
        );
      }

      let matchNote = "";
      let arithStatus: ReviewedInvoiceLine["arithmeticStatus"] = "ok";
      if (!isService) {
        if (qtyNorm.normalizedQtyKg === null) {
          arithStatus = "unclear";
          totalUnclearLines++;
        } else if (!matchedCustomer || !targetReport) {
          arithStatus = "unclear";
          totalUnclearLines++;
          matchNote = "بانتظار تحديد العميل/التقرير للمطابقة";
        } else if (!matchedProduct) {
          unmatchedLineCount++;
          arithStatus = "mismatch";
          totalMismatchLines++;
          matchNote = `الصنف غير ظاهر للعميل في تقرير ${targetDate}`;
          issues.push(matchNote);
        } else {
          const repQty = custProductsMap.get(matchedProduct) ?? 0;
          const slipGroupKg =
            matchedSlipTotalsByProduct.get(matchedProduct) ??
            qtyNorm.normalizedQtyKg;
          const diff = round2(slipGroupKg - repQty);
          const tol = Math.max(1, repQty * 0.01);
          if (Math.abs(diff) <= tol) {
            matchedLineCount++;
            totalOkLines++;
            matchNote = `✅ مطابق لتقرير ${targetDate} (${fmtNum(repQty, 1)} كجم)`;
          } else {
            arithStatus = "mismatch";
            totalMismatchLines++;
            matchNote = `⚠️ فرق كمية: بالإذن ${fmtNum(slipGroupKg, 1)} كجم مقابل التقرير ${fmtNum(repQty, 1)} كجم (فرق ${diff > 0 ? "+" : ""}${fmtNum(diff, 1)} كجم)`;
            issues.push(matchNote);
          }
        }
      }

      const qtyText =
        line.qty !== null
          ? `${fmtNum(line.qty)} ${unitLabelAr(line.unit)}${line.bagWeightKg ? ` (${line.bagWeightKg} كجم)` : ""}`
          : "غير واضح";

      reviewedLines.push({
        rawName: line.rawName,
        matchedProduct,
        isService,
        qty: line.qty,
        unit: line.unit,
        bagWeightKg: line.bagWeightKg,
        normalizedQtyKg: qtyNorm.normalizedQtyKg,
        unitPrice: null,
        priceUnit: "unknown",
        normalizedUnitPricePerKg: null,
        printedLineTotal: null,
        expectedLineTotal: null,
        arithmeticStatus: arithStatus,
        arithmeticNote: matchNote || undefined,
        priceStatus: "service",
        referencePricePerKg: null,
        referenceRangeText:
          matchedProduct && custProductsMap.has(matchedProduct)
            ? `${fmtNum(custProductsMap.get(matchedProduct), 1)} كجم`
            : "—",
        deviationPct: null,
        issues,
      });

      tableRows.push({
        product: matchedProduct || line.rawName,
        qty: qtyText,
        resolvedKg:
          qtyNorm.normalizedQtyKg !== null
            ? fmtNum(qtyNorm.normalizedQtyKg, 1)
            : "غير محدد الوزن",
        reportQtyKg:
          matchedProduct && custProductsMap.has(matchedProduct)
            ? fmtNum(custProductsMap.get(matchedProduct), 1)
            : "—",
        status:
          arithStatus === "ok"
            ? "مطابق"
            : arithStatus === "mismatch"
              ? "فرق كمية"
              : "يحتاج تأكيد",
      });
    }

    const totalWeightMatchOk =
      allLinesResolvedKg &&
      matchedCustomer &&
      custLines.length > 0 &&
      Math.abs(slipTotalKg - reportTotalKg) <= Math.max(1, reportTotalKg * 0.01);

    const hasIssue =
      totalMismatchLines > 0 ||
      (allLinesResolvedKg &&
        Boolean(matchedCustomer) &&
        custLines.length > 0 &&
        !totalWeightMatchOk);
    const hasUnclear =
      !matchedCustomer ||
      !targetReport ||
      unresolvedBagLines > 0 ||
      inv.unclearFields.length > 0;

    const verdict: ReviewedInvoiceSummary["verdict"] = hasIssue
      ? "needs_review"
      : hasUnclear
        ? "unclear"
        : "ok";
    const badge =
      verdict === "ok"
        ? "✅ الكميات مطابقة"
        : verdict === "needs_review"
          ? "⚠️ يوجد فروق كميات"
          : "❓ يحتاج تأكيد جزئي";

    answerLines.push(`**مراجعة إذن تصنيع/كميات — ${badge}**`);
    if (custRes.status === "ambiguous") {
      answerLines.push(
        `• **العميل:** الاسم «${inv.partyName}» يطابق عدة عملاء (${custRes.candidates.slice(0, 5).join("، ")}) — حدد العميل للمطابقة.`,
      );
    } else if (matchedCustomer) {
      answerLines.push(
        `• **العميل:** ${matchedCustomer} | **التقرير المرجعي:** ${targetDate}`,
      );
    } else {
      answerLines.push(
        `• **العميل:** ${inv.partyName ? `لم يُطابق «${inv.partyName}» في التقارير` : "غير واضح بالصورة"} | **أقرب تقرير:** ${targetDate}`,
      );
    }

    for (const rl of reviewedLines) {
      if (rl.isService) continue;
      const qLbl =
        rl.qty !== null
          ? `${fmtNum(rl.qty)} ${unitLabelAr(rl.unit)}${rl.bagWeightKg ? ` (${rl.bagWeightKg} كجم)` : ""}`
          : "غير واضح";
      answerLines.push(
        `• **${rl.matchedProduct || rl.rawName}** (${qLbl}): ${rl.arithmeticNote || (rl.issues[0] ? `❓ ${rl.issues[0]}` : "✅ سليم")}`,
      );
    }

    if (allLinesResolvedKg && matchedCustomer && custLines.length > 0) {
      const wDiff = round2(slipTotalKg - reportTotalKg);
      answerLines.push(
        totalWeightMatchOk
          ? `• **إجمالي الوزن:** ${fmtNum(slipTotalKg, 1)} كجم — ✅ مطابق لمشتريات العميل يوم ${targetDate} (${fmtNum(reportTotalKg, 1)} كجم).`
          : `• **إجمالي الوزن:** ⚠️ بالإذن ${fmtNum(slipTotalKg, 1)} كجم مقابل التقرير ${fmtNum(reportTotalKg, 1)} كجم (فرق ${wDiff > 0 ? "+" : ""}${fmtNum(wDiff, 1)} كجم).`,
      );
    } else if (unresolvedBagLines > 0) {
      answerLines.push(
        `• **ملاحظة وحدات:** يوجد ${unresolvedBagLines} بند بالشكاير بدون وزن مطبوع — لم يتم جمعها مع الكجم لمنع تشويه الإجمالي.`,
      );
    }

    if (sameDayInvoiceCount > 1) {
      answerLines.push(
        `• **تنبيه تعدد الفواتير:** العميل لديه **${sameDayInvoiceCount} فواتير** مسجلة يوم ${targetDate}${sameDayInvoiceNos.length ? ` (${sameDayInvoiceNos.join("، ")})` : ""}؛ المطابقة تمت على إجمالي مبيعات اليوم، ولمطابقة فاتورة مفردة اذكر رقمها مع تعليق لفحص قاعدة المصدر.`,
      );
    } else if (matchedCustomer && custLines.length === 0) {
      answerLines.push(
        `• **مبيعات يوم ${targetDate}:** لا توجد أصناف مسجلة للعميل ${matchedCustomer} في تقرير ${targetDate}.`,
      );
    }

    if (invIdx === 0) {
      primarySlipMatch = {
        targetDate,
        matchedCustomer,
        sameDayInvoiceCount,
        allLinesResolvedKg,
        slipTotalKg,
        reportTotalKg,
        matchedLines: matchedLineCount,
        unmatchedLines: unmatchedLineCount,
        unresolvedBagLines,
      };
    }

    reviews.push({
      index: invIdx,
      invoiceType: inv.invoiceType,
      partyName: matchedCustomer || inv.partyName,
      invoiceDate: targetDate,
      invoiceNumber: inv.invoiceNumber,
      tier: "unknown",
      invoiceTotalKg: slipTotalKg,
      lines: reviewedLines,
      sumLines: null,
      discount: 0,
      freight: 0,
      tax: 0,
      expectedNetTotal: null,
      printedTotal: null,
      previousBalanceOrReturn: null,
      totalTolerance: 1,
      totalStatus: "unclear",
      unclearFields: inv.unclearFields,
      verdict,
    });
  });

  const firstSlip = primarySlipMatch;
  return {
    reviews,
    extractedNumbers: Array.from(extractedNumberSet),
    primaryPartyName,
    productNames: Array.from(allProductNames),
    slipMatch: firstSlip,
    result: {
      answer: answerLines.join("\n").trim(),
      source: "llm",
      section: "pricing",
      kpis: [
        {
          label: "تاريخ المطابقة",
          value: firstSlip?.targetDate || "غير محدد",
          tone: "info",
        },
        {
          label: "وزن الإذن (كجم)",
          value: firstSlip?.allLinesResolvedKg
            ? `${fmtNum(firstSlip.slipTotalKg, 1)} كجم`
            : "مختلط (بشكاير)",
          rawValue: firstSlip?.allLinesResolvedKg ? firstSlip.slipTotalKg : undefined,
          tone: "neutral",
        },
        {
          label: "بنود مطابقة / فروق",
          value: `${totalOkLines} مطابق · ${totalMismatchLines} فرق`,
          tone: totalMismatchLines > 0 ? "danger" : totalUnclearLines > 0 ? "warning" : "success",
        },
      ],
      table: {
        id: "quantity_slip_review",
        title: `مطابقة إذن كميات${primaryPartyName ? ` — ${primaryPartyName}` : ""}`,
        subtitle: `تقرير يوم ${firstSlip?.targetDate || "اليوم"} · كميات فقط`,
        sheetName: "مطابقة إذن تصنيع",
        columns: [
          { key: "product", header: "الصنف", type: "string", width: 22 },
          { key: "qty", header: "كمية الإذن", type: "string", width: 15 },
          { key: "resolvedKg", header: "الوزن (كجم)", type: "string", width: 14 },
          { key: "reportQtyKg", header: "كمية التقرير (كجم)", type: "string", width: 16 },
          { key: "status", header: "الحالة", type: "string", width: 12 },
        ],
        rows: tableRows,
      },
      meta: {
        ...(firstSlip ? { slipMatch: firstSlip } : {}),
        sources: firstSlip?.targetDate
          ? [{ source: "sales", asOfDate: firstSlip.targetDate }]
          : [],
      },
    },
  };
}

export function reviewExtractedInvoices(
  invoices: ExtractedInvoicePayload[],
  context: AgentToolContext,
): ReviewInvoicesOutput {
  const pricingConfig = context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG;
  const wholesaleThresholdKg = Math.max(
    1,
    Number(pricingConfig.wholesaleThresholdKg) || 1000,
  );
  const defaultDeviationPct = Math.max(
    0.1,
    Number(pricingConfig.deviationPct ?? 3),
  );
  const salesReports = Array.isArray(context.datasets?.sales)
    ? [...context.datasets.sales]
        .filter((r: any) => r?.report?.report_date)
        .sort((a: any, b: any) =>
          String(b.report.report_date).localeCompare(
            String(a.report.report_date),
          ),
        )
    : [];

  if (invoices.length > 0 && invoices.every(isQuantitySlipPayload)) {
    return reviewQuantitySlips(invoices, salesReports, context);
  }

  const baselines = computeProductPriceBaselines(salesReports, pricingConfig);
  const inventoryData = context.datasets?.inventory;

  const extractedNumberSet = new Set<number>();
  const reviews: ReviewedInvoiceSummary[] = [];
  const anomalies: AgentAnomaly[] = [];
  const allProductNames = new Set<string>();
  let primaryPartyName: string | null = null;

  invoices.forEach((inv, invIdx) => {
    collectPayloadNumbers(inv, extractedNumberSet);
    if (!primaryPartyName && inv.partyName) {
      primaryPartyName = inv.partyName;
    }

    // Pass 1: normalize quantities and check mixed-invoice total kg
    const preNormalized = inv.lines.map((line) => {
      const isService = isServiceLine(inv.partyName, line.rawName);
      const qtyNorm = isService
        ? { normalizedQtyKg: line.qty }
        : normalizeQuantityKg(line);
      return { line, isService, qtyNorm };
    });

    const nonServiceLines = preNormalized.filter((x) => !x.isService);
    const invoiceTotalKg = round2(
      nonServiceLines.reduce(
        (sum, x) => sum + (x.qtyNorm.normalizedQtyKg ?? 0),
        0,
      ),
    );
    const hasUnknownWeight = nonServiceLines.some(
      (x) => x.qtyNorm.normalizedQtyKg === null,
    );

    let tier: ReviewedInvoiceSummary["tier"] = "unknown";
    if (inv.invoiceType === "purchase") {
      tier = "purchase";
    } else if (invoiceTotalKg >= wholesaleThresholdKg) {
      tier = "wholesale";
    } else if (!hasUnknownWeight && invoiceTotalKg > 0) {
      tier = "retail";
    } else if (hasUnknownWeight) {
      tier = "ambiguous";
    }

    const reviewedLines: ReviewedInvoiceLine[] = [];
    for (const { line, isService, qtyNorm } of preNormalized) {
      const issues: string[] = [];
      if (line.clarity === "unclear") {
        issues.push(
          line.clarityNote ||
            `بند "${line.rawName}" غير واضح بالصورة — يحتاج تأكيد`,
        );
      }
      if (qtyNorm.issue) issues.push(qtyNorm.issue);

      const priceNorm = isService
        ? { normalizedPricePerKg: line.unitPrice }
        : normalizePricePerKg(line, qtyNorm.normalizedQtyKg);
      if (priceNorm.issue) issues.push(priceNorm.issue);

      const arith = checkLineArithmetic(line, qtyNorm.normalizedQtyKg);
      if (arith.note) issues.push(arith.note);

      let matchedProduct: string | null = null;
      let priceStatus: ReviewedInvoiceLine["priceStatus"] = isService
        ? "service"
        : "unclear";
      let referencePricePerKg: number | null = null;
      let referenceRangeText = "—";
      let deviationPct: number | null = null;
      let priceNote: string | undefined;

      if (!isService && priceNorm.normalizedPricePerKg !== null) {
        const priceKg = priceNorm.normalizedPricePerKg;
        if (inv.invoiceType === "purchase") {
          const invItem = matchInventoryPurchaseItem(
            line.rawName,
            inventoryData,
          );
          if (!invItem) {
            priceStatus = "no_baseline";
            priceNote = "لا يوجد سعر شراء مرجعي مسجل لهذا الصنف";
          } else {
            matchedProduct = invItem.name;
            allProductNames.add(invItem.name);
            const unitSpec = resolveRefInventoryUnitFactor(invItem.unit);
            const rawRef =
              invItem.latestPrice > 0 ? invItem.latestPrice : invItem.avgPrice;
            const refPerKg =
              unitSpec.kind === "kg" && rawRef > 0
                ? round2(rawRef / unitSpec.kgFactor)
                : round2(rawRef);
            if (refPerKg > 0) {
              referencePricePerKg = refPerKg;
              const avgNorm =
                unitSpec.kind === "kg" && invItem.avgPrice > 0
                  ? round2(invItem.avgPrice / unitSpec.kgFactor)
                  : round2(invItem.avgPrice);
              referenceRangeText = `أحدث ${fmtNum(refPerKg)} / متوسط ${fmtNum(avgNorm)} ج.م/كجم`;
              deviationPct = round2(((priceKg - refPerKg) / refPerKg) * 100);
              if (Math.abs(deviationPct) > 10) {
                priceStatus = "deviation";
                priceNote = `انحراف سعر شراء ${deviationPct > 0 ? "+" : ""}${deviationPct}% عن آخر سعر (${fmtNum(refPerKg)} ج.م/كجم)`;
                issues.push(priceNote);
              } else {
                priceStatus = "ok";
              }
            } else {
              priceStatus = "no_baseline";
            }
          }
        } else {
          // Sales or unknown invoice: match 14d/60d baselines via anomaly-engine
          const baseline = matchSalesBaseline(line.rawName, baselines.byProduct);
          if (!baseline) {
            priceStatus = "no_baseline";
            priceNote = "الصنف غير موجود في نطاقات أسعار آخر 60 يوماً";
          } else {
            matchedProduct = baseline.displayName;
            allProductNames.add(baseline.displayName);

            const scaleHit = detectUnitScaleMismatch(
              priceKg,
              baseline.rawMedian60d,
            );
            if (scaleHit) {
              priceStatus = "unit_error";
              const dir =
                scaleHit.direction === "divided"
                  ? `÷${scaleHit.factor}`
                  : `×${scaleHit.factor}`;
              priceNote = `خطأ وحدة محتمل (${dir}): ${fmtNum(priceKg)} ج.م/كجم مقابل مرجعي ${fmtNum(baseline.rawMedian60d)} (المتوقع ~${fmtNum(scaleHit.correctedPrice)} ج.م/كجم)`;
              issues.push(priceNote);
              referencePricePerKg = baseline.rawMedian60d;
              referenceRangeText = `مرجعي ${fmtNum(baseline.rawMedian60d)} ج.م/كجم`;
            } else {
              const override = findProductOverride(
                pricingConfig,
                baseline.productKey,
                baseline.displayName,
                line.rawName,
              );

              const evalTier = (t: "retail" | "wholesale") => {
                const chosen = chooseLineBaseline(baseline, t);
                const bounds = resolveOverrideBounds(override, t);
                const allowedPct = bounds?.deviationPct ?? defaultDeviationPct;
                const ref = chosen.price;
                const dev =
                  ref > 0 ? round2(((priceKg - ref) / ref) * 100) : 0;
                const outOfBounds =
                  bounds &&
                  ((bounds.min !== undefined && priceKg < bounds.min) ||
                    (bounds.max !== undefined && priceKg > bounds.max));
                const outOfPct =
                  bounds?.min === undefined && bounds?.max === undefined
                    ? ref > 0 && Math.abs(dev) > allowedPct
                    : Boolean(outOfBounds);
                const w14 =
                  t === "wholesale"
                    ? baseline.window14d.wholesale ?? baseline.window14d.overall
                    : baseline.window14d.retail ?? baseline.window14d.overall;
                const w60 =
                  t === "wholesale"
                    ? baseline.window60d.wholesale ?? baseline.window60d.overall
                    : baseline.window60d.retail ?? baseline.window60d.overall;
                return { chosen, bounds, allowedPct, ref, dev, outOfPct, w14, w60 };
              };

              if (tier === "ambiguous") {
                const rEval = evalTier("retail");
                const wEval = evalTier("wholesale");
                const passesEither = !rEval.outOfPct || !wEval.outOfPct;
                referencePricePerKg = rEval.ref || wEval.ref;
                referenceRangeText = `جملة ${fmtNum(wEval.ref)} / قطاعي ${fmtNum(rEval.ref)} ج.م/كجم`;
                if (passesEither) {
                  priceStatus = "ok";
                  deviationPct = !wEval.outOfPct ? wEval.dev : rEval.dev;
                } else {
                  priceStatus = "deviation";
                  deviationPct =
                    Math.abs(wEval.dev) < Math.abs(rEval.dev)
                      ? wEval.dev
                      : rEval.dev;
                  priceNote = `السعر (${fmtNum(priceKg)} ج.م/كجم) خارج نطاق الجملة (${fmtNum(wEval.ref)}) والقطاعي (${fmtNum(rEval.ref)})`;
                  issues.push(priceNote);
                }
              } else {
                const effectiveTier: "retail" | "wholesale" =
                  tier === "wholesale" ? "wholesale" : "retail";
                const ev = evalTier(effectiveTier);
                referencePricePerKg = ev.ref;
                deviationPct = ev.dev;
                const rangeStats = ev.w14 ?? ev.w60;
                const tierLabel =
                  effectiveTier === "wholesale" ? "جملة" : "قطاعي";
                referenceRangeText = rangeStats
                  ? `${tierLabel} ${fmtNum(ev.ref)} (${fmtNum(rangeStats.min)}–${fmtNum(rangeStats.max)})`
                  : `${tierLabel} ${fmtNum(ev.ref)} ج.م/كجم`;

                if (ev.outOfPct) {
                  priceStatus = "deviation";
                  priceNote = `انحراف ${ev.dev > 0 ? "+" : ""}${ev.dev}% عن ${tierLabel} (${fmtNum(ev.ref)} ج.م/كجم، المسموح ±${ev.allowedPct}%)`;
                  issues.push(priceNote);
                } else {
                  priceStatus = "ok";
                }
              }
            }
          }
        }
      }

      if (issues.length > 0) {
        anomalies.push({
          id: `inv_review_${invIdx}_${anomalies.length}`,
          section: inv.invoiceType === "purchase" ? "inventory" : "pricing",
          category:
            priceStatus === "unit_error" ? "unit_error" : "price_deviation",
          severity:
            priceStatus === "unit_error" || arith.status === "mismatch"
              ? "danger"
              : "warning",
          title: `${line.rawName}: ${issues[0]}`,
          message: issues.join(" | "),
          productName: matchedProduct || line.rawName,
          metricValue: priceNorm.normalizedPricePerKg ?? undefined,
          baselineValue: referencePricePerKg ?? undefined,
          deviationPct: deviationPct ?? undefined,
        });
      }

      reviewedLines.push({
        rawName: line.rawName,
        matchedProduct,
        isService,
        qty: line.qty,
        unit: line.unit,
        bagWeightKg: line.bagWeightKg,
        normalizedQtyKg: qtyNorm.normalizedQtyKg,
        unitPrice: line.unitPrice,
        priceUnit: line.priceUnit,
        normalizedUnitPricePerKg: priceNorm.normalizedPricePerKg,
        printedLineTotal: line.lineTotal,
        expectedLineTotal: arith.expectedLineTotal,
        arithmeticStatus: arith.status,
        arithmeticNote: arith.note,
        priceStatus,
        referencePricePerKg,
        referenceRangeText,
        deviationPct,
        priceNote,
        issues,
      });
    }

    // Pass 2: Invoice-level arithmetic check: sumLines - discount + freight + tax vs printedTotal
    const linesWithTotals = reviewedLines.filter(
      (l) => l.printedLineTotal !== null,
    );
    const allLinesHaveTotals =
      reviewedLines.length > 0 &&
      linesWithTotals.length === reviewedLines.length;
    const sumLines = allLinesHaveTotals
      ? round2(
          linesWithTotals.reduce(
            (s, l) => s + (l.printedLineTotal || 0),
            0,
          ),
        )
      : null;
    const discount = inv.discount ?? 0;
    const freight = inv.freight ?? 0;
    const tax = inv.tax ?? 0;
    const expectedNetTotal =
      sumLines !== null
        ? round2(sumLines - discount + freight + tax)
        : null;
    const totalTolerance = Math.max(1, inv.lines.length * 0.5);

    let totalStatus: ReviewedInvoiceSummary["totalStatus"] = "unclear";
    let totalNote: string | undefined;
    if (expectedNetTotal === null || inv.printedTotal === null) {
      totalStatus = "unclear";
      totalNote = "تعذر مطابقة الإجمالي النهائي لعدم وضوح بعض الأرقام بالصورة";
    } else if (Math.abs(expectedNetTotal - inv.printedTotal) <= totalTolerance) {
      totalStatus = "ok";
    } else if (
      inv.previousBalanceOrReturn !== null &&
      Math.abs(
        expectedNetTotal + inv.previousBalanceOrReturn - inv.printedTotal,
      ) <= totalTolerance
    ) {
      totalStatus = "includes_prev_balance";
      totalNote = `الإجمالي المطبوع (${fmtNum(inv.printedTotal)}) يدمج الرصيد السابق/المرتجع (${fmtNum(inv.previousBalanceOrReturn)}) مع صافي الفاتورة (${fmtNum(expectedNetTotal)})`;
    } else {
      totalStatus = "mismatch";
      totalNote = `فرق في الإجمالي: الصافي المحسوب ${fmtNum(expectedNetTotal)} ج.م مقابل المطبوع ${fmtNum(inv.printedTotal)} ج.م`;
    }

    const hasIssue =
      totalStatus === "mismatch" ||
      reviewedLines.some(
        (l) =>
          l.arithmeticStatus === "mismatch" ||
          l.priceStatus === "unit_error" ||
          l.priceStatus === "deviation",
      );
    const hasUnclear =
      inv.unclearFields.length > 0 ||
      totalStatus === "unclear" ||
      reviewedLines.some(
        (l) =>
          l.arithmeticStatus === "unclear" ||
          l.priceStatus === "unclear" ||
          l.issues.some((i) => i.includes("يحتاج تأكيد")),
      );

    const verdict: ReviewedInvoiceSummary["verdict"] = hasIssue
      ? "needs_review"
      : hasUnclear
        ? "unclear"
        : "ok";

    reviews.push({
      index: invIdx,
      invoiceType: inv.invoiceType,
      partyName: inv.partyName,
      invoiceDate: inv.invoiceDate,
      invoiceNumber: inv.invoiceNumber,
      tier,
      invoiceTotalKg,
      lines: reviewedLines,
      sumLines,
      discount,
      freight,
      tax,
      expectedNetTotal,
      printedTotal: inv.printedTotal,
      previousBalanceOrReturn: inv.previousBalanceOrReturn,
      totalTolerance,
      totalStatus,
      totalNote,
      unclearFields: inv.unclearFields,
      verdict,
    });
  });

  // Build concise Arabic report focusing strictly on prices + totals + unclear fields
  const answerLines: string[] = [];
  const tableRows: ExportRowRecord[] = [];
  let totalOkLines = 0;
  let totalIssueLines = 0;
  let totalUnclearCount = 0;

  for (const rev of reviews) {
    const typeAr =
      rev.invoiceType === "purchase"
        ? "مشتريات"
        : rev.invoiceType === "sales"
          ? "مبيعات"
          : "غير محدد النوع";
    const tierAr =
      rev.tier === "wholesale"
        ? `جملة (${fmtNum(rev.invoiceTotalKg, 0)} كجم)`
        : rev.tier === "retail"
          ? `قطاعي (${fmtNum(rev.invoiceTotalKg, 0)} كجم)`
          : rev.tier === "purchase"
            ? "شراء"
            : "شريحة غير محسومة";
    const verdictBadge =
      rev.verdict === "ok"
        ? "✅ سليمة"
        : rev.verdict === "needs_review"
          ? "⚠️ تحتاج مراجعة"
          : "❓ غير واضحة جزئياً";

    const headerTitle =
      reviews.length > 1
        ? `**فاتورة #${rev.index + 1} (${typeAr} · ${tierAr}) — ${verdictBadge}**`
        : `**مراجعة الفاتورة (${typeAr} · ${tierAr}) — ${verdictBadge}**`;
    answerLines.push(headerTitle);

    const metaParts: string[] = [];
    if (rev.partyName) metaParts.push(`الطرف: ${rev.partyName}`);
    if (rev.invoiceNumber) metaParts.push(`رقم: ${rev.invoiceNumber}`);
    if (rev.invoiceDate) metaParts.push(`التاريخ: ${rev.invoiceDate}`);
    if (metaParts.length > 0) answerLines.push(metaParts.join(" | "));

    for (const l of rev.lines) {
      const hasLineIssue =
        l.arithmeticStatus === "mismatch" ||
        l.priceStatus === "unit_error" ||
        l.priceStatus === "deviation";
      const hasLineUnclear =
        l.arithmeticStatus === "unclear" ||
        l.priceStatus === "unclear" ||
        l.issues.some((i) => i.includes("يحتاج تأكيد"));

      if (hasLineIssue) totalIssueLines++;
      else if (hasLineUnclear) totalUnclearCount++;
      else totalOkLines++;

      const statusText = hasLineIssue
        ? `⚠️ ${l.issues[0]}`
        : hasLineUnclear
          ? `❓ ${l.issues[0] || "يحتاج تأكيد"}`
          : l.priceStatus === "no_baseline"
            ? "✅ الحساب سليم (لا يوجد مرجع سعر)"
            : "✅ سليم";

      const qtyText =
        l.qty !== null
          ? `${fmtNum(l.qty)} ${unitLabelAr(l.unit)}${l.bagWeightKg ? ` (${l.bagWeightKg} كجم)` : ""}`
          : "غير واضح";
      const priceText =
        l.unitPrice !== null
          ? `${fmtNum(l.unitPrice)}/${unitLabelAr(l.priceUnit)}`
          : "غير واضح";

      answerLines.push(
        `• **${l.matchedProduct || l.rawName}** (${qtyText} × ${priceText} = ${fmtNum(l.printedLineTotal)} ج.م): ${statusText}`,
      );

      tableRows.push({
        invoice: reviews.length > 1 ? `#${rev.index + 1}` : "1",
        product: l.matchedProduct || l.rawName,
        qty: qtyText,
        invoicePrice:
          l.normalizedUnitPricePerKg !== null
            ? `${fmtNum(l.normalizedUnitPricePerKg)} ج.م/كجم`
            : priceText,
        reference: l.referenceRangeText,
        lineTotal: l.printedLineTotal ?? "غير واضح",
        status: hasLineIssue ? "مراجعة" : hasLineUnclear ? "غير واضح" : "سليم",
      });
    }

    // Invoice totals summary
    const adjParts: string[] = [];
    if (rev.discount) adjParts.push(`خصم ${fmtNum(rev.discount)}`);
    if (rev.freight) adjParts.push(`نولون ${fmtNum(rev.freight)}`);
    if (rev.tax) adjParts.push(`ضريبة ${fmtNum(rev.tax)}`);
    const adjNote = adjParts.length ? ` (${adjParts.join("، ")})` : "";
    if (rev.totalStatus === "ok") {
      answerLines.push(
        `• **الإجمالي النهائي:** ${fmtNum(rev.printedTotal)} ج.م${adjNote} — ✅ مطابق للمحسوب (${fmtNum(rev.expectedNetTotal)} ج.م).`,
      );
    } else if (rev.totalNote) {
      answerLines.push(`• **الإجمالي النهائي:** ⚠️ ${rev.totalNote}`);
    }
    if (rev.previousBalanceOrReturn !== null) {
      answerLines.push(
        `• **رصيد سابق/مرتجع منفصل:** ${fmtNum(rev.previousBalanceOrReturn)} ج.م`,
      );
    }
    if (rev.unclearFields.length > 0) {
      totalUnclearCount += rev.unclearFields.length;
      answerLines.push(
        `• **حقول غير واضحة بالصورة (تحتاج تأكيد):** ${rev.unclearFields.join("، ")}`,
      );
    }
    answerLines.push("");
  }

  const firstRev = reviews[0];
  const kpis: AgentQueryKpi[] = [
    {
      label: "الإجمالي المطبوع",
      value:
        firstRev?.printedTotal !== null && firstRev?.printedTotal !== undefined
          ? `${fmtNum(firstRev.printedTotal)} ج.م`
          : "غير واضح",
      rawValue: firstRev?.printedTotal ?? undefined,
      tone: firstRev?.totalStatus === "ok" ? "success" : "warning",
    },
    {
      label: "المحسوب من البنود",
      value:
        firstRev?.expectedNetTotal !== null &&
        firstRev?.expectedNetTotal !== undefined
          ? `${fmtNum(firstRev.expectedNetTotal)} ج.م`
          : "غير واضح",
      rawValue: firstRev?.expectedNetTotal ?? undefined,
      tone: firstRev?.totalStatus === "mismatch" ? "danger" : "neutral",
    },
    {
      label: "بنود سليمة / تنبيهات",
      value: `${totalOkLines} سليم · ${totalIssueLines} تنبيه`,
      tone: totalIssueLines > 0 ? "danger" : "success",
    },
  ];

  const columns =
    reviews.length > 1
      ? [
          { key: "invoice", header: "الفاتورة", type: "string" as const, width: 10 },
          { key: "product", header: "الصنف", type: "string" as const, width: 22 },
          { key: "qty", header: "الكمية", type: "string" as const, width: 14 },
          {
            key: "invoicePrice",
            header: "سعر الفاتورة",
            type: "string" as const,
            width: 15,
          },
          {
            key: "reference",
            header: "المرجع (14/60 ي)",
            type: "string" as const,
            width: 22,
          },
          {
            key: "lineTotal",
            header: "الإجمالي",
            type: "currency" as const,
            width: 13,
          },
          { key: "status", header: "الحالة", type: "string" as const, width: 12 },
        ]
      : [
          { key: "product", header: "الصنف", type: "string" as const, width: 22 },
          { key: "qty", header: "الكمية", type: "string" as const, width: 14 },
          {
            key: "invoicePrice",
            header: "سعر الفاتورة",
            type: "string" as const,
            width: 15,
          },
          {
            key: "reference",
            header: "المرجع (14/60 ي)",
            type: "string" as const,
            width: 22,
          },
          {
            key: "lineTotal",
            header: "الإجمالي",
            type: "currency" as const,
            width: 13,
          },
          { key: "status", header: "الحالة", type: "string" as const, width: 12 },
        ];

  const table: ExportTableSpec = {
    id: "invoice_review",
    title:
      reviews.length > 1
        ? `مراجعة ${reviews.length} فواتير`
        : `مراجعة الفاتورة${firstRev?.partyName ? ` — ${firstRev.partyName}` : ""}`,
    subtitle: `تقرير مرجعي حتى ${baselines.latestDate || "اليوم"} · الأسعار والحسابات فقط`,
    sheetName: "مراجعة الفاتورة",
    columns,
    rows: tableRows,
  };

  return {
    reviews,
    extractedNumbers: Array.from(extractedNumberSet),
    primaryPartyName,
    productNames: Array.from(allProductNames),
    result: {
      answer: answerLines.join("\n").trim(),
      source: "llm",
      section: "pricing",
      kpis,
      table,
      ...(anomalies.length ? { anomalies } : {}),
    },
  };
}
