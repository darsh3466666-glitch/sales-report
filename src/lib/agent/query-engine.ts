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






function findMatchingCustomerName(
  queryNorm: string,
  reports: any[],
  cashflow: any,
): string | null {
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
    norm.includes("امبارح") ||
    norm.includes("امس") ||
    norm.includes("الاسبوع") ||
    norm.includes("الشهر") ||
    isoDates.length >= 1;

  if (!asksComparison) return null;
  // Don't hijack customer-specific or inventory-specific queries that merely say "امبارح"
  if (
    norm.includes("مخزون") ||
    norm.includes("كاش فلو") ||
    norm.includes("اسعار")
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
      filtered = allAnom.filter((a) => a.category === "vip_churn");
      label = "تنبيهات توقف كبار العملاء";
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
  const matchedCustomer = findMatchingCustomerName(norm, reports, cf);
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

  // 9. CashFlow status / overdue / treasury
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
      "cashflow",
      "cash flow",
      "collection rate",
    ])
  ) {
    if (norm.includes("متاخر")) {
      const tool = cashflowAdapter
        .getTools()
        .find((t) => t.name === "get_cashflow_overdue");
      if (tool) {
        return attachStandardActions(
          tool.execute({}, context) as AgentQueryResult,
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
      return attachStandardActions(
        {
          answer: txs.length
            ? `وارد الخزنة المسجل للأسبوع (${cf.weekStart}): ${txs.length} حركات بإجمالي ${Math.round(totalTx).toLocaleString("en-US")} ج.م.`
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
