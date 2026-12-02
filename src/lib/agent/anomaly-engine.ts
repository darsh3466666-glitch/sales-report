import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AlertSeverity,
  type PriceRangeConfig,
  type ProductPriceOverride,
} from "./types";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  mapToTargetPricingProduct,
  normalizeRawProductName,
} from "@/components/dashboard/daily-pricing/pricing-types";

const UNIT_SCALE_FACTORS = [10, 25, 40, 50, 100, 1000] as const;
const UNIT_SCALE_TOLERANCE = 0.1805; // ±18% with IEEE-754 float boundary epsilon
const MS_PER_DAY = 86_400_000;

const EXTRA_SERVICE_KEYWORDS = [
  "مصنعية",
  "مصنعيه",
  "اجور عمال",
  "أجور عمال",
  "اجور تصنيع",
  "أجور تصنيع",
  "اجور نقل",
  "أجور نقل",
  "مصاريف نقل",
];

/**
 * Normalizes Arabic text identically to excel-parser.functions.ts without
 * importing browser/Firestore/XLSX dependencies (Web Worker safe).
 */
export function normalizeArabicName(name: string): string {
  if (!name) return "";
  return (
    String(name)
      // eslint-disable-next-line no-misleading-character-class
      .replace(/[\u00A0\u200B\u200C\u200D\uFEFF]/g, " ")
      .replace(/ـ/g, "")
      .replace(/[()\-–—_/,]+/g, " ")
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[أإآا]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .replace(/عبد\s+/g, "عبد")
  );
}

/**
 * Generates normalized lookup keys (with and without leading "ال") matching
 * excel-parser.functions.ts for resilient cross-report customer matching.
 */
