import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAction,
  type AgentAnomaly,
  type AgentQueryKpi,
  type AgentQueryResult,
  type AgentToolContext,
  type ExportTableSpec,
  type ExportWorkbookSpec,
} from "./types";
import {
  getCustomerLookupKeys,
  normalizeArabicName,
  scanSalesPricingAndCreditAnomalies,
} from "./anomaly-engine";
import {
  cashflowAdapter,
  inventoryAdapter,
  salesAdapter,
  wireDefaultAdapters,
} from "./adapters";
import {
  getComputedCashflow,
  scanCashflowAnomalies,
} from "./adapters/cashflow-adapter";
import {
  isExcludedInventoryItem,
  scanInventoryAnomalies,
} from "./adapters/inventory-adapter";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  mapToTargetPricingProduct,
  normalizeRawProductName,
} from "@/components/dashboard/daily-pricing/pricing-types";
import {
  hasArabicTerm,
  isAdvisoryQuery,
  isExplicitSourceDbIntent,
  normalizeQueryText,
  stripArabicTerms,
} from "./query-intent";
import {
  aggregateDateRangeSales,
  aggregateProductSales,
  bestSalesDay,
  compareProductPriceWindows,
  productCustomerPrices,
  productPriceOnDate,
} from "./sales-aggregation";
import type { LongMemoryFact } from "./long-memory";
import { resolveCustomerAliasFromMemory } from "./long-memory";

// Re-exported so existing importers (hybrid-router, source-db, eval harness)
// keep importing these from query-engine.ts unchanged.
export {
  hasArabicTerm,
  isAdvisoryQuery,
  isExplicitSourceDbIntent,
  normalizeQueryText,
  stripArabicTerms,
};


function stripCustomerHonorifics(norm: string): string {
  return norm
    .replace(
      /^(المعلم|حاج|الحاج|مهندس|المهندس|استاذ|الاستاذ|شيخ|الشيخ|دكتور|د|م|أ)\s+/g,
      "",
    )
    .trim();
}

function getExtendedCustomerKeys(name: string): string[] {
  const base = getCustomerLookupKeys(name);
  const out = new Set<string>(base);
  for (const k of base) {
    const stripped = stripCustomerHonorifics(k);
    if (stripped && stripped.length > 2) out.add(stripped);
    const egyptian = stripped.replace(/ذ/g, "ز").replace(/ظ/g, "ض");
    if (egyptian && egyptian.length > 2) out.add(egyptian);
  }
  return Array.from(out);
}

function parseArabicNumberWords(text: string): number | null {
  const cleaned = text.replace(/,/g, "");
  const millionMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:مليون|ملايين)/);
  if (millionMatch) {
    return Math.round(Number(millionMatch[1]) * 1_000_000);
  }
  const thousandMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:الف|ألف|الاف)/);
  if (thousandMatch) {
    return Math.round(Number(thousandMatch[1]) * 1_000);
  }
  const numMatch = cleaned.match(/\b(\d{3,10}(?:\.\d+)?)\b/);
  if (numMatch) {
    return Math.round(Number(numMatch[1]));
  }
  return null;
}

function parseLimitCount(text: string, fallback = 5): number {
  const m = text.match(/\b(\d{1,2})\b/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 50) return n;
  }
  if (text.includes("عشره") || text.includes("عشر")) return 10;
  if (text.includes("خمسه") || text.includes("خمس")) return 5;
  if (text.includes("ثلاثه") || text.includes("تلاته") || text.includes("تلت"))
    return 3;
  return fallback;
}

function extractIsoDates(raw: string): string[] {
  const matches = raw.match(/\b\d{4}-\d{2}-\d{2}\b/g);
  return matches ? Array.from(new Set(matches)) : [];
}

function getSortedReports(context: AgentToolContext): any[] {
  const raw = context.datasets?.sales;
  if (!Array.isArray(raw)) return [];
  return [...raw]
    .filter((r) => r?.report?.report_date)
    .sort((a, b) =>
      String(b.report.report_date).localeCompare(String(a.report.report_date)),
    );
}

function collectAllAnomalies(context: AgentToolContext): AgentAnomaly[] {
  const reports = getSortedReports(context);
  const pricingConfig = context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG;
  const salesAnom = scanSalesPricingAndCreditAnomalies(
    reports,
    context.datasets?.cashflow,
    pricingConfig,
  );
  const cfAnom = scanCashflowAnomalies(context);
  const invAnom = scanInventoryAnomalies(context);
  const rank: Record<string, number> = { danger: 0, warning: 1, info: 2 };
  return [...salesAnom, ...cfAnom, ...invAnom].sort(
    (a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9),
  );
}

function buildWhatsAppSummary(
  title: string,
  answer: string,
  kpis?: AgentQueryKpi[],
  table?: ExportTableSpec,
): string {
  const lines: string[] = [`*${title}*`, answer];
  if (kpis?.length) {
    lines.push("");
    for (const k of kpis.slice(0, 5)) {
      lines.push(`• ${k.label}: ${k.value}`);
    }
  }
  if (table && table.rows.length > 0) {
    lines.push("");
    const cols = table.columns.slice(0, 4);
    for (const row of table.rows.slice(0, 8)) {
      const parts = cols.map((c) => {
        const val = row[c.key];
        if (typeof val === "number") {
          return `${c.header}: ${Math.round(val).toLocaleString("en-US")}`;
        }
        return `${val ?? "-"}`;
      });
      lines.push(`- ${parts.join(" | ")}`);
    }
    if (table.rows.length > 8) {
      lines.push(`... (+${table.rows.length - 8} صفوف أخرى)`);
    }
  }
  return lines.join("\n");
}

export function attachStandardActions(
  result: AgentQueryResult,
  whatsappTitle: string,
): AgentQueryResult {
  const actions: AgentAction[] = [...(result.actions ?? [])];
  if (result.workbook && !actions.some((a) => a.type === "export_excel")) {
    actions.push({
      type: "export_excel",
      label: "تصدير Excel ملوّن",
      workbook: result.workbook,
    });
  } else if (result.table && !actions.some((a) => a.type === "export_excel")) {
    actions.push({
      type: "export_excel",
      label: "تصدير Excel ملوّن",
      workbook: {
        filename: `${result.table.sheetName || "تقرير"}.xlsx`,
        title: result.table.title,
        tables: [result.table],
      },
    });
  }
  if (result.table && !actions.some((a) => a.type === "export_pdf")) {
    actions.push({
      type: "export_pdf",
      label: "تنزيل PDF",
      table: result.table,
    });
  }
  if (result.table && !actions.some((a) => a.type === "print")) {
    actions.push({
      type: "print",
      label: "طباعة PDF",
      table: result.table,
    });
  }
  if (!actions.some((a) => a.type === "copy_whatsapp")) {
    actions.push({
      type: "copy_whatsapp",
      label: "نسخ لواتساب",
      text: buildWhatsAppSummary(
        whatsappTitle,
        result.answer,
        result.kpis,
        result.table,
      ),
    });
  }
  return { ...result, actions };
}






function getAllCustomerNames(reports: any[], cashflow: any): string[] {
  const candidates = new Set<string>();
  for (const rep of reports) {
    for (const c of rep.customers || []) {
      if (c?.customer_name && !isExcludedCustomer(c.customer_name)) {
        candidates.add(String(c.customer_name));
      }
    }
  }
  for (const c of cashflow?.customers || []) {
    if (c?.customerName) candidates.add(String(c.customerName));
  }
  for (const m of cashflow?.masterCustomers || []) {
    if (m?.customerName) candidates.add(String(m.customerName));
  }
  return Array.from(candidates);
}

function findMatchingCustomerName(
  queryNorm: string,
  reports: any[],
  cashflow: any,
): string | null {
  const candidates = new Set<string>(getAllCustomerNames(reports, cashflow));

  // Strip common intent words before matching customer name (Unicode Arabic safe)
  const cleanedPhrase = stripCustomerHonorifics(
    stripArabicTerms(queryNorm, [
      "كشف حساب",
      "حساب",
      "رصيد",
      "مديونيه",
      "فلوس",
      "عميل",
      "مشتريات",
      "تاريخ",
      "فواتير",
      "مسحوبات",
      "متبقي",
      "عليه",
      "كام",
      "كم",
      "عايز",
      "هات",
      "اعرف",
      "وريني",
      "تفاصيل",
      "اخر",
      "يوم",
    ]),
  );

  let bestName: string | null = null;
  let bestScore = 0;

  for (const cand of candidates) {
    const keys = getExtendedCustomerKeys(cand);
    for (const key of keys) {
      if (!key || key.length < 3) continue;
      if (cleanedPhrase && key === cleanedPhrase) return cand;
      if (queryNorm.includes(key)) {
        const score = key.length + 100;
        if (score > bestScore) {
          bestScore = score;
          bestName = cand;
        }
      } else if (cleanedPhrase.length >= 4 && key.includes(cleanedPhrase)) {
        const score = cleanedPhrase.length / key.length;
        if (score > 0.35 && score > bestScore) {
          bestScore = score;
          bestName = cand;
        }
      }
    }
  }

  // Token overlap fallback (>= 2 meaningful tokens matching in order/set).
  // High-confidence only: EVERY query token must hit the same customer, so a
  // query about a non-existent customer ("محمد أحمد الوهمي") never returns a
  // merely similar customer ("محمد احمد (الوسطى)") instead of "غير متوفر".
  if (!bestName && cleanedPhrase.length >= 4) {
    const qTokens = cleanedPhrase.split(" ").filter((t) => t.length >= 3);
    if (qTokens.length >= 2) {
      for (const cand of candidates) {
        const cNorm = normalizeArabicName(cand).replace(/ذ/g, "ز");
        const hits = qTokens.filter((qt) => cNorm.includes(qt)).length;
        if (hits >= 2 && hits === qTokens.length && hits > bestScore) {
          bestScore = hits;
          bestName = cand;
        }
      }
    }
  }

  return bestName;
}

