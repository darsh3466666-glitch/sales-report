import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AgentQueryKpi,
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