export function getCustomerLookupKeys(name: string): string[] {
  if (!name) return [];
  const norm = normalizeArabicName(name);
  if (!norm) return [];
  const keys = new Set<string>([norm]);
  const noAl = norm
    .replace(/(?:^|\s)ال/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (noAl.length > 2) keys.add(noAl);
  return Array.from(keys);
}

function isServiceLine(
  customerName?: string | null,
  productName?: string | null,
): boolean {
  if (isExcludedCustomer(customerName) || isExcludedCustomer(productName)) {
    return true;
  }
  const prodNorm = normalizeRawProductName(String(productName || ""));
  if (!prodNorm) return true;
  return EXTRA_SERVICE_KEYWORDS.some((kw) =>
    prodNorm.includes(normalizeRawProductName(kw)),
  );
}

function isCashCustomerName(name?: string | null): boolean {
  if (!name) return false;
  const norm = normalizeArabicName(name).replace(/\s+/g, "");
  return (
    norm.includes("نقدي") ||
    norm.includes("نقدى") ||
    norm === "كاش" ||
    norm === "عميلكاش"
  );
}

function parseIsoDateMs(dateStr?: string | null): number {
  if (!dateStr) return NaN;
  const m = String(dateStr)
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  const ts = Date.parse(String(dateStr));
  return Number.isFinite(ts) ? ts : NaN;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function calcMedian(sortedOrRaw: number[]): number {
  if (sortedOrRaw.length === 0) return 0;
  const arr = [...sortedOrRaw].sort((a, b) => a - b);
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 === 0 ? (arr[mid - 1] + arr[mid]) / 2 : arr[mid];
}

function calcQuantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const pos = (sortedAsc.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sortedAsc[base + 1] ?? sortedAsc[base];
  return sortedAsc[base] + rest * (next - sortedAsc[base]);
}

function calcCv(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  if (mean <= 0) return 0;
  const variance =
    values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

function slugKey(raw: string): string {
  return normalizeArabicName(raw).replace(/\s+/g, "_").slice(0, 48) || "item";
}

export interface NormalizedPricingLine {
  date: string;
  ageDays: number;
  customerName: string;
  customerNorm: string;
  rawProductName: string;
  productKey: string;
  displayProductName: string;
  quantity: number;
  totalAmount: number;
  effectivePrice: number;
  tier: "retail" | "wholesale";
  isUnitError: boolean;
  unitErrorFactor?: number;
  unitErrorDirection?: "multiplied" | "divided";
  suspectedUnitPrice?: number;
  suspectedQty?: number;
}

export interface TierPriceStats {
  count: number;
  totalQty: number;
  totalAmount: number;
  min: number;
  max: number;
  median: number;
  weightedAvg: number;
  iqr: number;
}

export interface WindowTierSet {
  overall: TierPriceStats | null;
  retail: TierPriceStats | null;
  wholesale: TierPriceStats | null;
}

export interface ProductPriceBaseline {
  productKey: string;
  displayName: string;
  rawMedian60d: number;
  unitErrorCount60d: number;
  window14d: WindowTierSet;
  window60d: WindowTierSet;
  prior14d: WindowTierSet;
  prior60d: WindowTierSet;
  effectiveRetailPrice: number;
  effectiveWholesalePrice: number;
  effectiveOverallPrice: number;
  customerLastPrice: Record<
    string,
    { price: number; date: string; qty: number }
  >;
}

export interface PriceBaselinesResult {
  latestDate: string;
  byProduct: Record<string, ProductPriceBaseline>;
  list: ProductPriceBaseline[];
  unitErrors: NormalizedPricingLine[];
  cleanLines: NormalizedPricingLine[];
  allLines: NormalizedPricingLine[];
}

function resolveProductIdentity(rawName: string): {
  productKey: string;
  displayName: string;
} {
  const trimmed = String(rawName || "").trim();
  const mapped = mapToTargetPricingProduct(trimmed);
  if (mapped) {
    return { productKey: mapped, displayName: mapped };
  }
  const normalized = normalizeRawProductName(trimmed)
    .replace(/\s+/g, " ")
    .trim();
  return {
    productKey: normalized || trimmed,
    displayName: trimmed || normalized,
  };
}

function computeTierStats(
  lines: NormalizedPricingLine[],
): TierPriceStats | null {
  if (lines.length === 0) return null;
  const prices = lines.map((l) => l.effectivePrice).sort((a, b) => a - b);
  const med = calcMedian(prices);
  const q1 = calcQuantile(prices, 0.25);
  const q3 = calcQuantile(prices, 0.75);
  const iqr = Math.max(0, q3 - q1);

  // Robust IQR + [0.5x..2.0x] trimmed weighted average
  const ratioFiltered = lines.filter(
    (l) => l.effectivePrice >= 0.5 * med && l.effectivePrice <= 2.0 * med,
  );
  const basePool = ratioFiltered.length > 0 ? ratioFiltered : lines;
  const iqrLow = q1 - 1.5 * iqr;
  const iqrHigh = q3 + 1.5 * iqr;
  const iqrTrimmed =
    iqr > 0
      ? basePool.filter(
          (l) => l.effectivePrice >= iqrLow && l.effectivePrice <= iqrHigh,
        )
      : basePool;
  const finalPool = iqrTrimmed.length >= 2 ? iqrTrimmed : basePool;

  let sumWeight = 0;
  let sumWeighted = 0;
  let totalQty = 0;
  let totalAmount = 0;
  for (const l of lines) {
    totalQty += l.quantity;
    totalAmount += l.totalAmount;
  }
  for (const l of finalPool) {
    const w = l.quantity > 0 ? l.quantity : 1;
    sumWeight += w;
    sumWeighted += l.effectivePrice * w;
  }

  return {
    count: lines.length,
    totalQty: round2(totalQty),
    totalAmount: round2(totalAmount),
    min: round2(prices[0]),
    max: round2(prices[prices.length - 1]),
    median: round2(med),
    weightedAvg: round2(sumWeight > 0 ? sumWeighted / sumWeight : med),
    iqr: round2(iqr),
  };
}

function detectUnitScaleMismatch(
  price: number,
  rawMedian: number,
): {
  factor: number;
  direction: "multiplied" | "divided";
  correctedPrice: number;
} | null {
  if (price <= 0 || rawMedian <= 0) return null;
  const ratio = price / rawMedian;
  const invRatio = rawMedian / price;

  for (const factor of UNIT_SCALE_FACTORS) {
    if (Math.abs(ratio - factor) / factor <= UNIT_SCALE_TOLERANCE) {
      return {
        factor,
        direction: "multiplied",
        correctedPrice: round2(price / factor),
      };
    }
    if (Math.abs(invRatio - factor) / factor <= UNIT_SCALE_TOLERANCE) {
      return {
        factor,
        direction: "divided",
        correctedPrice: round2(price * factor),
      };
    }
  }
  return null;
}

function sortReportsDescending(salesReports: any[]): any[] {
  if (!Array.isArray(salesReports)) return [];
  return [...salesReports]
    .filter((r) => r?.report?.report_date)
    .sort((a, b) =>
      String(b.report.report_date).localeCompare(String(a.report.report_date)),
    );
}

function findProductOverride(
  config: PriceRangeConfig,
  productKey: string,
  displayName: string,
  rawName: string,
): ProductPriceOverride | undefined {
  const overrides = config?.overrides;
  if (!overrides || typeof overrides !== "object") return undefined;

  if (overrides[displayName]) return overrides[displayName];
  if (overrides[productKey]) return overrides[productKey];
  if (overrides[rawName]) return overrides[rawName];

  const targetKeys = new Set([
    normalizeRawProductName(displayName),
    normalizeRawProductName(productKey),
    normalizeRawProductName(rawName),
    normalizeArabicName(displayName),
    normalizeArabicName(rawName),
  ]);

  for (const [k, val] of Object.entries(overrides)) {
    if (
      targetKeys.has(normalizeRawProductName(k)) ||
      targetKeys.has(normalizeArabicName(k))
    ) {
      return val;
    }
  }
  return undefined;
}

/**
 * Computes dual-window (14d + 60d), unit-error-isolated, tier-split (retail vs wholesale)
 * price baselines across ALL commodities and feeds.
 */
export function computeProductPriceBaselines(
  salesReports: any[],
  pricingConfig: PriceRangeConfig = DEFAULT_PRICE_RANGE_CONFIG,
): PriceBaselinesResult {
  const cfg = { ...DEFAULT_PRICE_RANGE_CONFIG, ...(pricingConfig || {}) };
  const sorted = sortReportsDescending(salesReports);
  if (sorted.length === 0) {
    return {
      latestDate: "",
      byProduct: {},
      list: [],
      unitErrors: [],
      cleanLines: [],
      allLines: [],
    };
  }

  const latestDate = String(sorted[0].report.report_date);
  const latestMs = parseIsoDateMs(latestDate);
  const longDays = Math.max(7, Number(cfg.longWindowDays) || 60);
  const shortDays = Math.max(1, Number(cfg.shortWindowDays) || 14);
  const wholesaleThresholdKg = Math.max(
    1,
    Number(cfg.wholesaleThresholdKg) || 1000,
  );

  // Step (a): Extract lines, exclude service lines & qty <= 0, compute effectivePrice
  const rawLines: NormalizedPricingLine[] = [];
  for (const rep of sorted) {
    const repDate = String(rep?.report?.report_date || "");
    const repMs = parseIsoDateMs(repDate);
    if (!Number.isFinite(repMs) || !Number.isFinite(latestMs)) continue;
    const ageDays = Math.round((latestMs - repMs) / MS_PER_DAY);
    if (ageDays < 0 || ageDays > longDays) continue;

    for (const cp of rep.customerProducts || []) {
      const custName = String(cp?.customer_name || "").trim();
      const rawProd = String(cp?.product_name || "").trim();
      if (!custName || !rawProd) continue;
      if (isServiceLine(custName, rawProd)) continue;

      const qty = Number(cp?.quantity);
      const amount = Number(cp?.total_amount) || 0;
      if (!Number.isFinite(qty) || qty <= 0) continue;

      const explicitUnit =
        cp?.unit_price !== null && cp?.unit_price !== undefined
          ? Number(cp.unit_price)
          : NaN;
      const effectivePrice =
        Number.isFinite(explicitUnit) && explicitUnit > 0
          ? explicitUnit
          : qty > 0
            ? amount / qty
            : 0;
      if (!Number.isFinite(effectivePrice) || effectivePrice <= 0) continue;

      const { productKey, displayName } = resolveProductIdentity(rawProd);
      rawLines.push({
        date: repDate,
        ageDays,
        customerName: custName,
        customerNorm: normalizeArabicName(custName),
        rawProductName: rawProd,
        productKey,
        displayProductName: displayName,
        quantity: qty,
        totalAmount: amount,
        effectivePrice: round2(effectivePrice),
        tier: qty >= wholesaleThresholdKg ? "wholesale" : "retail",
        isUnitError: false,
      });
    }
  }

  // Group raw lines by productKey
  const byProductRaw = new Map<string, NormalizedPricingLine[]>();
  for (const line of rawLines) {
    const arr = byProductRaw.get(line.productKey);
    if (arr) arr.push(line);
    else byProductRaw.set(line.productKey, [line]);
  }

  const byProduct: Record<string, ProductPriceBaseline> = {};
  const list: ProductPriceBaseline[] = [];
  const unitErrors: NormalizedPricingLine[] = [];
  const cleanLines: NormalizedPricingLine[] = [];

  for (const [productKey, lines] of byProductRaw.entries()) {
    // Step (b): UNIT ERROR ISOLATION FIRST (BEFORE <1000kg tier split!)
    const rawMedian60d = calcMedian(lines.map((l) => l.effectivePrice));
    let unitErrorCount60d = 0;

    for (const line of lines) {
      if (lines.length >= 3) {
        const hit = detectUnitScaleMismatch(line.effectivePrice, rawMedian60d);
        if (hit) {
          line.isUnitError = true;
          line.unitErrorFactor = hit.factor;
          line.unitErrorDirection = hit.direction;
          line.suspectedUnitPrice = hit.correctedPrice;
          line.suspectedQty =
            hit.direction === "multiplied"
              ? round2(line.quantity * hit.factor)
              : round2(line.quantity / hit.factor);
          unitErrorCount60d++;
          unitErrors.push(line);
          continue;
        }
      }
      cleanLines.push(line);
    }

    const clean60 = lines.filter((l) => !l.isUnitError);
    const clean14 = clean60.filter((l) => l.ageDays <= shortDays);

    const buildWindowSet = (pool: NormalizedPricingLine[]): WindowTierSet => ({
      overall: computeTierStats(pool),
      retail: computeTierStats(pool.filter((l) => l.tier === "retail")),
      wholesale: computeTierStats(pool.filter((l) => l.tier === "wholesale")),
    });

    const w60 = buildWindowSet(clean60);
    const w14 = buildWindowSet(clean14);

    // Exclude today's lines (ageDays === 0) from reference baselines when prior history exists
    // so today's anomalies or market shifts never dilute their own reference baseline.
    const priorPool60 = clean60.filter((l) => l.date < latestDate);
    const priorPool14 = priorPool60.filter((l) => l.ageDays <= shortDays);
    const p60 = priorPool60.length > 0 ? buildWindowSet(priorPool60) : w60;
    const p14 =
      priorPool14.length > 0
        ? buildWindowSet(priorPool14)
        : priorPool60.length > 0
          ? p60
          : w14;

    // Fallback: prefer 14d tier if >= 5, else 60d tier if >= 5, else overall clean
    const pickStatsPrice = (s: TierPriceStats | null) =>
      s ? s.weightedAvg || s.median : 0;

    const effectiveOverallPrice =
      (p14.overall && p14.overall.count >= 5
        ? pickStatsPrice(p14.overall)
        : 0) ||
      pickStatsPrice(p60.overall) ||
      round2(rawMedian60d);

    const effectiveRetailPrice =
      (p14.retail && p14.retail.count >= 5 ? pickStatsPrice(p14.retail) : 0) ||
      (p60.retail && p60.retail.count >= 5 ? pickStatsPrice(p60.retail) : 0) ||
      effectiveOverallPrice;

    const effectiveWholesalePrice =
      (p14.wholesale && p14.wholesale.count >= 5
        ? pickStatsPrice(p14.wholesale)
        : 0) ||
      (p60.wholesale && p60.wholesale.count >= 5
        ? pickStatsPrice(p60.wholesale)
        : 0) ||
      effectiveOverallPrice;

    // Track each customer's most recent clean price prior to today (or latest seen if querying)
    const customerLastPrice: Record<
      string,
      { price: number; date: string; qty: number }
    > = {};
    // clean60 is already ordered roughly descending by date (since sorted reports are descending)
    const cleanChronoDesc = [...clean60].sort((a, b) =>
      b.date.localeCompare(a.date),
    );
    for (const l of cleanChronoDesc) {
      if (l.date < latestDate && !customerLastPrice[l.customerNorm]) {
        customerLastPrice[l.customerNorm] = {
          price: l.effectivePrice,
          date: l.date,
          qty: l.quantity,
        };
      }
    }

    const displayName = lines[0]?.displayProductName || productKey;
    const baseline: ProductPriceBaseline = {
      productKey,
      displayName,
      rawMedian60d: round2(rawMedian60d),
      unitErrorCount60d,
      window14d: w14,
      window60d: w60,
      prior14d: p14,
      prior60d: p60,
      effectiveRetailPrice: round2(effectiveRetailPrice),
      effectiveWholesalePrice: round2(effectiveWholesalePrice),
      effectiveOverallPrice: round2(effectiveOverallPrice),
      customerLastPrice,
    };

    byProduct[productKey] = baseline;
    list.push(baseline);
  }

  list.sort(
    (a, b) =>
      (b.window60d.overall?.totalAmount || 0) -
      (a.window60d.overall?.totalAmount || 0),
  );

  return {
    latestDate,
    byProduct,
    list,
    unitErrors,
    cleanLines,
    allLines: rawLines,
  };
}

function chooseLineBaseline(
  baseline: ProductPriceBaseline,
  tier: "retail" | "wholesale",
): {
  price: number;
  source: string;
  baseline14d: number | null;
  baseline60d: number | null;
} {
  const s14Tier =
    tier === "wholesale"
      ? baseline.prior14d.wholesale
      : baseline.prior14d.retail;
  const s60Tier =
    tier === "wholesale"
      ? baseline.prior60d.wholesale
      : baseline.prior60d.retail;
  const s14All = baseline.prior14d.overall;
  const s60All = baseline.prior60d.overall;

  const b14 =
    s14Tier && s14Tier.count >= 5
      ? s14Tier.weightedAvg || s14Tier.median
      : s14All && s14All.count >= 5
        ? s14All.weightedAvg || s14All.median
        : null;
  const b60 =
    s60Tier && s60Tier.count >= 5
      ? s60Tier.weightedAvg || s60Tier.median
      : s60All
        ? s60All.weightedAvg || s60All.median
        : null;

  if (s14Tier && s14Tier.count >= 5) {
    return {
      price: s14Tier.weightedAvg || s14Tier.median,
      source: `14d_${tier}`,
      baseline14d: b14,
      baseline60d: b60,
    };
  }
  if (s60Tier && s60Tier.count >= 5) {
    return {
      price: s60Tier.weightedAvg || s60Tier.median,
      source: `60d_${tier}`,
      baseline14d: b14,
      baseline60d: b60,
    };
  }
  if (s14All && s14All.count >= 5) {
    return {
      price: s14All.weightedAvg || s14All.median,
      source: "14d_overall_fallback",
      baseline14d: b14,
      baseline60d: b60,
    };
  }
  return {
    price:
      (s60All ? s60All.weightedAvg || s60All.median : 0) ||
      baseline.effectiveOverallPrice ||
      baseline.rawMedian60d,
    source: "60d_overall_fallback",
    baseline14d: b14,
    baseline60d: b60,
  };
}

function resolveOverrideBounds(
  override: ProductPriceOverride | undefined,
  tier: "retail" | "wholesale",
): { min?: number; max?: number; deviationPct?: number } | null {
  if (!override) return null;
  const min =
    tier === "wholesale"
      ? (override.wholesaleMinPrice ?? override.minPrice)
      : (override.retailMinPrice ?? override.minPrice);
  const max =
    tier === "wholesale"
      ? (override.wholesaleMaxPrice ?? override.maxPrice)
      : (override.retailMaxPrice ?? override.maxPrice);
  const deviationPct = override.deviationPct;
  if (min === undefined && max === undefined && deviationPct === undefined) {
    return null;
  }
  return { min, max, deviationPct };
}

/**
 * Full sales pricing, unit-error, market-shift, stop-supply, VIP churn,
 * and accounting reconciliation scanner following the strict 5-stage pipeline.
 */
export function scanSalesPricingAndCreditAnomalies(
  salesReports: any[],
  cashflowData: any,
  pricingConfig: PriceRangeConfig = DEFAULT_PRICE_RANGE_CONFIG,
): AgentAnomaly[] {
  const cfg = { ...DEFAULT_PRICE_RANGE_CONFIG, ...(pricingConfig || {}) };
  const sorted = sortReportsDescending(salesReports);
  if (sorted.length === 0) return [];

  const todayReport = sorted[0];
  const yesterdayReport = sorted[1] ?? null;
  const latestDate = String(todayReport.report.report_date);
  const latestMs = parseIsoDateMs(latestDate);
  const anomalies: AgentAnomaly[] = [];

  // Steps (a)-(c): Unit error isolation + tier-split dual-window baselines
  const baselines = computeProductPriceBaselines(sorted, cfg);

  // Emit unit_error alerts for today's report lines first
  for (const errLine of baselines.unitErrors) {
    if (errLine.date !== latestDate) continue;
    const factor = errLine.unitErrorFactor || 10;
    const dirLabel =
      errLine.unitErrorDirection === "divided" ? `÷${factor}` : `×${factor}`;
    anomalies.push({
      id: `unit_error_${latestDate}_${slugKey(errLine.customerName)}_${slugKey(errLine.productKey)}`,
      section: "pricing",
      category: "unit_error",
      severity: "danger",
      title: `خطأ وحدة محتمل (${dirLabel}): ${errLine.displayProductName}`,
      message: `العميل ${errLine.customerName} مسجل بسعر ${errLine.effectivePrice} ج.م لكمية ${errLine.quantity} كجم (إجمالي ${errLine.totalAmount.toLocaleString("en-US")} ج.م)، بينما المتوسط التاريخي ${baselines.byProduct[errLine.productKey]?.rawMedian60d ?? 0} ج.م. السعر المصحح المقترح: ${errLine.suspectedUnitPrice} ج.م (كمية ~${errLine.suspectedQty} كجم).`,
      entityName: errLine.customerName,
      productName: errLine.displayProductName,
      customerName: errLine.customerName,
      date: latestDate,
      metricValue: errLine.effectivePrice,
      baselineValue: errLine.suspectedUnitPrice,
      deviationPct:
        baselines.byProduct[errLine.productKey]?.rawMedian60d > 0
          ? round2(
              ((errLine.effectivePrice -
                baselines.byProduct[errLine.productKey].rawMedian60d) /
                baselines.byProduct[errLine.productKey].rawMedian60d) *
                100,
            )
          : undefined,
      unit: "ج.م/كجم",
      route: "/dashboard",
      routeQuery: { reportId: String(todayReport.report.id || "") },
      meta: {
        scaleFactor: factor,
        scaleDirection: errLine.unitErrorDirection,
        suspectedCorrectedPrice: errLine.suspectedUnitPrice,
        suspectedCorrectedQty: errLine.suspectedQty,
        rawMedian60d: baselines.byProduct[errLine.productKey]?.rawMedian60d,
        quantity: errLine.quantity,
        totalAmount: errLine.totalAmount,
      },
    });
  }

  // Step (d): Dual Window (14d + 60d) & Market-Shift Rule for today's clean lines >= minLineAmount
  const minLineAmount = Math.max(0, Number(cfg.minLineAmount ?? 500));
  const defaultDeviationPct = Math.max(0.1, Number(cfg.deviationPct ?? 3));
  const marketShiftThresholdPct = Math.max(
    10,
    Math.min(100, Number(cfg.marketShiftThresholdPct ?? 65)),
  );

  const todayCleanByProduct = new Map<string, NormalizedPricingLine[]>();
  for (const line of baselines.cleanLines) {
    if (line.date !== latestDate) continue;
    if (line.totalAmount < minLineAmount) continue;
    const arr = todayCleanByProduct.get(line.productKey);
    if (arr) arr.push(line);
    else todayCleanByProduct.set(line.productKey, [line]);
  }

  interface EvaluatedLine {
    line: NormalizedPricingLine;
    baselinePrice: number;
    baselineSource: string;
    baseline14d: number | null;
    baseline60d: number | null;
    customerLastPrice?: { price: number; date: string; qty: number };
    deviationPct: number;
    isDeviating: boolean;
    overrideHit: boolean;
    direction: "up" | "down" | "flat";
    relRatio: number;
  }

  for (const [productKey, todayLines] of todayCleanByProduct.entries()) {
    const prodBaseline = baselines.byProduct[productKey];
    if (!prodBaseline) continue;

    const evaluated: EvaluatedLine[] = [];
    for (const line of todayLines) {
      const ref = chooseLineBaseline(prodBaseline, line.tier);
      const override = findProductOverride(
        cfg,
        productKey,
        line.displayProductName,
        line.rawProductName,
      );
      const bounds = resolveOverrideBounds(override, line.tier);

      let baselinePrice = ref.price;
      let isDeviating = false;
      let overrideHit = false;

      if (bounds && (bounds.min !== undefined || bounds.max !== undefined)) {
        const minP = bounds.min ?? 0;
        const maxP = bounds.max ?? Number.POSITIVE_INFINITY;
        if (bounds.min !== undefined && bounds.max !== undefined) {
          baselinePrice = round2((bounds.min + bounds.max) / 2);
        } else {
          baselinePrice = bounds.min ?? bounds.max ?? ref.price;
        }
        if (line.effectivePrice < minP || line.effectivePrice > maxP) {
          isDeviating = true;
          overrideHit = true;
        }
      } else {
        const tolPct = bounds?.deviationPct ?? defaultDeviationPct;
        const dev =
          baselinePrice > 0
            ? ((line.effectivePrice - baselinePrice) / baselinePrice) * 100
            : 0;
        if (Math.abs(dev) > tolPct) {
          isDeviating = true;
        }
      }

      const devPct =
        baselinePrice > 0
          ? round2(
              ((line.effectivePrice - baselinePrice) / baselinePrice) * 100,
            )
          : 0;
      const direction = devPct > 0 ? "up" : devPct < 0 ? "down" : "flat";

      evaluated.push({
        line,
        baselinePrice: round2(baselinePrice),
        baselineSource: ref.source,
        baseline14d: ref.baseline14d,
        baseline60d: ref.baseline60d,
        customerLastPrice: prodBaseline.customerLastPrice[line.customerNorm],
        deviationPct: devPct,
        isDeviating,
        overrideHit,
        direction,
        relRatio: baselinePrice > 0 ? line.effectivePrice / baselinePrice : 1,
      });
    }

    // Check Market-Shift Rule: > marketShiftThresholdPct of today's lines move together in tight band (CV/spread <= 4%)
    const upMoving = evaluated.filter(
      (e) => e.isDeviating && e.direction === "up",
    );
    const downMoving = evaluated.filter(
      (e) => e.isDeviating && e.direction === "down",
    );
    const dominantGroup =
      upMoving.length >= downMoving.length ? upMoving : downMoving;
    const dominantPct =
      evaluated.length > 0
        ? (dominantGroup.length / evaluated.length) * 100
        : 0;

    let emittedMarketShift = false;
    if (evaluated.length >= 3 && dominantPct > marketShiftThresholdPct) {
      const relRatios = dominantGroup
        .map((d) => d.relRatio)
        .sort((a, b) => a - b);
      const rawPrices = dominantGroup
        .map((d) => d.line.effectivePrice)
        .sort((a, b) => a - b);
      const ratioCv = calcCv(relRatios);
      const ratioSpread =
        relRatios.length > 0 && calcMedian(relRatios) > 0
          ? (relRatios[relRatios.length - 1] - relRatios[0]) /
            calcMedian(relRatios)
          : 0;
      const priceCv = calcCv(rawPrices);

      if (ratioCv <= 0.04 || ratioSpread <= 0.04 || priceCv <= 0.04) {
        const avgDev = round2(
          dominantGroup.reduce((s, d) => s + d.deviationPct, 0) /
            dominantGroup.length,
        );
        const avgPrice = round2(
          dominantGroup.reduce((s, d) => s + d.line.effectivePrice, 0) /
            dominantGroup.length,
        );
        const avgBase = round2(
          dominantGroup.reduce((s, d) => s + d.baselinePrice, 0) /
            dominantGroup.length,
        );
        const dirWord = avgDev >= 0 ? "ارتفاع" : "انخفاض";

        anomalies.push({
          id: `market_shift_${latestDate}_${slugKey(productKey)}_${avgDev >= 0 ? "up" : "down"}`,
          section: "pricing",
          category: "market_shift",
          severity: "info",
          title: `تحرك سعري جماعي (${dirWord}): ${prodBaseline.displayName}`,
          message: `${dominantGroup.length} من أصل ${evaluated.length} فواتير اليوم (${Math.round(dominantPct)}%) تحركت معاً في نطاق ضيق بمتوسط ${avgDev > 0 ? "+" : ""}${avgDev}% (متوسط ${avgPrice} ج.م مقابل الأساس ${avgBase} ج.م).`,
          entityName: prodBaseline.displayName,
          productName: prodBaseline.displayName,
          date: latestDate,
          metricValue: avgPrice,
          baselineValue: avgBase,
          deviationPct: avgDev,
          unit: "ج.م/كجم",
          route: "/dashboard",
          routeQuery: { reportId: String(todayReport.report.id || "") },
          meta: {
            affectedLines: dominantGroup.length,
            totalTodayLines: evaluated.length,
            affectedPct: round2(dominantPct),
            ratioCv: round2(ratioCv * 100),
            priceCv: round2(priceCv * 100),
          },
        });
        emittedMarketShift = true;
      }
    }

    if (emittedMarketShift) {
      // Only emit per-line alerts for any outliers moving OPPOSITE to the market shift
      const dominantDir = upMoving.length >= downMoving.length ? "up" : "down";
      for (const item of evaluated) {
        if (!item.isDeviating || item.direction === dominantDir) continue;
        anomalies.push(
          buildPriceDeviationAnomaly(item, latestDate, todayReport.report.id),
        );
      }
    } else {
      for (const item of evaluated) {
        if (!item.isDeviating) continue;
        anomalies.push(
          buildPriceDeviationAnomaly(item, latestDate, todayReport.report.id),
        );
      }
    }
  }

  function buildPriceDeviationAnomaly(
    item: EvaluatedLine,
    date: string,
    reportId: unknown,
  ): AgentAnomaly {
    const {
      line,
      baselinePrice,
      deviationPct,
      overrideHit,
      customerLastPrice,
    } = item;
    const absDev = Math.abs(deviationPct);
    const severity: AlertSeverity =
      overrideHit || absDev >= Math.max(10, defaultDeviationPct * 3)
        ? "danger"
        : "warning";
    const tierLabel = line.tier === "wholesale" ? "جملة" : "قطاعي";
    const lastCustHint = customerLastPrice
      ? ` آخر سعر للعميل: ${customerLastPrice.price} ج.م (${customerLastPrice.date}).`
      : "";

    return {
      id: `price_dev_${date}_${slugKey(line.customerName)}_${slugKey(line.productKey)}`,
      section: "pricing",
      category: "price_deviation",
      severity,
      title: `انحراف سعر (${tierLabel} ${deviationPct > 0 ? "+" : ""}${deviationPct}%): ${line.displayProductName}`,
      message: `العميل ${line.customerName} اشترى ${line.quantity.toLocaleString("en-US")} كجم بسعر ${line.effectivePrice} ج.م مقابل الأساس ${baselinePrice} ج.م (${item.baselineSource}).${lastCustHint}`,
      entityName: line.customerName,
      productName: line.displayProductName,
      customerName: line.customerName,
      date,
      metricValue: line.effectivePrice,
      baselineValue: baselinePrice,
      deviationPct,
      unit: "ج.م/كجم",
      route: "/dashboard",
      routeQuery: { reportId: String(reportId || "") },
      meta: {
        tier: line.tier,
        quantity: line.quantity,
        totalAmount: line.totalAmount,
        baselineSource: item.baselineSource,
        baseline14d: item.baseline14d,
        baseline60d: item.baseline60d,
        customerLastPrice: customerLastPrice ?? null,
        overrideHit,
      },
    };
  }

  // Step (e1): Stop Supply (`danger`)
  // Customer has sales_amount > 0 today AND (risk_score >= 70 with collected < 0.5*sales OR overdue in cashflowData.customers)
  const cfOverdueMap = new Map<string, any>();
  const cfCustomers = Array.isArray(cashflowData?.customers)
    ? cashflowData.customers
    : [];
  for (const c of cfCustomers) {
    const dueDate = String(c?.dueDate || "");
    const remaining = Number(c?.remaining) || 0;
    const custName = String(c?.customerName || "");
    if (dueDate && dueDate < latestDate && remaining > 0 && custName) {
      for (const k of getCustomerLookupKeys(custName)) {
        if (!cfOverdueMap.has(k)) cfOverdueMap.set(k, c);
      }
    }
  }

  for (const c of todayReport.customers || []) {
    const custName = String(c?.customer_name || "").trim();
    if (!custName || isExcludedCustomer(custName)) continue;
    const salesAmount = Number(c?.sales_amount) || 0;
    if (salesAmount <= 0) continue;

    const collected = Number(c?.collected_amount) || 0;
    const riskScore = Number(c?.risk_score) || 0;
    const highRiskLowColl = riskScore >= 70 && collected < 0.5 * salesAmount;

    let overdueMatch: any = null;
    for (const k of getCustomerLookupKeys(custName)) {
      const m = cfOverdueMap.get(k);
      if (m) {
        overdueMatch = m;
        break;
      }
    }

    if (highRiskLowColl || overdueMatch) {
      const reasons: string[] = [];
      if (highRiskLowColl) {
        reasons.push(
          `درجة مخاطرة ${riskScore} مع تحصيل ${collected.toLocaleString("en-US")} ج.م فقط من مبيعات ${salesAmount.toLocaleString("en-US")} ج.م`,
        );
      }
      if (overdueMatch) {
        reasons.push(
          `متأخر في الكاش فلو منذ ${overdueMatch.dueDate} بمبلغ متبقٍ ${(Number(overdueMatch.remaining) || 0).toLocaleString("en-US")} ج.م`,
        );
      }
      anomalies.push({
        id: `stop_supply_${latestDate}_${slugKey(custName)}`,
        section: "sales",
        category: "stop_supply",
        severity: "danger",
        title: `تنبيه إيقاف/مراجعة توريد: ${custName}`,
        message: `${reasons.join(" + ")}. الرصيد القائم ${(Number(c?.outstanding_amount) || 0).toLocaleString("en-US")} ج.م.`,
        entityName: custName,
        customerName: custName,
        date: latestDate,
        metricValue: Number(c?.outstanding_amount) || salesAmount,
        baselineValue: collected,
        unit: "ج.م",
        route: overdueMatch ? "/cashflow" : "/dashboard",
        meta: {
          salesAmount,
          collectedAmount: collected,
          outstandingAmount: Number(c?.outstanding_amount) || 0,
          riskScore,
          overdueCashflow: overdueMatch
            ? {
                dueDate: overdueMatch.dueDate,
                remaining: overdueMatch.remaining,
                expectedAmount: overdueMatch.expectedAmount,
              }
            : null,
        },
      });
    }
  }

  // Step (e2): VIP Churn (`warning`)
  // Top-20% 60d revenue OR >= 5 orders in 112d history where daysSinceLastPurchase > Math.max(7, 2 * medianOrderGapDays)
  const customerHistory = new Map<
    string,
    {
      displayName: string;
      dates: Set<string>;
      revenue60d: number;
      totalRevenue112d: number;
    }
  >();

  for (const rep of sorted) {
    const repDate = String(rep?.report?.report_date || "");
    const repMs = parseIsoDateMs(repDate);
    if (!Number.isFinite(repMs) || !Number.isFinite(latestMs)) continue;
    const ageDays = Math.round((latestMs - repMs) / MS_PER_DAY);
    if (ageDays < 0 || ageDays > 112) continue;

    for (const c of rep.customers || []) {
      const custName = String(c?.customer_name || "").trim();
      if (
        !custName ||
        isExcludedCustomer(custName) ||
        isCashCustomerName(custName)
      ) {
        continue;
      }
      const salesAmount = Number(c?.sales_amount) || 0;
      if (salesAmount <= 0) continue;

      const norm = normalizeArabicName(custName);
      if (!norm) continue;
      let entry = customerHistory.get(norm);
      if (!entry) {
        entry = {
          displayName: custName,
          dates: new Set<string>(),
          revenue60d: 0,
          totalRevenue112d: 0,
        };
        customerHistory.set(norm, entry);
      }
      entry.dates.add(repDate);
      entry.totalRevenue112d += salesAmount;
      if (ageDays <= 60) {
        entry.revenue60d += salesAmount;
      }
    }
  }

  const rev60Values = Array.from(customerHistory.values())
    .map((h) => h.revenue60d)
    .filter((v) => v > 0)
    .sort((a, b) => b - a);
  const top20Cutoff =
    rev60Values.length > 0
      ? rev60Values[Math.max(0, Math.floor(rev60Values.length * 0.2) - 1)]
      : Infinity;

  for (const [, hist] of customerHistory.entries()) {
    const isTop20 = hist.revenue60d > 0 && hist.revenue60d >= top20Cutoff;
    const orderCount = hist.dates.size;
    if (!isTop20 && orderCount < 5) continue;

    const sortedDatesAsc = Array.from(hist.dates).sort();
    const lastDate = sortedDatesAsc[sortedDatesAsc.length - 1];
    const lastMs = parseIsoDateMs(lastDate);
    if (!Number.isFinite(lastMs) || !Number.isFinite(latestMs)) continue;
    const daysSinceLastPurchase = Math.round((latestMs - lastMs) / MS_PER_DAY);

    let medianOrderGapDays = 7;
    if (sortedDatesAsc.length >= 2) {
      const gaps: number[] = [];
      for (let i = 1; i < sortedDatesAsc.length; i++) {
        const d1 = parseIsoDateMs(sortedDatesAsc[i - 1]);
        const d2 = parseIsoDateMs(sortedDatesAsc[i]);
        if (Number.isFinite(d1) && Number.isFinite(d2)) {
          gaps.push(Math.max(1, Math.round((d2 - d1) / MS_PER_DAY)));
        }
      }
      if (gaps.length > 0) {
        medianOrderGapDays = calcMedian(gaps);
      }
    }

    const churnThreshold = Math.max(7, 2 * medianOrderGapDays);
    if (daysSinceLastPurchase > churnThreshold) {
      anomalies.push({
        id: `vip_churn_${latestDate}_${slugKey(hist.displayName)}`,
        section: "sales",
        category: "vip_churn",
        severity: "warning",
        title: `توقف شراء عميل مهم: ${hist.displayName}`,
        message: `لم يطلب منذ ${daysSinceLastPurchase} يوم (آخر طلب ${lastDate})، بينما متوسط تكرار طلبه كل ${round2(medianOrderGapDays)} يوم (${orderCount} طلبات ومبيعات 60 يوم ${Math.round(hist.revenue60d).toLocaleString("en-US")} ج.م).`,
        entityName: hist.displayName,
        customerName: hist.displayName,
        date: latestDate,
        metricValue: daysSinceLastPurchase,
        baselineValue: round2(medianOrderGapDays),
        unit: "يوم",
        route: "/dashboard",
        meta: {
          daysSinceLastPurchase,
          medianOrderGapDays: round2(medianOrderGapDays),
          churnThresholdDays: round2(churnThreshold),
          orderCount112d: orderCount,
          revenue60d: round2(hist.revenue60d),
          isTop20Pct: isTop20,
          lastPurchaseDate: lastDate,
        },
      });
    }
  }

  // Step (e3): Accounting Reconciliation (`danger`)
  // 1) Report equation: opening_balance + total_sales - (total_receipts_qabd ?? total_collected) != total_receivables (±1)
  const rpt = todayReport.report || {};
  const openingBal = Number(rpt.opening_balance) || 0;
  const totalSales = Number(rpt.total_sales) || 0;
  const receipts =
    rpt.total_receipts_qabd !== null && rpt.total_receipts_qabd !== undefined
      ? Number(rpt.total_receipts_qabd) || 0
      : Number(rpt.total_collected) || 0;
  const reportedReceivables = Number(rpt.total_receivables) || 0;
  const expectedReceivables = openingBal + totalSales - receipts;
  const reportDiff = round2(expectedReceivables - reportedReceivables);

  if (Math.abs(reportDiff) > 1) {
    anomalies.push({
      id: `recon_report_${latestDate}`,
      section: "sales",
      category: "reconciliation",
      severity: "danger",
      title: `عدم اتزان معادلة التقرير (${latestDate})`,
      message: `الرصيد المحسوب (${Math.round(expectedReceivables).toLocaleString("en-US")} ج.م) يختلف عن ذمم التقرير (${Math.round(reportedReceivables).toLocaleString("en-US")} ج.م) بفارق ${reportDiff.toLocaleString("en-US")} ج.م.`,
      date: latestDate,
      metricValue: reportedReceivables,
      baselineValue: round2(expectedReceivables),
      unit: "ج.م",
      route: "/dashboard",
      meta: {
        openingBalance: openingBal,
        totalSales,
        receipts,
        reportedReceivables,
        expectedReceivables: round2(expectedReceivables),
        diff: reportDiff,
      },
    });
  }

  // 2) Per-customer equation & 3) Day-over-day continuity
  const yesterdayByNorm = new Map<string, any>();
  if (yesterdayReport?.customers) {
    for (const yc of yesterdayReport.customers) {
      if (!yc?.customer_name) continue;
      const norm = normalizeArabicName(yc.customer_name);
      if (norm && !yesterdayByNorm.has(norm)) {
        yesterdayByNorm.set(norm, yc);
      }
    }
  }

  for (const c of todayReport.customers || []) {
    const custName = String(c?.customer_name || "").trim();
    if (!custName || isExcludedCustomer(custName)) continue;

    const prevBal = Number(c?.prev_balance) || 0;
    const salesAmt = Number(c?.sales_amount) || 0;
    const collAmt = Number(c?.collected_amount) || 0;
    const outAmt = Number(c?.outstanding_amount) || 0;
    const calcOut = prevBal + salesAmt - collAmt;
    const eqDiff = round2(calcOut - outAmt);

    if (Math.abs(eqDiff) > 1) {
      anomalies.push({
        id: `recon_cust_eq_${latestDate}_${slugKey(custName)}`,
        section: "sales",
        category: "reconciliation",
        severity: "danger",
        title: `اختلال رصيد عميل: ${custName}`,
        message: `السابق (${prevBal.toLocaleString("en-US")}) + المبيعات (${salesAmt.toLocaleString("en-US")}) - التحصيل (${collAmt.toLocaleString("en-US")}) = ${round2(calcOut).toLocaleString("en-US")} ≠ المتبقي (${outAmt.toLocaleString("en-US")}) بفارق ${eqDiff} ج.م.`,
        entityName: custName,
        customerName: custName,
        date: latestDate,
        metricValue: outAmt,
        baselineValue: round2(calcOut),
        unit: "ج.م",
        route: "/dashboard",
        meta: {
          prevBal,
          salesAmt,
          collAmt,
          outAmt,
          expectedOut: round2(calcOut),
          diff: eqDiff,
        },
      });
    }

    const norm = normalizeArabicName(custName);
    const yestCust = yesterdayByNorm.get(norm);
    if (yestCust) {
      const yestOut = Number(yestCust.outstanding_amount) || 0;
      const dodDiff = round2(prevBal - yestOut);
      if (Math.abs(dodDiff) > 1) {
        anomalies.push({
          id: `recon_dod_${latestDate}_${slugKey(custName)}`,
          section: "sales",
          category: "reconciliation",
          severity: "danger",
          title: `انقطاع ترحيل الرصيد من الأمس: ${custName}`,
          message: `رصيد الأمس (${String(yesterdayReport?.report?.report_date || "")}) الختامي ${yestOut.toLocaleString("en-US")} ج.م لا يطابق رصيد أول المدة اليوم ${prevBal.toLocaleString("en-US")} ج.م (فارق ${dodDiff} ج.م).`,
          entityName: custName,
          customerName: custName,
          date: latestDate,
          metricValue: prevBal,
          baselineValue: yestOut,
          unit: "ج.م",
          route: "/dashboard",
          meta: {
            yesterdayDate: yesterdayReport?.report?.report_date,
            yesterdayOutstanding: yestOut,
            todayPrevBalance: prevBal,
            diff: dodDiff,
          },
        });
      }
    }
  }

  // Sort by severity (danger > warning > info), then absolute deviation/metric magnitude
  const severityRank: Record<AlertSeverity, number> = {
    danger: 0,
    warning: 1,
    info: 2,
  };
  anomalies.sort((a, b) => {
    const sDiff = severityRank[a.severity] - severityRank[b.severity];
    if (sDiff !== 0) return sDiff;
    return Math.abs(b.deviationPct ?? 0) - Math.abs(a.deviationPct ?? 0);
  });

  return anomalies;
}