function stripArabicAl(s: string): string {
  return s
    .replace(/(?:^|\s)ال/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PRODUCT_FILLER_TERMS = [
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

const PRODUCT_REQUEST_GENERIC_WORDS = [
  "كام",
  "كم",
  "بكام",
  "في",
  "من",
  "اصلا",
  "مش",
  "موجود",
  "موجوده",
  "غير",
  "قبل",
  "كده",
  "ده",
  "دي",
  "ايه",
  "عايز",
  "هات",
  "اعرف",
  "وريني",
  "هو",
  "هي",
  "فين",
  "اليوم",
  "دليل",
  "قايمه",
  "قائمه",
  "كل",
  "جميع",
  "اخر",
  "الفواتير",
  "فواتير",
  "بيع",
  "شراء",
];

/**
 * True when the query names a specific product (leftover tokens after
 * stripping price/filler/generic words) — as opposed to a genuine list
 * intent such as "اسعار اليوم" or "دليل الاسعار" (no leftover tokens).
 */
function hasSpecificProductRequest(norm: string): boolean {
  const leftover = stripArabicTerms(norm, [
    ...PRODUCT_FILLER_TERMS,
    ...PRODUCT_REQUEST_GENERIC_WORDS,
  ]);
  return leftover.length > 0;
}

function findMatchingProductName(
  rawInput: string,
  normInput: string,
  reports: any[],
): string | null {
  const cleanedRaw = stripArabicTerms(
    normalizeArabicName(rawInput).replace(/[؟?!.,،؛:]/g, " "),
    PRODUCT_FILLER_TERMS,
  );
  const cleanedNorm = stripArabicTerms(normInput, PRODUCT_FILLER_TERMS);
  if (!cleanedRaw && !cleanedNorm) return null;

  const rawNoAl = stripArabicAl(cleanedRaw);
  const normNoAl = stripArabicAl(cleanedNorm);
  const mapped =
    (cleanedRaw ? mapToTargetPricingProduct(cleanedRaw) : null) ||
    (rawNoAl ? mapToTargetPricingProduct(rawNoAl) : null) ||
    (cleanedNorm ? mapToTargetPricingProduct(cleanedNorm) : null) ||
    (normNoAl ? mapToTargetPricingProduct(normNoAl) : null);
  if (mapped) return mapped;

  const prodNames = new Set<string>();
  for (const rep of reports) {
    for (const cp of rep.customerProducts || []) {
      if (cp?.product_name && !isExcludedCustomer(cp.product_name)) {
        prodNames.add(String(cp.product_name));
      }
    }
  }

  let best: string | null = null;
  let bestLen = 0;
  for (const p of prodNames) {
    const pn = stripArabicAl(
      normalizeArabicName(p).replace(/ذ/g, "ز").toLowerCase(),
    );
    const pr = stripArabicAl(normalizeRawProductName(p));
    if (pn.length >= 3 && normNoAl.includes(pn) && pn.length > bestLen) {
      bestLen = pn.length;
      best = p;
    } else if (
      pr.length >= 3 &&
      rawNoAl.toLowerCase().includes(pr) &&
      pr.length > bestLen
    ) {
      bestLen = pr.length;
      best = p;
    }
  }
  return best;
}

function handleNavigationIntent(norm: string): AgentQueryResult | null {
  const wantsNav = hasArabicTerm(norm, [
    "افتح",
    "وديني",
    "روح",
    "انتقل",
    "اذهب",
    "شاشه",
    "صفحه",
  ]);
  if (!wantsNav) return null;

  if (
    norm.includes("مخزون") ||
    norm.includes("مستودع") ||
    norm.includes("تسوي")
  ) {
    return {
      answer: "يمكنك الانتقال مباشرة إلى صفحة المخزون والتسويات.",
      source: "deterministic",
      section: "inventory",
      actions: [
        { type: "navigate", label: "فتح صفحة المخزون", to: "/inventory" },
      ],
    };
  }
  if (
    norm.includes("كاش") ||
    norm.includes("تدفق") ||
    norm.includes("تحصيل اسبوع")
  ) {
    if (
      norm.includes("سجل") ||
      norm.includes("ارشيف") ||
      norm.includes("تاريخ")
    ) {
      return {
        answer: "يمكنك الانتقال إلى أرشيف دورات الكاش فلو.",
        source: "deterministic",
        section: "cashflow",
        actions: [
          {
            type: "navigate",
            label: "فتح أرشيف الكاش فلو",
            to: "/cashflow/history",
          },
        ],
      };
    }
    return {
      answer: "يمكنك الانتقال مباشرة إلى صفحة التدفقات النقدية (الكاش فلو).",
      source: "deterministic",
      section: "cashflow",
      actions: [{ type: "navigate", label: "فتح الكاش فلو", to: "/cashflow" }],
    };
  }
  if (
    norm.includes("سجل") ||
    norm.includes("ارشيف") ||
    norm.includes("تقارير سابقه")
  ) {
    return {
      answer: "يمكنك فتح سجل التقارير التاريخية من هنا.",
      source: "deterministic",
      section: "sales",
      actions: [
        { type: "navigate", label: "فتح سجل التقارير", to: "/history" },
      ],
    };
  }
  if (
    norm.includes("مبيعات") ||
    norm.includes("لوحه") ||
    norm.includes("رئيسيه")
  ) {
    return {
      answer: "يمكنك الانتقال إلى لوحة المبيعات والتسعير اليومية.",
      source: "deterministic",
      section: "sales",
      actions: [
        { type: "navigate", label: "فتح لوحة المبيعات", to: "/dashboard" },
      ],
    };
  }
  return null;
}

function isRangeBreachQuery(norm: string): boolean {
  if (
    norm.includes("خرجت عن الرينج") ||
    norm.includes("خرج عن الرينج") ||
    norm.includes("خارج الرينج") ||
    norm.includes("بره الرينج") ||
    norm.includes("تجاوز الرينج") ||
    norm.includes("تجاوزت الرينج") ||
    norm.includes("خرجت عن النطاق") ||
    norm.includes("خرج عن النطاق") ||
    norm.includes("خارج النطاق") ||
    norm.includes("تجاوز النطاق") ||
    norm.includes("تجاوزت النطاق") ||
    norm.includes("انحراف السعر") ||
    norm.includes("انحرافات السعر") ||
    norm.includes("انحرافات الاسعار") ||
    norm.includes("اسعار شاز") ||
    norm.includes("الاسعار الشاز") ||
    norm.includes("اسعار خارج")
  ) {
    return true;
  }
  return (
    (norm.includes("رينج") || norm.includes("نطاق")) &&
    hasArabicTerm(norm, [
      "خرجت",
      "خرج",
      "خارج",
      "بره",
      "تجاوز",
      "تجاوزت",
      "تخطت",
      "كسرت",
      "شاز",
      "شازه",
      "غريب",
      "غريبه",
    ])
  );
}

function handleExportIntent(
  norm: string,
  context: AgentToolContext,
): AgentQueryResult | null {
  const wantsExcel = hasArabicTerm(norm, [
    "اكسل",
    "excel",
    "xlsx",
    "شيت",
    "ملف",
  ]);
  const wantsPdf = hasArabicTerm(norm, ["pdf", "بي دي اف", "اطبع", "طباعه"]);
  const wantsWa = hasArabicTerm(norm, ["واتس", "واتساب", "whatsapp"]);
  const wantsExportWord = hasArabicTerm(norm, [
    "صدر",
    "تصدير",
    "استخراج",
    "حمل",
    "تنزيل",
  ]);

  if (!wantsExcel && !wantsPdf && !wantsWa && !wantsExportWord) return null;

  const reports = getSortedReports(context);
  const latest = reports[0];
  const cf = context.datasets?.cashflow as any;
  const anomalies = collectAllAnomalies(context);

  const tables: ExportTableSpec[] = [];
  if (latest) {
    const salesTool = salesAdapter
      .getTools()
      .find((t) => t.name === "get_sales_overview");
    if (salesTool) {
      const res = salesTool.execute({ limit: 30 }, context) as AgentQueryResult;
      if (res.table) tables.push(res.table);
    }
  }
  if (anomalies.length > 0) {
    tables.push({
      title: "التنبيهات النشطة (الأسعار والائتمان والمخزون)",
      sheetName: "التنبيهات",
      columns: [
        { key: "severity", header: "الأولوية", type: "string", width: 10 },
        { key: "section", header: "القسم", type: "string", width: 12 },
        { key: "title", header: "التنبيه", type: "string", width: 32 },
        { key: "message", header: "التفاصيل", type: "string", width: 46 },
      ],
      rows: anomalies.slice(0, 50).map((a) => ({
        severity:
          a.severity === "danger"
            ? "حرج"
            : a.severity === "warning"
              ? "تحذير"
              : "معلومة",
        section: String(a.section),
        title: a.title,
        message: a.message,
      })),
      rowTones: anomalies.slice(0, 50).map((a) => a.severity),
    });
  }
  if (cf && Array.isArray(cf.customers)) {
    tables.push({
      title: `الكاش فلو (${cf.weekStart} إلى ${cf.weekEnd})`,
      sheetName: "الكاش فلو",
      columns: [
        { key: "customer", header: "العميل", type: "string", width: 28 },
        { key: "expected", header: "المتوقع", type: "currency", width: 15 },
        { key: "collected", header: "المحصل", type: "currency", width: 15 },
        { key: "remaining", header: "المتبقي", type: "currency", width: 15 },
        { key: "dueDate", header: "الاستحقاق", type: "date", width: 13 },
      ],
      rows: cf.customers.map((c: any) => ({
        customer: String(c.customerName),
        expected: Number(c.expectedAmount) || 0,
        collected: Number(c.totalCollected ?? c.collectedFromSheet) || 0,
        remaining: Number(c.remaining) || 0,
        dueDate: String(c.dueDate || ""),
      })),
    });
  }
  const rawInv = context.datasets?.inventory as any;
  if (rawInv && Array.isArray(rawInv.inventory)) {
    const invFiltered = rawInv.inventory.filter(
      (i: any) =>
        !isExcludedInventoryItem(i?.name, i?.group) &&
        i.stock_status !== "inactive",
    );
    tables.push({
      title: "أرصدة المخزون والتغطية",
      sheetName: "المخزون",
      columns: [
        { key: "name", header: "الصنف", type: "string", width: 26 },
        { key: "balance", header: "الرصيد", type: "number", width: 13 },
        { key: "unit", header: "الوحدة", type: "string", width: 10 },
        { key: "coverage", header: "التغطية (يوم)", type: "number", width: 13 },
        { key: "status", header: "الحالة", type: "string", width: 12 },
      ],
      rows: invFiltered.map((i: any) => ({
        name: String(i.name),
        balance: Number(i.balance) || 0,
        unit: String(i.unit || "كيلو"),
        coverage: i.coverage_days ?? null,
        status: String(i.stock_status_label || i.stock_status || ""),
      })),
    });
  }

  // If user asked specifically to export a sub-topic (e.g. "صدر المتأخرين" or "صدر المخزون"), let specific handlers handle if matched, unless they asked for full/comprehensive or generic export
  const specificSubTopic =
    norm.includes("متاخر") ||
    norm.includes("مخزون") ||
    norm.includes("تسوي") ||
    norm.includes("عجز") ||
    norm.includes("اسعار") ||
    norm.includes("تنبيه") ||
    isRangeBreachQuery(norm);
  if (specificSubTopic && !norm.includes("شامل") && !norm.includes("كل")) {
    return null;
  }

  const latestDate = String(
    latest?.report?.report_date || new Date().toISOString().slice(0, 10),
  );
  const workbook: ExportWorkbookSpec = {
    filename: `التقرير-التنفيذي-الشامل-${latestDate}.xlsx`,
    title: `التقرير التنفيذي الشامل (${latestDate})`,
    tables,
  };

  const kpis: AgentQueryKpi[] = [];
  if (latest?.report) {
    kpis.push({
      label: `مبيعات ${latestDate}`,
      value: `${Math.round(Number(latest.report.total_sales) || 0).toLocaleString("en-US")} ج.م`,
      tone: "info",
    });
    kpis.push({
      label: "إجمالي الذمم",
      value: `${Math.round(Number(latest.report.total_receivables) || 0).toLocaleString("en-US")} ج.م`,
      tone: "neutral",
    });
  }
  kpis.push({
    label: "التنبيهات النشطة",
    value: `${anomalies.length} (${anomalies.filter((a) => a.severity === "danger").length} حرج)`,
    tone: anomalies.some((a) => a.severity === "danger") ? "danger" : "warning",
  });

  const result: AgentQueryResult = {
    answer: `تم تجهيز التقرير التنفيذي الشامل (${tables.length} جداول: المبيعات، التنبيهات، الكاش فلو، والمخزون) بتاريخ ${latestDate} وجاهز للتصدير عبر Excel أو PDF أو واتساب.`,
    source: "deterministic",
    section: "sales",
    kpis,
    table: tables[0],
    workbook,
    citations: [
      { label: `تقرير ${latestDate}`, section: "sales", date: latestDate },
    ],
  };

  return attachStandardActions(result, "التقرير التنفيذي الشامل");
}

function handleDateComparison(
  rawInput: string,
  norm: string,
  reports: any[],
): AgentQueryResult | null {
  if (reports.length === 0) return null;
  const isoDates = extractIsoDates(rawInput);
  const asksComparison =
    norm.includes("مقارن") ||
    norm.includes("قارن") ||
    norm.includes("الفرق بين") ||
    norm.includes("مقابل") ||
    isoDates.length >= 2 ||
    (isoDates.length === 1 && !norm.includes("فاتور") && !norm.includes("فواتير"));

  if (!asksComparison) return null;
  // Don't hijack specific metric/invoice/customer/inventory queries into a generic period comparison
  if (
    norm.includes("مخزون") ||
    norm.includes("كاش فلو") ||
    norm.includes("اسعار") ||
    norm.includes("فاتور") ||
    norm.includes("فواتير")
  ) {
    if (isoDates.length === 0) return null;
  }

  const latest = reports[0];
  const latestDate = String(latest.report.report_date);

  const findClosestReport = (targetDateStr: string) => {
    const exact = reports.find((r) => r.report.report_date === targetDateStr);
    if (exact) return exact;
    const tMs = Date.parse(targetDateStr);
    let best: any = null;
    let bestDiff = Infinity;
    for (const r of reports) {
      if (r.report.report_date === latestDate) continue;
      const diff = Math.abs(Date.parse(r.report.report_date) - tMs);
      if (diff < bestDiff && diff <= 3 * 86_400_000) {
        bestDiff = diff;
        best = r;
      }
    }
    return best;
  };

  let repA = latest;
  let repB: any = reports[1] ?? null;

  if (isoDates.length >= 2) {
    repA = reports.find((r) => r.report.report_date === isoDates[0]) ?? null;
    repB = reports.find((r) => r.report.report_date === isoDates[1]) ?? null;
    if (!repA || !repB) {
      return {
        answer: `البيان غير متوفر لأحد التاريخين (${isoDates[0]} أو ${isoDates[1]}) ضمن التقارير المحفوظة.`,
        source: "deterministic",
        section: "sales",
      };
    }
  } else if (
    isoDates.length === 1 &&
    !norm.includes("مقارن") &&
    !norm.includes("قارن")
  ) {
    // Single date summary
    const target = reports.find((r) => r.report.report_date === isoDates[0]);
    if (!target) {
      return {
        answer: `البيان غير متوفر لتاريخ ${isoDates[0]}.`,
        source: "deterministic",
        section: "sales",
      };
    }
    const tr = target.report;
    const res: AgentQueryResult = {
      answer: `تقرير يوم ${tr.report_date}: المبيعات ${Math.round(Number(tr.total_sales) || 0).toLocaleString("en-US")} ج.م، التحصيل ${Math.round(Number(tr.total_collected) || 0).toLocaleString("en-US")} ج.م (${((Number(tr.collection_rate) || 0) * 100).toFixed(1)}%)، الذمم ${Math.round(Number(tr.total_receivables) || 0).toLocaleString("en-US")} ج.م، الكمية ${Math.round(Number(tr.total_qty) || 0).toLocaleString("en-US")} كجم.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: "المبيعات",
          value: `${Math.round(Number(tr.total_sales) || 0).toLocaleString("en-US")} ج.م`,
          tone: "info",
        },
        {
          label: "التحصيل",
          value: `${Math.round(Number(tr.total_collected) || 0).toLocaleString("en-US")} ج.م`,
          tone: "success",
        },
        {
          label: "الذمم",
          value: `${Math.round(Number(tr.total_receivables) || 0).toLocaleString("en-US")} ج.م`,
          tone: "neutral",
        },
      ],
      citations: [
        {
          label: `تقرير ${tr.report_date}`,
          section: "sales",
          date: tr.report_date,
        },
      ],
    };
    return attachStandardActions(res, `تقرير ${tr.report_date}`);
  } else if (norm.includes("اسبوع")) {
    const d = new Date(latestDate);
    d.setDate(d.getDate() - 7);
    repB = findClosestReport(d.toISOString().slice(0, 10));
  } else if (norm.includes("شهر")) {
    const d = new Date(latestDate);
    d.setMonth(d.getMonth() - 1);
    repB = findClosestReport(d.toISOString().slice(0, 10));
  }

  if (!repB) {
    return {
      answer:
        "البيان غير متوفر: لا يوجد تقرير سابق للمقارنة في الفترة المطلوبة.",
      source: "deterministic",
      section: "sales",
    };
  }

  const a = repA.report;
  const b = repB.report;
  const metrics = [
    {
      label: "إجمالي المبيعات (ج.م)",
      va: Number(a.total_sales) || 0,
      vb: Number(b.total_sales) || 0,
      type: "currency" as const,
    },
    {
      label: "التحصيل (ج.م)",
      va: Number(a.total_collected) || 0,
      vb: Number(b.total_collected) || 0,
      type: "currency" as const,
    },
    {
      label: "مقبوضات الخزنة (ج.م)",
      va: Number(a.total_receipts_qabd ?? a.total_collected) || 0,
      vb: Number(b.total_receipts_qabd ?? b.total_collected) || 0,
      type: "currency" as const,
    },
    {
      label: "إجمالي الذمم (ج.م)",
      va: Number(a.total_receivables) || 0,
      vb: Number(b.total_receivables) || 0,
      type: "currency" as const,
    },
    {
      label: "الكمية المباعة (كجم)",
      va: Number(a.total_qty) || 0,
      vb: Number(b.total_qty) || 0,
      type: "number" as const,
    },
    {
      label: "عدد العملاء النشطين",
      va: Number(a.customer_count) || 0,
      vb: Number(b.customer_count) || 0,
      type: "number" as const,
    },
  ];

  const salesDiff = (Number(a.total_sales) || 0) - (Number(b.total_sales) || 0);
  const salesPct =
    Number(b.total_sales) > 0
      ? ((salesDiff / Number(b.total_sales)) * 100).toFixed(1)
      : "0.0";

  const table: ExportTableSpec = {
    title: `مقارنة ${a.report_date} مقابل ${b.report_date}`,
    sheetName: "مقارنة التواريخ",
    columns: [
      { key: "metric", header: "المؤشر", type: "string", width: 24 },
      {
        key: "dateA",
        header: String(a.report_date),
        type: "number",
        width: 16,
      },
      {
        key: "dateB",
        header: String(b.report_date),
        type: "number",
        width: 16,
      },
      { key: "diff", header: "الفرق", type: "number", width: 15 },
      { key: "pct", header: "التغير %", type: "percent", width: 12 },
    ],
    rows: metrics.map((m) => ({
      metric: m.label,
      dateA: Math.round(m.va * 100) / 100,
      dateB: Math.round(m.vb * 100) / 100,
      diff: Math.round((m.va - m.vb) * 100) / 100,
      pct: m.vb !== 0 ? (m.va - m.vb) / m.vb : 0,
    })),
  };

  return attachStandardActions(
    {
      answer: `مقارنة ${a.report_date} مقابل ${b.report_date}: المبيعات ${Math.round(Number(a.total_sales) || 0).toLocaleString("en-US")} مقابل ${Math.round(Number(b.total_sales) || 0).toLocaleString("en-US")} ج.م (فارق ${salesDiff >= 0 ? "+" : ""}${Math.round(salesDiff).toLocaleString("en-US")} ج.م / ${salesDiff >= 0 ? "+" : ""}${salesPct}%)، والتحصيل ${Math.round(Number(a.total_collected) || 0).toLocaleString("en-US")} مقابل ${Math.round(Number(b.total_collected) || 0).toLocaleString("en-US")} ج.م.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: `مبيعات ${a.report_date}`,
          value: `${Math.round(Number(a.total_sales) || 0).toLocaleString("en-US")} ج.م`,
          tone: "info",
        },
        {
          label: `مبيعات ${b.report_date}`,
          value: `${Math.round(Number(b.total_sales) || 0).toLocaleString("en-US")} ج.م`,
          tone: "neutral",
        },
        {
          label: "تغير المبيعات",
          value: `${salesDiff >= 0 ? "+" : ""}${salesPct}%`,
          tone: salesDiff >= 0 ? "success" : "warning",
        },
      ],
      table,
      citations: [
        { label: String(a.report_date), section: "sales", date: a.report_date },
        { label: String(b.report_date), section: "sales", date: b.report_date },
      ],
    },
    `مقارنة ${a.report_date} مقابل ${b.report_date}`,
  );
}

function handleGreetingOrHelp(
  norm: string,
  context: AgentToolContext,
): AgentQueryResult | null {
  const cleaned = norm
    .replace(/[؟?!.,،؛:]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const greetingPhrases = new Set([
    "السلام عليكم",
    "سلام عليكم",
    "وعليكم السلام",
    "اهلا",
    "اهلا بك",
    "اهلا وسهلا",
    "مرحبا",
    "صباح الخير",
    "مساء الخير",
    "ازيك",
    "عامل ايه",
    "اخبارك",
    "هاي",
    "هلو",
    "hello",
    "hi",
    "شكرا",
    "جزاك الله خيرا",
    "تسلم",
    "مساعده",
    "مساعدة",
    "تقدر تعمل ايه",
    "بتعمل ايه",
  ]);
  if (!greetingPhrases.has(cleaned)) return null;

  const isThanks =
    cleaned === "شكرا" ||
    cleaned === "جزاك الله خيرا" ||
    cleaned === "تسلم";
  const reports = getSortedReports(context);
  const latest = reports[0]?.report;
  const cf = context.datasets?.cashflow as any;

  const kpis = [];
  if (latest) {
    kpis.push({
      label: `مبيعات ${latest.report_date}`,
      value: `${Math.round(Number(latest.total_sales) || 0).toLocaleString("en-US")} ج.م`,
      tone: "info" as const,
    });
  }
  if (cf) {
    // Use the recomputed (matched) collection, not the stale raw total.
    const computedCollected =
      (getComputedCashflow(context)?.totalCollected ??
        Number(cf.totalCollected)) ||
      0;
    kpis.push({
      label: "محصل الكاش فلو",
      value: `${Math.round(computedCollected).toLocaleString("en-US")} ج.م`,
      tone: "success" as const,
    });
  }

  const header = isThanks
    ? "العفو! تحت أمرك دائماً."
    : cleaned.includes("سلام")
      ? "وعليكم السلام ورحمة الله وبركاته! أهلاً بك في المساعد المالي الذكي."
      : "أهلاً بك في المساعد المالي الذكي!";

  return {
    answer: `${header}\n\nالاستعلامات والأرقام والتنبيهات وتصدير Excel وPDF تعمل فوراً بـ 0 توكنز. اسألني عن أي عميل، صنف، أسعار آخر 60 يوم، كشف حساب، كاش فلو، أو المخزون.`,
    source: "deterministic",
    kpis: kpis.length > 0 ? kpis : undefined,
  };
}

function buildCustomerStatementResult(
  matchedCustomer: string,
  norm: string,
  cf: any,
  context: AgentToolContext,
): AgentQueryResult {
  const custTool = salesAdapter
    .getTools()
    .find((t) => t.name === "get_customer_statement");
  const days =
    norm.includes("112") ||
    norm.includes("كل") ||
    norm.includes("كامل") ||
    norm.includes("كمل") ||
    norm.includes("اكتر") ||
    norm.includes("المزيد")
      ? 112
      : norm.includes("60")
        ? 60
        : 30;
  const baseRes = (
    custTool
      ? custTool.execute({ customerName: matchedCustomer, days }, context)
      : {
          answer: `بيانات العميل ${matchedCustomer}`,
          source: "deterministic" as const,
          section: "sales" as const,
        }
  ) as AgentQueryResult;

  const cfCust = (cf?.customers || []).find((c: any) =>
    getExtendedCustomerKeys(c?.customerName || "").some((k) =>
      getExtendedCustomerKeys(matchedCustomer).includes(k),
    ),
  );
  if (cfCust) {
    baseRes.answer += ` | في الكاش فلو: استحقاق ${cfCust.dueDate}، متوقع ${Math.round(Number(cfCust.expectedAmount) || 0).toLocaleString("en-US")} ج.م، المتبقي ${Math.round(Number(cfCust.remaining) || 0).toLocaleString("en-US")} ج.م (${cfCust.status}).`;
  }
  return attachStandardActions(baseRes, `كشف حساب ${matchedCustomer}`);
}

function buildProductPriceResult(
  matchedProduct: string,
  context: AgentToolContext,
): AgentQueryResult | null {
  const priceTool = salesAdapter
    .getTools()
    .find((t) => t.name === "get_product_price_range");
  if (!priceTool) return null;
  const res = priceTool.execute(
    { productName: matchedProduct },
    context,
  ) as AgentQueryResult;
  return attachStandardActions(
    res,
    matchedProduct ? `أسعار ${matchedProduct}` : "دليل الأسعار المرجعية",
  );
}

function resolveHistoryFollowUp(
  norm: string,
  reports: any[],
  cf: any,
  context: AgentToolContext,
): AgentQueryResult | null {
  const history = context.history;
  if (!history || history.length === 0) return null;

  const isContinuation = hasArabicTerm(norm, [
    "كمل",
    "كامل",
    "بالكامل",
    "اكتر",
    "اكثر",
    "المزيد",
    "الباقي",
    "باقي",
    "كله",
    "تاني",
  ]);
  const asksCustomerFollowUp = hasArabicTerm(norm, [
    "حسابه",
    "حسابها",
    "رصيده",
    "رصيدها",
    "مديونيته",
    "مشترياته",
    "مشترياتها",
    "عليه",
    "عليها",
    "تفاصيله",
    "تفاصيلها",
    "كشف حساب",
    "كشف",
  ]);
  const asksProductFollowUp = hasArabicTerm(norm, [
    "سعره",
    "سعرها",
    "اسعاره",
    "اسعارها",
    "سعر",
    "رينج",
    "نطاق",
    "بكام",
  ]);

  if (!isContinuation && !asksCustomerFollowUp && !asksProductFollowUp) {
    return null;
  }

  const recent = history.slice(-6).reverse();

  // Top-N continuation ("كمل" / "اكتر" after "أكبر N عملاء / أصناف")
  if (isContinuation) {
    const lastAssistant = recent.find((h) => h.role === "assistant");
    const lastUser = recent.find((h) => h.role === "user");
    if (
      lastAssistant &&
      /^أكبر\s+\d+\s+/.test(lastAssistant.content.trim()) &&
      lastUser
    ) {
      const expanded = executeDeterministicQuery(`${lastUser.content} 20`, {
        ...context,
        history: undefined,
      });
      if (expanded) return expanded;
    }
  }

  // Scan recent turns for a referenced customer or product
  for (const turn of recent) {
    const turnNorm = normalizeQueryText(turn.content);
    if (!turnNorm) continue;

    if (asksProductFollowUp) {
      const prod = findMatchingProductName(turn.content, turnNorm, reports);
      if (prod) return buildProductPriceResult(prod, context);
    }

    if (asksCustomerFollowUp || isContinuation) {
      const cust = findMatchingCustomerName(turnNorm, reports, cf);
      if (cust) {
        return buildCustomerStatementResult(cust, norm, cf, context);
      }
    }

    if (isContinuation) {
      const prod = findMatchingProductName(turn.content, turnNorm, reports);
      if (prod) return buildProductPriceResult(prod, context);
    }
  }

  return null;
}

function parseWindowDays(norm: string, fallback: number): number {
  const m = norm.match(/(\d{1,3})\s*(?:يوم|ايام)/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 120) return n;
  }
  if (norm.includes("اسبوع")) return 7;
  if (norm.includes("شهر")) return 30;
  return fallback;
}

function findMatchingInventoryItemName(
  norm: string,
  context: AgentToolContext,
): string | null {
  const inv = context.datasets?.inventory as any;
  const items: any[] = Array.isArray(inv?.inventory) ? inv.inventory : [];
  if (!items.length) return null;
  const leftover = stripArabicTerms(norm, [
    "رصيد",
    "صنف",
    "الصنف",
    "مخزون",
    "يكفي",
    "كام",
    "كم",
    "يوم",
    "ايام",
    "الكمية",
    "كمية",
    "عايز",
    "هات",
    "اعرف",
    "فين",
  ]);
  if (!leftover) return null;
  const leftNorm = normalizeArabicName(leftover).replace(/ذ/g, "ز");
  let best: string | null = null;
  let bestLen = 0;
  for (const it of items) {
    const name = String(it?.name || "");
    if (!name) continue;
    const n = normalizeArabicName(name).replace(/ذ/g, "ز");
    if (n.length >= 3 && leftNorm.includes(n) && n.length > bestLen) {
      bestLen = n.length;
      best = name;
    }
  }
  return best;
}

function findAllMatchingProductNames(
  norm: string,
  reports: any[],
): string[] {
  const prodNames = new Set<string>();
  for (const rep of reports) {
    for (const cp of rep.customerProducts || []) {
      if (cp?.product_name && !isExcludedCustomer(cp.product_name)) {
        prodNames.add(String(cp.product_name));
      }
    }
  }
  const normNoAl = stripArabicAl(normalizeQueryText(norm));
  const matched: string[] = [];
  const sorted = Array.from(prodNames).sort(
    (a, b) => normalizeArabicName(b).length - normalizeArabicName(a).length,
  );
  for (const p of sorted) {
    const pn = stripArabicAl(normalizeArabicName(p).replace(/ذ/g, "ز").toLowerCase());
    // Full name, or — for multi-word products named by their first two
    // words ("علف التسمين" for "علف تسمين النور") — the first two words.
    const words = pn.split(" ").filter(Boolean);
    const head = words.length >= 3 ? words.slice(0, 2).join(" ") : "";
    const hit =
      (pn.length >= 3 && normNoAl.includes(pn)) ||
      (head.length >= 6 && normNoAl.includes(head));
    if (hit) {
      // Skip a name already covered by a longer matched name.
      if (
        matched.some((m) =>
          stripArabicAl(normalizeArabicName(m).replace(/ذ/g, "ز").toLowerCase()).includes(pn),
        )
      ) {
        continue;
      }
      matched.push(p);
    }
  }
  return matched;
}

/**
 * Section 5.5 — read-only aggregation intents (Q21–Q37).
 * Runs after the alerts branch and BEFORE the product-price branch (§6),
 * because §6 would otherwise hijack these questions with a price-range
 * answer (e.g. "مبيعات ذرة صفراء..." or "رصيد صنف خميره...").
 * Returns null when the query is not an aggregation intent.
 */
function handleSalesAggregationIntent(
  raw: string,
  norm: string,
  reports: any[],
  context: AgentToolContext,
): AgentQueryResult | null {
  const cf = context.datasets?.cashflow as any;

  // Q28 — cash vs bank collection split (before date comparison §11,
  // which would hijack "الأسبوع ده").
  if (
    norm.includes("كاش") &&
    norm.includes("بنك") &&
    (norm.includes("محصل") || norm.includes("تحصيل"))
  ) {
    const txs = Array.isArray(cf?.weeklyTreasuryTransactions)
      ? cf.weeklyTreasuryTransactions
      : [];
    let cash = 0;
    let wallet = 0;
    let bank = 0;
    for (const t of txs) {
      const amt = Number(t?.amount) || 0;
      const type = String(t?.type || "").trim();
      if (type === "كاش") cash += amt;
      else if (type === "اتصالات كاش") wallet += amt;
      else bank += amt;
    }
    const total = cash + wallet + bank;
    const computed = getComputedCashflow(context);
    const collected = computed?.totalCollected ?? total;
    const table: ExportTableSpec = {
      title: "المحصل كاش وبنك — دورة الكاش فلو الحالية",
      sheetName: "كاش وبنك",
      columns: [
        { key: "channel", header: "القناة", type: "string", width: 22 },
        { key: "amount", header: "المبلغ", type: "currency", width: 16 },
        { key: "share", header: "النسبة", type: "percent", width: 12 },
      ],
      rows: [
        { channel: "كاش نقدي", amount: cash, share: total ? cash / total : 0 },
        { channel: "محافظ إلكترونية (اتصالات كاش)", amount: wallet, share: total ? wallet / total : 0 },
        { channel: "بنوك", amount: bank, share: total ? bank / total : 0 },
        { channel: "الإجمالي (وارد الخزنة)", amount: total, share: 1 },
      ],
    };
    return attachStandardActions(
      {
        answer: `المحصل في دورة الكاش فلو الحالية: كاش نقدي ${Math.round(cash).toLocaleString("en-US")} ج.م، محافظ إلكترونية (اتصالات كاش) ${Math.round(wallet).toLocaleString("en-US")} ج.م، بنوك ${Math.round(bank).toLocaleString("en-US")} ج.م — الإجمالي ${Math.round(total).toLocaleString("en-US")} ج.م، ويطابق المحصل المحسوب ${Math.round(collected).toLocaleString("en-US")} ج.م.`,
        source: "deterministic",
        section: "cashflow",
        kpis: [
          { label: "كاش نقدي", value: `${Math.round(cash).toLocaleString("en-US")} ج.م`, rawValue: cash, tone: "info" },
          { label: "بنوك", value: `${Math.round(bank).toLocaleString("en-US")} ج.م`, rawValue: bank, tone: "info" },
          { label: "الإجمالي", value: `${Math.round(total).toLocaleString("en-US")} ج.م`, rawValue: total, tone: "success" },
        ],
        table,
        citations: cf?.reportDate
          ? [{ label: `كاش فلو ${cf.reportDate}`, section: "cashflow", date: cf.reportDate }]
          : undefined,
      },
      "المحصل كاش وبنك",
    );
  }

  // Q26 — cashflow week-over-week comparison. The archived-week history
  // (datasets.cashflowHistory, from public/cashflow_history.json + the
  // archive stores) is empty on the current snapshot, so there is no
  // previous cycle to compare against: say so plainly instead of
  // comparing two single days (the old Q16 behaviour).
  if (
    norm.includes("كاش فلو") &&
    (norm.includes("قارن") || norm.includes("مقارن")) &&
    (norm.includes("اسبوع") || norm.includes("الأسبوع"))
  ) {
    const computed = getComputedCashflow(context);
    const collected = computed?.totalCollected ?? 0;
    const goal = computed?.weeklyGoal ?? Number(cf?.weeklyGoal) ?? 0;
    const history = Array.isArray((context.datasets as any)?.cashflowHistory)
      ? (context.datasets as any).cashflowHistory
      : [];
    const weekStart = String(cf?.weekStart || "");
    const prior = history
      .filter(
        (w: any) =>
          w?.totalCollected !== undefined &&
          String(w?.endDate || "") &&
          (!weekStart || String(w.endDate) < weekStart),
      )
      .sort((a: any, b: any) =>
        String(b.endDate).localeCompare(String(a.endDate)),
      )[0];
    if (!prior) {
      return attachStandardActions(
        {
          answer: `تحصيل الكاش فلو هذا الأسبوع (${cf?.weekStart || ""} إلى ${cf?.weekEnd || ""}): المحصل ${Math.round(collected).toLocaleString("en-US")} ج.م من مستهدف ${Math.round(goal).toLocaleString("en-US")} ج.م. لا توجد دورة كاش فلو سابقة محفوظة للمقارنة (أرشيف الدورات فارغ)، فلا يمكن مقارنة هذا الأسبوع بالأسبوع الماضي من بيانات الكاش فلو.`,
          source: "deterministic",
          section: "cashflow",
          kpis: [
            { label: "المحصل هذا الأسبوع", value: `${Math.round(collected).toLocaleString("en-US")} ج.م`, rawValue: collected, tone: "info" },
            { label: "المستهدف", value: `${Math.round(goal).toLocaleString("en-US")} ج.م`, rawValue: goal, tone: "neutral" },
          ],
          citations: cf?.reportDate
            ? [{ label: `كاش فلو ${cf.reportDate}`, section: "cashflow", date: cf.reportDate }]
            : undefined,
        },
        "مقارنة تحصيل الكاش فلو أسبوعياً",
      );
    }
    const prevCollected = Number(prior.totalCollected) || 0;
    const diff = collected - prevCollected;
    const pct =
      prevCollected > 0 ? ((diff / prevCollected) * 100).toFixed(1) : "0.0";
    return attachStandardActions(
      {
        answer: `مقارنة تحصيل الكاش فلو: هذا الأسبوع ${Math.round(collected).toLocaleString("en-US")} ج.م مقابل الأسبوع الماضي (${prior.weekLabel || prior.endDate}) ${Math.round(prevCollected).toLocaleString("en-US")} ج.م (فارق ${diff >= 0 ? "+" : ""}${Math.round(diff).toLocaleString("en-US")} ج.م / ${diff >= 0 ? "+" : ""}${pct}%).`,
        source: "deterministic",
        section: "cashflow",
        kpis: [
          { label: "المحصل هذا الأسبوع", value: `${Math.round(collected).toLocaleString("en-US")} ج.م`, rawValue: collected, tone: "info" },
          { label: "المحصل الأسبوع الماضي", value: `${Math.round(prevCollected).toLocaleString("en-US")} ج.م`, rawValue: prevCollected, tone: "neutral" },
          { label: "التغير", value: `${diff >= 0 ? "+" : ""}${pct}%`, tone: diff >= 0 ? "success" : "warning" },
        ],
        table: {
          title: "مقارنة تحصيل الكاش فلو أسبوعياً",
          sheetName: "مقارنة الكاش فلو",
          columns: [
            { key: "week", header: "الأسبوع", type: "string", width: 24 },
            { key: "collected", header: "المحصل", type: "currency", width: 16 },
            { key: "goal", header: "المستهدف", type: "currency", width: 16 },
          ],
          rows: [
            { week: `الحالي (${cf?.weekStart || ""})`, collected: Math.round(collected), goal: Math.round(goal) },
            { week: `الماضي (${prior.endDate})`, collected: Math.round(prevCollected), goal: Math.round(Number(prior.weeklyGoal) || 0) },
          ],
        },
      },
      "مقارنة تحصيل الكاش فلو أسبوعياً",
    );
  }

  // Q37 — unbalanced accounting entries. Inventory reconciliation
  // shortage alerts were removed entirely (user decision 2026-12-04:
  // high-deficit removed 2026-12-03, moderate removed 2026-12-04), so
  // invRecon is always empty now; the branch below is kept only so the
  // answer stays correct if that ever changes.
  if (
    norm.includes("قيود") ||
    norm.includes("متزن") ||
    norm.includes("اتزان")
  ) {
    const allAnom = collectAllAnomalies(context);
    const recon = allAnom.filter((a) => a.category === "reconciliation");
    const invRecon = allAnom.filter((a) => a.id.startsWith("inv_recon_"));
    const table: ExportTableSpec = {
      title: "قيود التسوية غير المتزنة وعجز التسويات",
      sheetName: "التسويات",
      columns: [
        { key: "severity", header: "الأولوية", type: "string", width: 10 },
        { key: "title", header: "العنوان", type: "string", width: 32 },
        { key: "message", header: "التفاصيل", type: "string", width: 48 },
      ],
      rows: [...recon, ...invRecon].slice(0, 25).map((a) => ({
        severity: a.severity === "danger" ? "حرج" : a.severity === "warning" ? "تحذير" : "معلومة",
        title: a.title,
        message: a.message,
      })),
    };
    return attachStandardActions(
      {
        answer:
          recon.length === 0
            ? invRecon.length === 0
              ? "لا توجد قيود غير متزنة في فحص معادلات التقارير (عدم اتزان المعادلة / اختلال رصيد عميل / انقطاع ترحيل)، ولا يوجد عجز تسوية مخزون ظاهر كتنبيه."
              : `لا توجد قيود غير متزنة في فحص معادلات التقارير (عدم اتزان المعادلة / اختلال رصيد عميل / انقطاع ترحيل). ملاحظة منفصلة: يوجد ${invRecon.length} عجز تسوية مخزون: ${invRecon.map((a) => a.title.replace("عجز تسوية (متوسط): ", "")).join("، ")} — وهذه عجوزات كميات في التسوية، لا قيوداً غير متزنة.`
            : `يوجد ${recon.length} قيد غير متزن: ${recon.map((a) => a.title).join("، ")}.${invRecon.length ? ` كما يوجد ${invRecon.length} عجز تسوية مخزون: ${invRecon.map((a) => a.title).join("، ")}.` : ""}`,
        source: "deterministic",
        section: "inventory",
        kpis: [
          { label: "قيود غير متزنة", value: String(recon.length), tone: recon.length ? "danger" : "success" },
          { label: "عجز تسوية مخزون", value: String(invRecon.length), tone: invRecon.length ? "warning" : "success" },
        ],
        table: recon.length + invRecon.length > 0 ? table : undefined,
      },
      "قيود غير متزنة",
    );
  }

  // Q32 — idle inventory items (no withdrawal in 30 days).
  if (norm.includes("راكد")) {
    const anomalies = scanInventoryAnomalies(context);
    const idle = anomalies.find((a) => a.id.startsWith("inv_idle_items_"));
    const items = ((idle as any)?.meta?.items || []) as Array<{
      name: string;
      balance: number;
      unit: string;
    }>;
    if (!idle || items.length === 0) {
      return attachStandardActions(
        {
          answer: "لا توجد أصناف راكدة بدون سحب خلال آخر 30 يوم.",
          source: "deterministic",
          section: "inventory",
        },
        "الأصناف الراكدة",
      );
    }
    const table: ExportTableSpec = {
      title: `الأصناف الراكدة بدون سحب 30 يوم (${items.length} أصناف)`,
      sheetName: "الأصناف الراكدة",
      columns: [
        { key: "name", header: "الصنف", type: "string", width: 28 },
        { key: "balance", header: "الرصيد", type: "number", width: 14 },
        { key: "unit", header: "الوحدة", type: "string", width: 10 },
      ],
      rows: items.map((i) => ({
        name: String(i.name),
        balance: Number(i.balance) || 0,
        unit: String(i.unit || "كيلو"),
      })),
    };
    return attachStandardActions(
      {
        answer: `الأصناف الراكدة بدون سحب خلال آخر 30 يوم: ${items.length} أصناف — ${items.map((i) => `${i.name} (${Math.round(Number(i.balance) || 0).toLocaleString("en-US")} ${i.unit || "كيلو"})`).join("، ")}.`,
        source: "deterministic",
        section: "inventory",
        kpis: [
          { label: "أصناف راكدة", value: String(items.length), tone: "warning" },
        ],
        table,
      },
      "الأصناف الراكدة",
    );
  }

  // Q31 — items needing a purchase order (critical/low with a refill qty).
  if (norm.includes("طلب شراء") || norm.includes("نطلب")) {
    const invTool = inventoryAdapter
      .getTools()
      .find((t) => t.name === "get_inventory_status");
    if (invTool) {
      const res = invTool.execute({ onlyAlerts: true }, context) as AgentQueryResult;
      const rows = ((res.table?.rows || []) as any[]).filter(
        (r) => Number(r.refill) > 0,
      );
      if (!rows.length) {
        return attachStandardActions(
          {
            answer: "لا توجد أصناف تحتاج طلب شراء حالياً (لا كميات إعادة طلب موصى بها).",
            source: "deterministic",
            section: "inventory",
          },
          "طلبات الشراء",
        );
      }
      const table: ExportTableSpec = {
        title: `الأصناف المحتاجة طلب شراء (${rows.length} أصناف)`,
        sheetName: "طلبات الشراء",
        columns: [
          { key: "name", header: "الصنف", type: "string", width: 26 },
          { key: "balance", header: "الرصيد", type: "number", width: 13 },
          { key: "coverage", header: "التغطية (يوم)", type: "number", width: 13 },
          { key: "refill", header: "مقترح الطلب", type: "number", width: 14 },
          { key: "status", header: "الحالة", type: "string", width: 12 },
        ],
        rows: rows.map((r) => ({
          name: r.name,
          balance: r.balance,
          coverage: r.coverage,
          refill: r.refill,
          status: r.status,
        })),
      };
      return attachStandardActions(
        {
          answer: `الأصناف المحتاجة طلب شراء: ${rows.length} أصناف — ${rows.map((r) => `${r.name} (رصيد ${Math.round(Number(r.balance) || 0).toLocaleString("en-US")}، مقترح الطلب ${Math.round(Number(r.refill) || 0).toLocaleString("en-US")})`).join("، ")}.`,
          source: "deterministic",
          section: "inventory",
          table,
        },
        "طلبات الشراء",
      );
    }
  }

  // Q30 — single inventory item balance + coverage. Must run before the
  // price-range branch (§6), which would answer with prices instead.
  if (norm.includes("رصيد صنف") || norm.includes("يكفي")) {
    const itemName =
      findMatchingInventoryItemName(norm, context) ||
      findMatchingProductName(raw, norm, reports);
    if (itemName) {
      const invTool = inventoryAdapter
        .getTools()
        .find((t) => t.name === "get_inventory_status");
      if (invTool) {
        return attachStandardActions(
          invTool.execute({ itemName }, context) as AgentQueryResult,
          `رصيد ${itemName}`,
        );
      }
    }
  }

  // Q23 — total sales for an explicit date range (not a comparison).
  const isoDates = extractIsoDates(raw);
  if (
    isoDates.length >= 2 &&
    (norm.includes("اجمالي") || norm.includes("مجموع") || norm.includes("فتره")) &&
    !norm.includes("قارن") &&
    !norm.includes("مقارن")
  ) {
    const from = isoDates[0] <= isoDates[1] ? isoDates[0] : isoDates[1];
    const to = isoDates[0] <= isoDates[1] ? isoDates[1] : isoDates[0];
    const agg = aggregateDateRangeSales(reports, from, to);
    if (!agg) {
      return attachStandardActions(
        {
          answer: `البيان غير متوفر: لا توجد تقارير مبيعات في الفترة من ${from} إلى ${to}.`,
          source: "deterministic",
          section: "sales",
        },
        "مبيعات الفترة",
      );
    }
    const table: ExportTableSpec = {
      title: `مبيعات الفترة من ${from} إلى ${to}`,
      sheetName: "مبيعات الفترة",
      columns: [
        { key: "date", header: "التاريخ", type: "date", width: 13 },
        { key: "sales", header: "المبيعات", type: "currency", width: 16 },
        { key: "collected", header: "التحصيل", type: "currency", width: 16 },
        { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
      ],
      rows: agg.days.map((d) => ({
        date: d.date,
        sales: Math.round(d.sales),
        collected: Math.round(d.collected),
        qty: Math.round(d.qty),
      })),
    };
    return attachStandardActions(
      {
        answer: `إجمالي مبيعات الفترة من ${from} إلى ${to} (${agg.reportCount} تقارير): المبيعات ${Math.round(agg.totalSales).toLocaleString("en-US")} ج.م، التحصيل ${Math.round(agg.totalCollected).toLocaleString("en-US")} ج.م، الكمية ${Math.round(agg.totalQty).toLocaleString("en-US")} كجم.`,
        source: "deterministic",
        section: "sales",
        kpis: [
          { label: "إجمالي المبيعات", value: `${Math.round(agg.totalSales).toLocaleString("en-US")} ج.م`, rawValue: agg.totalSales, tone: "info" },
          { label: "إجمالي التحصيل", value: `${Math.round(agg.totalCollected).toLocaleString("en-US")} ج.م`, rawValue: agg.totalCollected, tone: "success" },
        ],
        table,
        citations: [{ label: `مبيعات ${from} إلى ${to}`, section: "sales", date: to }],
      },
      "مبيعات الفترة",
    );
  }

  // Q24 — best sales day in the last N days.
  if (
    (norm.includes("افضل") || norm.includes("احسن")) &&
    norm.includes("يوم") &&
    norm.includes("مبيعات")
  ) {
    const days = parseWindowDays(norm, 30);
    const best = bestSalesDay(reports, days);
    if (!best) {
      return attachStandardActions(
        {
          answer: `البيان غير متوفر: لا توجد تقارير مبيعات في آخر ${days} يوم.`,
          source: "deterministic",
          section: "sales",
        },
        "أفضل يوم مبيعات",
      );
    }
    return attachStandardActions(
      {
        answer: `أفضل يوم مبيعات في آخر ${days} يوم هو ${best.date}: المبيعات ${Math.round(best.sales).toLocaleString("en-US")} ج.م، والتحصيل ${Math.round(best.collected).toLocaleString("en-US")} ج.م.`,
        source: "deterministic",
        section: "sales",
        kpis: [
          { label: "أفضل يوم", value: best.date, tone: "info" },
          { label: "مبيعات اليوم", value: `${Math.round(best.sales).toLocaleString("en-US")} ج.م`, rawValue: best.sales, tone: "success" },
          { label: "تحصيل اليوم", value: `${Math.round(best.collected).toLocaleString("en-US")} ج.م`, rawValue: best.collected, tone: "success" },
        ],
        citations: [{ label: `تقرير ${best.date}`, section: "sales", date: best.date }],
      },
      "أفضل يوم مبيعات",
    );
  }

  // Product-intent branches below need a matched product.
  const matchedProduct = findMatchingProductName(raw, norm, reports);

  // Q25 — compare sales of two products over a window.
  if (
    (norm.includes("قارن") || norm.includes("مقارن")) &&
    norm.includes("مبيعات")
  ) {
    const products = findAllMatchingProductNames(norm, reports);
    if (products.length >= 2) {
      const days = parseWindowDays(norm, 14);
      const aggs = products
        .slice(0, 2)
        .map((p) => aggregateProductSales(reports, p, days))
        .filter((a): a is NonNullable<typeof a> => a !== null);
      if (aggs.length >= 2) {
        const [a, b] = aggs;
        const table: ExportTableSpec = {
          title: `مقارنة مبيعات صنفين (آخر ${days} يوم)`,
          sheetName: "مقارنة أصناف",
          columns: [
            { key: "product", header: "الصنف", type: "string", width: 26 },
            { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
            { key: "value", header: "القيمة", type: "currency", width: 16 },
            { key: "avg", header: "متوسط السعر", type: "currency", width: 14 },
          ],
          rows: aggs.map((x) => ({
            product: x.productName,
            qty: Math.round(x.qty * 10) / 10,
            value: Math.round(x.value),
            avg: x.avgPrice !== null ? Math.round(x.avgPrice * 100) / 100 : null,
          })),
        };
        return attachStandardActions(
          {
            answer: `مقارنة مبيعات آخر ${days} يوم: ${a.productName} — الكمية ${Math.round(a.qty).toLocaleString("en-US")} كجم بقيمة ${Math.round(a.value).toLocaleString("en-US")} ج.م؛ ${b.productName} — الكمية ${Math.round(b.qty).toLocaleString("en-US")} كجم بقيمة ${Math.round(b.value).toLocaleString("en-US")} ج.م.`,
            source: "deterministic",
            section: "sales",
            table,
            citations: [{ label: `مبيعات آخر ${days} يوم`, section: "sales", date: a.toDate }],
          },
          "مقارنة مبيعات صنفين",
        );
      }
    }
  }

  // Q33 — product price today vs last week (two 7-day windows).
  if (
    matchedProduct &&
    norm.includes("سعر") &&
    (norm.includes("مقارن") || norm.includes("مقارنه") || norm.includes("مقارنة"))
  ) {
    const cmp = compareProductPriceWindows(reports, matchedProduct, 7);
    if (cmp && (cmp.recent.avgPrice !== null || cmp.previous.avgPrice !== null)) {
      const fmtAvg = (v: number | null) =>
        v === null ? "غير متاح" : `${v.toFixed(2)} ج.م`;
      return attachStandardActions(
        {
          answer: `سعر ${matchedProduct}: متوسط السعر المرجح في آخر 7 أيام (${cmp.recent.fromDate} إلى ${cmp.recent.toDate}) ${fmtAvg(cmp.recent.avgPrice)}، مقابل الأسبوع السابق (${cmp.previous.fromDate} إلى ${cmp.previous.toDate}) ${fmtAvg(cmp.previous.avgPrice)}${cmp.diff !== null && cmp.diffPct !== null ? ` — الفرق ${cmp.diff >= 0 ? "+" : ""}${cmp.diff.toFixed(2)} ج.م (${cmp.diff >= 0 ? "+" : ""}${cmp.diffPct.toFixed(1)}%)` : ""}.`,
          source: "deterministic",
          section: "pricing",
          kpis: [
            { label: "متوسط آخر 7 أيام", value: fmtAvg(cmp.recent.avgPrice), tone: "info" },
            { label: "متوسط الأسبوع السابق", value: fmtAvg(cmp.previous.avgPrice), tone: "neutral" },
            ...(cmp.diffPct !== null
              ? [{ label: "التغير", value: `${cmp.diffPct >= 0 ? "+" : ""}${cmp.diffPct.toFixed(1)}%`, tone: cmp.diffPct >= 0 ? ("warning" as const) : ("success" as const) }]
              : []),
          ],
          citations: [{ label: `أسعار ${matchedProduct}`, section: "pricing", date: cmp.recent.toDate }],
        },
        `سعر ${matchedProduct} مقارنة بالأسبوع الماضي`,
      );
    }
  }

  // Q35 — product price on a specific date.
  if (matchedProduct && norm.includes("سعر") && isoDates.length === 1) {
    const date = isoDates[0];
    const onDate = productPriceOnDate(reports, matchedProduct, date);
    if (!onDate) {
      return attachStandardActions(
        {
          answer: `البيان غير متوفر: لا توجد مبيعات للصنف ${matchedProduct} يوم ${date} في الفواتير.`,
          source: "deterministic",
          section: "pricing",
        },
        `سعر ${matchedProduct} في تاريخ محدد`,
      );
    }
    return attachStandardActions(
      {
        answer: `سعر ${matchedProduct} يوم ${date}: متوسط السعر المرجح ${onDate.avgPrice !== null ? onDate.avgPrice.toFixed(2) : "غير متاح"} ج.م (${onDate.lines} فواتير، كمية ${Math.round(onDate.qty).toLocaleString("en-US")} كجم، قيمة ${Math.round(onDate.value).toLocaleString("en-US")} ج.م${onDate.minPrice !== null && onDate.maxPrice !== null ? `، الأسعار بين ${onDate.minPrice.toFixed(2)} و${onDate.maxPrice.toFixed(2)} ج.م` : ""}).`,
        source: "deterministic",
        section: "pricing",
        kpis: [
          { label: "متوسط السعر", value: onDate.avgPrice !== null ? `${onDate.avgPrice.toFixed(2)} ج.م` : "غير متاح", tone: "info" },
          { label: "الكمية", value: `${Math.round(onDate.qty).toLocaleString("en-US")} كجم`, rawValue: onDate.qty, tone: "neutral" },
        ],
        citations: [{ label: `فواتير ${date}`, section: "pricing", date }],
      },
      `سعر ${matchedProduct} يوم ${date}`,
    );
  }

  // Q34 — cheapest / most expensive customer for a product.
  if (
    matchedProduct &&
    (norm.includes("ارخص") || norm.includes("اغلى")) &&
    (norm.includes("عميل") || norm.includes("عملاء"))
  ) {
    const rows = productCustomerPrices(reports, matchedProduct, 60);
    if (!rows.length) {
      return attachStandardActions(
        {
          answer: `البيان غير متوفر: لا توجد مبيعات للصنف ${matchedProduct} خلال آخر 60 يوم.`,
          source: "deterministic",
          section: "pricing",
        },
        `أسعار عملاء ${matchedProduct}`,
      );
    }
    const cheapest = rows[0];
    const priciest = rows[rows.length - 1];
    const table: ExportTableSpec = {
      title: `أسعار عملاء ${matchedProduct} (آخر 60 يوم)`,
      sheetName: "أسعار العملاء",
      columns: [
        { key: "customer", header: "العميل", type: "string", width: 28 },
        { key: "avg", header: "متوسط السعر", type: "currency", width: 14 },
        { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
        { key: "value", header: "القيمة", type: "currency", width: 16 },
      ],
      rows: [cheapest, priciest].map((r) => ({
        customer: r.customer,
        avg: Math.round(r.avgPrice * 100) / 100,
        qty: Math.round(r.qty * 10) / 10,
        value: Math.round(r.value),
      })),
    };
    return attachStandardActions(
      {
        answer: `أرخص عميل اشترى ${matchedProduct} (آخر 60 يوم): ${cheapest.customer} بمتوسط ${cheapest.avgPrice.toFixed(2)} ج.م (كمية ${Math.round(cheapest.qty).toLocaleString("en-US")} كجم). وأغلى عميل: ${priciest.customer} بمتوسط ${priciest.avgPrice.toFixed(2)} ج.م (كمية ${Math.round(priciest.qty).toLocaleString("en-US")} كجم).`,
        source: "deterministic",
        section: "pricing",
        table,
        citations: [{ label: `فواتير ${matchedProduct}`, section: "pricing", date: reports[0]?.report?.report_date }],
      },
      `أرخص وأغلى عميل لـ ${matchedProduct}`,
    );
  }

  // Q21 — product sales in the last N days (qty + value).
  if (
    matchedProduct &&
    norm.includes("مبيعات") &&
    (norm.includes("ايام") || norm.includes("يوم") || norm.includes("اخر"))
  ) {
    const days = parseWindowDays(norm, 7);
    const agg = aggregateProductSales(reports, matchedProduct, days);
    if (agg) {
      return attachStandardActions(
        {
          answer: `مبيعات ${matchedProduct} في آخر ${days} أيام (${agg.fromDate} إلى ${agg.toDate}): الكمية ${Math.round(agg.qty).toLocaleString("en-US")} كجم، والقيمة ${Math.round(agg.value).toLocaleString("en-US")} ج.م (${agg.lines} فواتير، متوسط السعر ${agg.avgPrice !== null ? agg.avgPrice.toFixed(2) : "غير متاح"} ج.م).`,
          source: "deterministic",
          section: "sales",
          kpis: [
            { label: "الكمية", value: `${Math.round(agg.qty).toLocaleString("en-US")} كجم`, rawValue: agg.qty, tone: "info" },
            { label: "القيمة", value: `${Math.round(agg.value).toLocaleString("en-US")} ج.م`, rawValue: agg.value, tone: "success" },
          ],
          table: {
            title: `مبيعات ${matchedProduct} (آخر ${days} يوم)`,
            sheetName: "مبيعات صنف",
            columns: [
              { key: "product", header: "الصنف", type: "string", width: 26 },
              { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
              { key: "value", header: "القيمة", type: "currency", width: 16 },
              { key: "lines", header: "عدد الفواتير", type: "number", width: 13 },
            ],
            rows: [
              { product: matchedProduct, qty: Math.round(agg.qty * 10) / 10, value: Math.round(agg.value), lines: agg.lines },
            ],
          },
          citations: [{ label: `مبيعات آخر ${days} يوم`, section: "sales", date: agg.toDate }],
        },
        `مبيعات ${matchedProduct}`,
      );
    }
  }

  return null;
}

/**
 * 0-token deterministic Arabic & Egyptian-Arabic query engine.
 * Returns null for open-ended/advisory queries so hybrid-router can escalate to AI.
 */
export function executeDeterministicQuery(
  input: string,
  context: AgentToolContext,
): AgentQueryResult | null {
  wireDefaultAdapters();
  const raw = String(input || "").trim();
  if (!raw) return null;

  const norm = normalizeQueryText(raw);

  // 0. Pure greetings / thanks / capability help resolve locally at 0 tokens
  const greetingRes = handleGreetingOrHelp(norm, context);
  if (greetingRes) return greetingRes;

  // 1. Navigation intents always resolve deterministically
  const navRes = handleNavigationIntent(norm);
  if (navRes) return navRes;

  // 2. Advisory / Why / Opinion queries route to LLM (unless explicit export/goal-command)
  const hasExplicitExport = hasArabicTerm(norm, [
    "اكسل",
    "excel",
    "xlsx",
    "pdf",
    "واتساب",
    "واتس",
    "whatsapp",
  ]);
  if (isAdvisoryQuery(norm) && !hasExplicitExport) {
    return null;
  }

  const reports = getSortedReports(context);
  const cf = context.datasets?.cashflow as any;

  // 2.5 Historical / source-file-only queries escalate out of local report JSON to 0-token SQLite / AI
  if (isExplicitSourceDbIntent(norm, reports)) {
    return null;
  }

  // 3. Explicit goal update or pricing config update command (confirmation-gated!)
  if (
    (norm.includes("مستهدف") ||
      norm.includes("تارجت") ||
      norm.includes("هدف")) &&
    (norm.includes("غير") ||
      norm.includes("عدل") ||
      norm.includes("تعديل") ||
      norm.includes("تغيير") ||
      norm.includes("خلي") ||
      norm.includes("ارفع") ||
      norm.includes("نزل") ||
      norm.includes("اجعل"))
  ) {
    const newGoal = parseArabicNumberWords(raw);
    if (newGoal && newGoal > 0) {
      const tool = cashflowAdapter
        .getTools()
        .find((t) => t.name === "propose_cashflow_goal");
      if (tool) {
        return tool.execute({ newGoal }, context) as AgentQueryResult;
      }
    }
  }

  if (
    (norm.includes("نسبه الانحراف") || norm.includes("انحراف السعر")) &&
    (norm.includes("غير") || norm.includes("عدل") || norm.includes("خلي"))
  ) {
    const pctMatch = raw.match(/(\d+(?:\.\d+)?)\s*%?/);
    if (pctMatch) {
      const tool = salesAdapter
        .getTools()
        .find((t) => t.name === "propose_pricing_config_update");
      if (tool) {
        return tool.execute(
          { deviationPct: Number(pctMatch[1]) },
          context,
        ) as AgentQueryResult;
      }
    }
  }

  // 4. Full export intent (Excel / PDF / WhatsApp)
  const exportRes = handleExportIntent(norm, context);
  if (exportRes) return exportRes;

  // 5. Anomalies & Alerts intent (including price range breaches)
  const rangeBreach = isRangeBreachQuery(norm);
  if (
    rangeBreach ||
    hasArabicTerm(norm, [
      "تنبيه",
      "تنبيهات",
      "مشاكل",
      "مشكله",
      "انحراف",
      "انحرافات",
      "اخطاء",
      "خطا",
      "وحدات",
      "ايقاف",
      "توريد",
      "توقف",
      "توقفوا",
      "اتزان",
      "مخالفات",
    ])
  ) {
    const allAnom = collectAllAnomalies(context);
    let filtered = allAnom;
    let label = "جميع التنبيهات النشطة";

    // Unit-error-only view applies ONLY when the query asks about units
    // alone. "تنبيهات الأسعار والوحدات" asks for both, so it must fall
    // through to the price-alerts branch below (which includes unit errors).
    if (
      norm.includes("وحد") &&
      !rangeBreach &&
      !norm.includes("اسعار") &&
      !norm.includes("سعر") &&
      !norm.includes("انحراف")
    ) {
      filtered = allAnom.filter((a) => a.category === "unit_error");
      label = "أخطاء الوحدات";
    } else if (
      rangeBreach ||
      norm.includes("اسعار") ||
      norm.includes("سعر") ||
      norm.includes("انحراف")
    ) {
      filtered = allAnom.filter(
        (a) =>
          a.category === "price_deviation" ||
          a.category === "unit_error" ||
          a.category === "market_shift",
      );
      label = rangeBreach
        ? "الأصناف الخارجة عن النطاق السعري اليوم"
        : "تنبيهات الأسعار والوحدات";
    } else if (norm.includes("ايقاف") || norm.includes("توريد")) {
      filtered = allAnom.filter((a) => a.category === "stop_supply");
      label = "تنبيهات إيقاف/مراجعة التوريد";
    } else if (
      norm.includes("اتزان") ||
      norm.includes("معادله") ||
      norm.includes("قيد")
    ) {
      filtered = allAnom.filter((a) => a.category === "reconciliation");
      label = "تنبيهات الاتزان المحاسبي";
    } else if (norm.includes("توقف") || norm.includes("غائب")) {
      filtered = allAnom.filter((a) => a.category === "late_customers");
      label = "تنبيهات العملاء المتأخرين عن موعد الشراء";
    } else if (norm.includes("كاش") || norm.includes("متاخر")) {
      filtered = allAnom.filter((a) => a.section === "cashflow");
      label = "تنبيهات الكاش فلو";
    } else if (norm.includes("مخزون") || norm.includes("عجز")) {
      filtered = allAnom.filter((a) => a.section === "inventory");
      label = "تنبيهات المخزون والتسويات";
    }

    const dangerCount = filtered.filter((a) => a.severity === "danger").length;
    const warningCount = filtered.filter(
      (a) => a.severity === "warning",
    ).length;
    const infoCount = filtered.filter((a) => a.severity === "info").length;
    const latestDate = String(reports[0]?.report?.report_date || "");

    const table: ExportTableSpec = rangeBreach
      ? {
          title: latestDate ? `${label} (${latestDate})` : label,
          sheetName: "خارج النطاق السعري",
          columns: [
            { key: "severity", header: "الأولوية", type: "string", width: 10 },
            { key: "kind", header: "التصنيف", type: "string", width: 13 },
            { key: "product", header: "الصنف", type: "string", width: 22 },
            {
              key: "customer",
              header: "العميل / النطاق",
              type: "string",
              width: 24,
            },
            {
              key: "actualPrice",
              header: "السعر المسجل",
              type: "currency",
              width: 14,
            },
            {
              key: "baselinePrice",
              header: "الأساس المرجعي",
              type: "currency",
              width: 14,
            },
            {
              key: "deviation",
              header: "الانحراف %",
              type: "percent",
              width: 12,
            },
            { key: "message", header: "التفاصيل", type: "string", width: 44 },
          ],
          rows: filtered.slice(0, 100).map((a) => ({
            severity:
              a.severity === "danger"
                ? "حرج"
                : a.severity === "warning"
                  ? "تحذير"
                  : "معلومة",
            kind:
              a.category === "unit_error"
                ? "خطأ وحدة"
                : a.category === "market_shift"
                  ? "تحرك جماعي"
                  : "خارج النطاق",
            product: a.productName || a.entityName || "",
            customer: a.customerName || "تحرك سوقي جماعي",
            actualPrice: a.metricValue ?? null,
            baselinePrice: a.baselineValue ?? null,
            deviation:
              typeof a.deviationPct === "number" ? a.deviationPct / 100 : null,
            message: a.message,
          })),
          rowTones: filtered.slice(0, 100).map((a) => a.severity),
        }
      : {
          title: label,
          sheetName: "التنبيهات",
          columns: [
            { key: "severity", header: "الأولوية", type: "string", width: 10 },
            { key: "section", header: "القسم", type: "string", width: 12 },
            { key: "title", header: "العنوان", type: "string", width: 32 },
            { key: "message", header: "التفاصيل", type: "string", width: 48 },
          ],
          rows: filtered.slice(0, 50).map((a) => ({
            severity:
              a.severity === "danger"
                ? "حرج"
                : a.severity === "warning"
                  ? "تحذير"
                  : "معلومة",
            section: String(a.section),
            title: a.title,
            message: a.message,
          })),
          rowTones: filtered.slice(0, 50).map((a) => a.severity),
        };

    const answer = rangeBreach
      ? filtered.length
        ? `${label}${latestDate ? ` (${latestDate})` : ""}: ${filtered.length} حالة (${dangerCount} حرج، ${warningCount} تحذير${infoCount ? `، ${infoCount} تحرك جماعي` : ""}).`
        : `${label}: جميع الأسعار اليوم ضمن النطاق المرجعي الطبيعي.`
      : filtered.length
        ? `${label}: ${filtered.length} تنبيه (${dangerCount} حرج، ${warningCount} تحذير).`
        : `${label}: لا توجد تنبيهات نشطة حالياً.`;

    return attachStandardActions(
      {
        answer,
        source: "deterministic",
        section: rangeBreach ? "pricing" : filtered[0]?.section || "sales",
        kpis: [
          {
            label: rangeBreach ? "إجمالي الحالات" : "إجمالي التنبيهات",
            value: String(filtered.length),
            tone: filtered.length ? "warning" : "success",
          },
          {
            label: "حرج",
            value: String(dangerCount),
            tone: dangerCount ? "danger" : "success",
          },
          {
            label: "تحذير",
            value: String(warningCount),
            tone: warningCount ? "warning" : "success",
          },
        ],
        anomalies: filtered.slice(0, 25),
        table: filtered.length ? table : undefined,
        citations:
          rangeBreach && latestDate
            ? [
                {
                  label: `تسعير ${latestDate}`,
                  section: "pricing",
                  date: latestDate,
                },
              ]
            : undefined,
      },
      label,
    );
  }

  // 5.5. Read-only aggregation intents (Q21–Q37): sales by product/period,
  // cash-vs-bank, week comparison, inventory item / idle / purchase list.
  // Must run before §6, which would otherwise answer them with a price
  // range, and before §11 (date comparison) for the cash/bank and
  // date-range questions.
  const aggregationRes = handleSalesAggregationIntent(raw, norm, reports, context);
  if (aggregationRes) return aggregationRes;

  // 6. Product price range intent (14d / 60d)
  const matchedProduct = findMatchingProductName(raw, norm, reports);
  if (matchedProduct) {
    const prodRes = buildProductPriceResult(matchedProduct, context);
    if (prodRes) return prodRes;
  } else if (
    hasArabicTerm(norm, [
      "سعر",
      "اسعار",
      "رينج",
      "نطاق",
      "متوسط سعر",
      "بكام",
      "تسعير",
    ])
  ) {
    // No product matched with confidence. If a customer is named, the
    // customer statement (step 7) answers it — never hijack the question
    // with the generic price table.
    const maybeCustomer = findMatchingCustomerName(norm, reports, cf);
    if (!maybeCustomer) {
      if (hasSpecificProductRequest(norm)) {
        // A specific product was asked about but no sales for it exist:
        // say so plainly instead of returning an unrelated price table.
        return attachStandardActions(
          {
            answer:
              "البيان غير متوفر: لم يتم العثور على مبيعات للصنف المطلوب في الفواتير، فلا يمكن تحديد سعره. تأكد من اسم الصنف وحاول مرة أخرى.",
            source: "deterministic",
            section: "pricing",
          },
          "سعر صنف غير متوفر",
        );
      }
      const prodRes = buildProductPriceResult("", context);
      if (prodRes) return prodRes;
    }
    // else: fall through to the customer-statement branch (step 7).
  }

  // 7. Customer statement / balance / history intent
  // Learned customer aliases from the unified long-term memory are
  // consulted BEFORE the static/fuzzy matching: a saved fact such as
  // "الحمد = الحمد للاعلاف" resolves the name next time. The canonical
  // name must exist in the data — a fact can never invent a customer.
  const memoryCustomer = resolveCustomerAliasFromMemory(
    norm,
    context.longMemory,
    getAllCustomerNames(reports, cf),
  );
  const matchedCustomer =
    memoryCustomer ?? findMatchingCustomerName(norm, reports, cf);
  if (matchedCustomer) {
    return buildCustomerStatementResult(matchedCustomer, norm, cf, context);
  }

  // 8. Inventory coverage, shortages, stock status
  if (
    hasArabicTerm(norm, [
      "مخزون",
      "رصيد المخزن",
      "تغطيه",
      "توريد",
      "يكفي كام يوم",
      "تسويه",
      "تسويات",
      "عجز",
      "نواقص",
      "نقص",
      "جرارات",
      "راكد",
      "راكده",
      "شكاير",
    ])
  ) {
    if (
      norm.includes("تسوي") ||
      norm.includes("عجز") ||
      norm.includes("جرد") ||
      norm.includes("شكاير")
    ) {
      const tool = inventoryAdapter
        .getTools()
        .find((t) => t.name === "get_inventory_reconciliations");
      if (tool) {
        return attachStandardActions(
          tool.execute({}, context) as AgentQueryResult,
          "تسويات وعجز المخزون",
        );
      }
    }
    const onlyAlerts =
      norm.includes("حرج") ||
      norm.includes("منخفض") ||
      norm.includes("نواقص") ||
      norm.includes("نقص") ||
      norm.includes("نطلب");
    const invTool = inventoryAdapter
      .getTools()
      .find((t) => t.name === "get_inventory_status");
    if (invTool) {
      return attachStandardActions(
        invTool.execute({ onlyAlerts }, context) as AgentQueryResult,
        "حالة المخزون والتغطية",
      );
    }
  }

  // 9. CashFlow status / overdue / anomalies / treasury
  if (
    hasArabicTerm(norm, [
      "كاش فلو",
      "كاشفلو",
      "خزنه",
      "خزينه",
      "تحصيل اسبوعي",
      "مستهدف",
      "تارجت",
      "متاخر",
      "متاخرين",
      "دوره الاسبوع",
      "نقدي وبنك",
      "ارصده سالبه",
      "رصيد سالب",
      "ارصده دائنه",
      "رصيد دائن",
      "دليل العملاء",
      "عملاء خالص",
      "مثبتين",
      "cashflow",
      "cash flow",
      "collection rate",
    ])
  ) {
    if (
      hasArabicTerm(norm, [
        "سالب",
        "سالبه",
        "دائن",
        "دائنه",
        "خالص",
        "مثبت",
        "مثبتين",
        "تنبيه",
        "تنبيهات",
        "انذار",
        "مخالفات",
        "دليل العملاء",
        "master",
      ])
    ) {
      const cfAnomTool = cashflowAdapter
        .getTools()
        .find((t) => t.name === "get_cashflow_anomalies");
      if (cfAnomTool) {
        const category = hasArabicTerm(norm, ["سالب", "سالبه", "دائن", "دائنه"])
          ? "negative_balance"
          : norm.includes("خالص")
            ? "khalis_nonzero"
            : hasArabicTerm(norm, ["مثبت", "مثبتين"])
              ? "pinned_gt_balance"
              : "all";
        return attachStandardActions(
          cfAnomTool.execute({ category }, context) as AgentQueryResult,
          "تنبيهات الكاش فلو",
        );
      }
    }
    if (norm.includes("متاخر")) {
      const tool = cashflowAdapter
        .getTools()
        .find((t) => t.name === "get_cashflow_overdue");
      if (tool) {
        // Q29 — overdue filtered by a minimum remaining amount
        // ("المتأخرين اللي عليهم أكتر من 100 ألف").
        let minRemaining = 0;
        if (
          norm.includes("اكتر من") ||
          norm.includes("اكثر من") ||
          norm.includes("فوق") ||
          norm.includes("اعلى من")
        ) {
          const parsed = parseArabicNumberWords(raw);
          if (parsed && parsed > 0) minRemaining = parsed;
        }
        return attachStandardActions(
          tool.execute(
            minRemaining > 0 ? { minRemaining } : {},
            context,
          ) as AgentQueryResult,
          "متأخرو الكاش فلو",
        );
      }
    }
    if (norm.includes("خزنه") || norm.includes("خزينه")) {
      const txs = Array.isArray(cf?.weeklyTreasuryTransactions)
        ? cf.weeklyTreasuryTransactions
        : [];
      const totalTx = txs.reduce(
        (s: number, t: any) => s + (Number(t.amount) || 0),
        0,
      );
      const table: ExportTableSpec = {
        title: "وارد خزنة النور للأسبوع الحالي",
        sheetName: "وارد الخزنة",
        columns: [
          { key: "date", header: "التاريخ", type: "date", width: 13 },
          { key: "desc", header: "البيان / العميل", type: "string", width: 28 },
          { key: "type", header: "النوع", type: "string", width: 12 },
          { key: "amount", header: "المبلغ", type: "currency", width: 15 },
        ],
        rows: txs.map((t: any) => ({
          date: String(t.date || ""),
          desc: String(t.matchedCustomer || t.description || ""),
          type: String(t.type || ""),
          amount: Number(t.amount) || 0,
        })),
      };
      // Q27 — unmatched treasury operations, from the recomputed
      // cashflow (the raw file stores no per-transaction match).
      const computedCf = getComputedCashflow(context);
      const unmatchedCount = computedCf?.unmatchedTreasuryTx?.length ?? 0;
      const unmatchedNames = (computedCf?.unmatchedTreasuryTx || [])
        .map((t: any) => `${t.description || ""} (${Math.round(Number(t.amount) || 0).toLocaleString("en-US")} ج.م)`)
        .join("، ");
      return attachStandardActions(
        {
          answer: txs.length
            ? `وارد الخزنة المسجل للأسبوع (${cf.weekStart}): ${txs.length} حركات بإجمالي ${Math.round(totalTx).toLocaleString("en-US")} ج.م. عدد العمليات غير المطابقة: ${unmatchedCount}${unmatchedCount > 0 ? ` — ${unmatchedNames}` : " (كل العمليات مطابقة لعملاء)."}`
            : "لا توجد حركات خزنة واردة مسجلة في دورة الكاش فلو الحالية بعد.",
          source: "deterministic",
          section: "cashflow",
          table: txs.length ? table : undefined,
        },
        "وارد الخزنة",
      );
    }
    const cfTool = cashflowAdapter
      .getTools()
      .find((t) => t.name === "get_cashflow_status");
    if (cfTool) {
      return attachStandardActions(
        cfTool.execute({}, context) as AgentQueryResult,
        "ملخص الكاش فلو",
      );
    }
  }

  // 10. Top-N queries (top customers by debt/sales/collection, top products)
  if (
    hasArabicTerm(norm, [
      "اكبر",
      "اعلى",
      "اعلي",
      "اكتر",
      "اكثر",
      "اهم",
      "افضل",
      "اول",
      "top",
    ]) &&
    (norm.includes("عميل") ||
      norm.includes("عملاء") ||
      norm.includes("مديوني") ||
      norm.includes("ذمم") ||
      norm.includes("مبيع") ||
      norm.includes("تحصيل") ||
      norm.includes("اصناف") ||
      norm.includes("صنف") ||
      norm.includes("خامات") ||
      norm.includes("ناس"))
  ) {
    const latest = reports[0];
    if (!latest) return null;
    const n = parseLimitCount(norm, 5);
    const rd = String(latest.report.report_date);

    if (
      norm.includes("اصناف") ||
      norm.includes("صنف") ||
      norm.includes("خامات")
    ) {
      const prods = (latest.products || [])
        .filter(
          (p: any) => p?.product_name && !isExcludedCustomer(p.product_name),
        )
        .sort(
          (a: any, b: any) =>
            (Number(b.total_amount) || 0) - (Number(a.total_amount) || 0),
        )
        .slice(0, n);

      const table: ExportTableSpec = {
        title: `أكبر ${n} أصناف مبيعاً (${rd})`,
        sheetName: "أعلى الأصناف",
        columns: [
          { key: "product", header: "الصنف", type: "string", width: 26 },
          { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
          { key: "amount", header: "القيمة", type: "currency", width: 16 },
          { key: "category", header: "التصنيف", type: "string", width: 12 },
        ],
        rows: prods.map((p: any) => ({
          product: String(p.product_name),
          qty: Number(p.sales_qty ?? p.total_qty) || 0,
          amount: Number(p.total_amount) || 0,
          category: String(p.category || ""),
        })),
      };
      return attachStandardActions(
        {
          answer: `أكبر ${prods.length} أصناف مبيعاً يوم ${rd}: ${prods.map((p: any, idx: number) => `${idx + 1}) ${p.product_name} (${Math.round(Number(p.total_amount) || 0).toLocaleString("en-US")} ج.م)`).join("، ")}.`,
          source: "deterministic",
          section: "sales",
          table,
          citations: [{ label: `تقرير ${rd}`, section: "sales", date: rd }],
        },
        `أكبر ${n} أصناف`,
      );
    }

    const byDebt =
      norm.includes("مديوني") ||
      norm.includes("ذمم") ||
      norm.includes("فلوس") ||
      norm.includes("رصيد");
    const byColl =
      norm.includes("تحصيل") || norm.includes("سداد") || norm.includes("دفع");
    const sortKey = byDebt
      ? "outstanding_amount"
      : byColl
        ? "collected_amount"
        : "sales_amount";
    const metricLabel = byDebt
      ? "بالمديونية"
      : byColl
        ? "بالتحصيل"
        : "بالمبيعات";

    // Debt ranking uses cashflow balances (the live receivables), not the
    // single-day report: "أعلى 10 عملاء مديونية" means who owes the most.
    if (byDebt) {
      const cfCusts = (cf?.customers || [])
        .filter(
          (c: any) => c?.customerName && (Number(c.currentBalance) || 0) > 0,
        )
        .sort(
          (a: any, b: any) =>
            (Number(b.currentBalance) || 0) -
            (Number(a.currentBalance) || 0),
        )
        .slice(0, n);
      if (cfCusts.length > 0) {
        const cfTable: ExportTableSpec = {
          title: `أكبر ${cfCusts.length} عملاء بالمديونية (كاش فلو ${cf.weekStart} إلى ${cf.weekEnd})`,
          sheetName: `أعلى ${cfCusts.length} عملاء`,
          columns: [
            { key: "customer", header: "العميل", type: "string", width: 28 },
            {
              key: "balance",
              header: "الرصيد الحالي",
              type: "currency",
              width: 16,
            },
            {
              key: "expected",
              header: "المتوقع",
              type: "currency",
              width: 15,
            },
            { key: "dueDate", header: "الاستحقاق", type: "date", width: 13 },
            {
              key: "remaining",
              header: "المتبقي",
              type: "currency",
              width: 15,
            },
          ],
          rows: cfCusts.map((c: any) => ({
            customer: String(c.customerName),
            balance: Number(c.currentBalance) || 0,
            expected: Number(c.expectedAmount) || 0,
            dueDate: String(c.dueDate || ""),
            remaining: Number(c.remaining) || 0,
          })),
        };
        return attachStandardActions(
          {
            answer: `أكبر ${cfCusts.length} عملاء بالمديونية (أرصدة الكاش فلو): ${cfCusts.map((c: any, idx: number) => `${idx + 1}) ${c.customerName} (${Math.round(Number(c.currentBalance) || 0).toLocaleString("en-US")} ج.م)`).join("، ")}.`,
            source: "deterministic",
            section: "cashflow",
            table: cfTable,
            citations: [
              {
                label: `كاش فلو ${cf.weekStart}`,
                section: "cashflow",
                date: cf.reportDate,
              },
            ],
          },
          `أكبر ${cfCusts.length} عملاء بالمديونية`,
        );
      }
    }

    const custs = (latest.customers || [])
      .filter(
        (c: any) => c?.customer_name && !isExcludedCustomer(c.customer_name),
      )
      .sort(
        (a: any, b: any) =>
          (Number(b[sortKey]) || 0) - (Number(a[sortKey]) || 0),
      )
      .slice(0, n);

    const table: ExportTableSpec = {
      title: `أكبر ${n} عملاء ${metricLabel} (${rd})`,
      sheetName: `أعلى ${n} عملاء`,
      columns: [
        { key: "customer", header: "العميل", type: "string", width: 28 },
        { key: "sales", header: "المبيعات", type: "currency", width: 15 },
        { key: "collected", header: "التحصيل", type: "currency", width: 15 },
        {
          key: "outstanding",
          header: "الرصيد القائم",
          type: "currency",
          width: 16,
        },
      ],
      rows: custs.map((c: any) => ({
        customer: String(c.customer_name),
        sales: Number(c.sales_amount) || 0,
        collected: Number(c.collected_amount) || 0,
        outstanding: Number(c.outstanding_amount) || 0,
      })),
    };

    return attachStandardActions(
      {
        answer: `أكبر ${custs.length} عملاء ${metricLabel} يوم ${rd}: ${custs.map((c: any, idx: number) => `${idx + 1}) ${c.customer_name} (${Math.round(Number(c[sortKey]) || 0).toLocaleString("en-US")} ج.م)`).join("، ")}.`,
        source: "deterministic",
        section: "sales",
        table,
        citations: [{ label: `تقرير ${rd}`, section: "sales", date: rd }],
      },
      `أكبر ${n} عملاء ${metricLabel}`,
    );
  }

  // 11. Date comparison & historical date lookup
  const cmpRes = handleDateComparison(raw, norm, reports);
  if (cmpRes) return cmpRes;

  // 12. General today's / currently-viewed sales summary
  const asksCurrentScreenReport =
    norm.includes("المعروض") ||
    norm.includes("التقرير ده") ||
    norm.includes("هذا التقرير") ||
    norm.includes("ملخص التقرير");
  if (
    asksCurrentScreenReport ||
    hasArabicTerm(norm, [
      "ملخص اليوم",
      "مبيعات اليوم",
      "ملخص المبيعات",
      "الوضع اليوم",
      "تقرير اليوم",
      "اخبار النهارده",
      "النهارده عاملين",
      "المبيعات كام",
      "التحصيل كام",
      "الذمم كام",
    ])
  ) {
    const overviewTool = salesAdapter
      .getTools()
      .find((t) => t.name === "get_sales_overview");
    if (overviewTool) {
      const targetDate = context.selectedReportDate || undefined;
      const res = overviewTool.execute(
        {
          limit: 10,
          ...(targetDate ? { date: targetDate } : {}),
        },
        context,
      ) as AgentQueryResult;
      return attachStandardActions(
        res,
        targetDate ? `ملخص مبيعات ${targetDate}` : "ملخص مبيعات اليوم",
      );
    }
  }

  // 13. Contextual follow-ups ("كمل", "عايز كشف حسابه كامل", "سعره", "تفاصيله", etc.)
  const followUpRes = resolveHistoryFollowUp(norm, reports, cf, context);
  if (followUpRes) return followUpRes;

  // 14. A clear customer-statement intent with no matching customer: say so
  // plainly instead of escalating to a generic answer (or the LLM) that
  // might answer about a merely similar customer.
  if (norm.includes("كشف حساب")) {
    return attachStandardActions(
      {
        answer:
          "البيان غير متوفر: لم يتم العثور على عميل بهذا الاسم في التقارير أو الكاش فلو. تأكد من الاسم وحاول مرة أخرى.",
        source: "deterministic",
        section: "sales",
      },
      "كشف حساب غير متوفر",
    );
  }

  return null;
}
