import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AgentQueryResult,
  type AgentToolContext,
  type AgentToolDefinition,
  type CompactContextDigest,
  type ExportTableSpec,
  type SectionAdapter,
} from "../types";
import {
  computeProductPriceBaselines,
  getCustomerLookupKeys,
  normalizeArabicName,
  scanSalesPricingAndCreditAnomalies,
} from "../anomaly-engine";
import { resolveCustomerIdentity } from "@/lib/treasury-matching";
import { isExcludedCustomer } from "@/lib/excel-parser";
import {
  mapToTargetPricingProduct,
  normalizeRawProductName,
} from "@/components/dashboard/daily-pricing/pricing-types";

function getSalesReports(context: AgentToolContext): any[] {
  const raw = context.datasets?.sales;
  if (!Array.isArray(raw)) return [];
  return [...raw]
    .filter((r) => r?.report?.report_date)
    .sort((a, b) =>
      String(b.report.report_date).localeCompare(String(a.report.report_date)),
    );
}

function findReportByDate(reports: any[], date?: string): any {
  if (!reports.length) return null;
  if (!date) return reports[0];
  const exact = reports.find((r) => r.report?.report_date === date);
  if (exact) return exact;
  return reports[0];
}

function matchCustomerInReport(customers: any[], query: string): any | null {
  if (!query || !Array.isArray(customers)) return null;
  const queryKeys = getCustomerLookupKeys(query);
  let best: any = null;
  let bestScore = 0;

  for (const c of customers) {
    const name = String(c?.customer_name || "");
    if (!name || isExcludedCustomer(name)) continue;
    const cKeys = getCustomerLookupKeys(name);
    for (const qk of queryKeys) {
      for (const ck of cKeys) {
        if (qk === ck) return c;
        if (ck.includes(qk) && qk.length >= 3) {
          const score = qk.length / ck.length;
          if (score > bestScore) {
            bestScore = score;
            best = c;
          }
        }
      }
    }
  }
  return best;
}

export function buildSalesDigest(
  context: AgentToolContext,
): CompactContextDigest["sales"] | null {
  const reports = getSalesReports(context);
  if (reports.length === 0) return null;
  const latest = reports[0];
  const r = latest.report || {};

  const topDebtors = (latest.customers || [])
    .filter(
      (c: any) => c?.customer_name && !isExcludedCustomer(c.customer_name),
    )
    .filter((c: any) => (Number(c.outstanding_amount) || 0) > 0)
    .sort(
      (a: any, b: any) =>
        (Number(b.outstanding_amount) || 0) -
        (Number(a.outstanding_amount) || 0),
    )
    .slice(0, 8)
    .map((c: any) => ({
      name: String(c.customer_name),
      outstanding: Math.round((Number(c.outstanding_amount) || 0) * 100) / 100,
      sales: Math.round((Number(c.sales_amount) || 0) * 100) / 100,
      collected: Math.round((Number(c.collected_amount) || 0) * 100) / 100,
    }));

  const topProducts = (latest.products || [])
    .filter((p: any) => p?.product_name && !isExcludedCustomer(p.product_name))
    .sort(
      (a: any, b: any) =>
        (Number(b.total_amount) || 0) - (Number(a.total_amount) || 0),
    )
    .slice(0, 8)
    .map((p: any) => ({
      name: String(p.product_name),
      qty: Math.round((Number(p.sales_qty ?? p.total_qty) || 0) * 100) / 100,
      amount: Math.round((Number(p.total_amount) || 0) * 100) / 100,
    }));

  return {
    reportDate: String(r.report_date || ""),
    totalSales: Number(r.total_sales) || 0,
    totalCollected: Number(r.total_collected) || 0,
    totalReceivables: Number(r.total_receivables) || 0,
    collectionRate: Number(r.collection_rate) || 0,
    customerCount: Number(r.customer_count) || 0,
    invoiceCount:
      Number(r.invoice_count) ||
      (Array.isArray(latest.invoices) ? latest.invoices.length : 0),
    totalQty: Number(r.total_qty) || 0,
    rawQty: Number(r.raw_material_qty) || 0,
    feedQty: Number(r.feed_qty) || 0,
    reportCount112d: reports.length,
    topDebtors,
    topProducts,
  };
}

const getSalesOverviewTool: AgentToolDefinition = {
  name: "get_sales_overview",
  section: "sales",
  description:
    "إرجاع ملخص المبيعات والتحصيل والذمم والكميات لتقرير يوم محدد (أو أحدث تقرير) مع جدول أعلى العملاء.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      date: {
        type: "string",
        description:
          "تاريخ التقرير بصيغة YYYY-MM-DD (اختياري، الافتراضي أحدث يوم).",
      },
      limit: {
        type: "integer",
        description: "عدد العملاء في الجدول (الافتراضي 10).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    if (!reports.length) {
      return {
        answer: "البيان غير متوفر: لا توجد تقارير مبيعات محملة حالياً.",
        source: "deterministic",
        section: "sales",
      };
    }

    const reqDate =
      typeof args.date === "string" ? args.date.trim() : undefined;
    const rep = findReportByDate(reports, reqDate);
    if (reqDate && rep.report?.report_date !== reqDate) {
      return {
        answer: `البيان غير متوفر لتاريخ ${reqDate}. أحدث تقرير متاح هو ${rep.report?.report_date}.`,
        source: "deterministic",
        section: "sales",
      };
    }

    const r = rep.report || {};
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 10));
    const customers = (rep.customers || [])
      .filter(
        (c: any) => c?.customer_name && !isExcludedCustomer(c.customer_name),
      )
      .sort(
        (a: any, b: any) =>
          (Number(b.sales_amount) || 0) - (Number(a.sales_amount) || 0),
      )
      .slice(0, limit);

    const table: ExportTableSpec = {
      title: `ملخص مبيعات يوم ${r.report_date}`,
      subtitle: `إجمالي المبيعات ${Math.round(Number(r.total_sales) || 0).toLocaleString("en-US")} ج.م`,
      sheetName: "ملخص المبيعات",
      columns: [
        { key: "customer", header: "العميل", type: "string", width: 28 },
        { key: "sales", header: "المبيعات", type: "currency", width: 16 },
        { key: "collected", header: "التحصيل", type: "currency", width: 16 },
        {
          key: "outstanding",
          header: "الرصيد المتبقي",
          type: "currency",
          width: 18,
        },
        { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
      ],
      rows: customers.map((c: any) => ({
        customer: String(c.customer_name),
        sales: Number(c.sales_amount) || 0,
        collected: Number(c.collected_amount) || 0,
        outstanding: Number(c.outstanding_amount) || 0,
        qty: Number(c.total_qty) || 0,
      })),
      totalsRow: {
        customer: "الإجمالي",
        sales: Number(r.total_sales) || 0,
        collected: Number(r.total_collected) || 0,
        outstanding: Number(r.total_receivables) || 0,
        qty: Number(r.total_qty) || 0,
      },
    };

    const ratePct = ((Number(r.collection_rate) || 0) * 100).toFixed(1);
    const invCount =
      Number(r.invoice_count) ||
      (Array.isArray(rep.invoices) ? rep.invoices.length : 0);
    const custCount = Number(r.customer_count) || 0;
    const avgInv =
      Number(r.average_invoice) ||
      (invCount > 0 ? (Number(r.total_sales) || 0) / invCount : 0);
    return {
      answer: `تقرير مبيعات ${r.report_date}: المبيعات ${Math.round(Number(r.total_sales) || 0).toLocaleString("en-US")} ج.م، عدد الفواتير ${invCount} فاتورة (متوسط الفاتورة ${Math.round(avgInv).toLocaleString("en-US")} ج.م) لعدد ${custCount} عميل، التحصيل ${Math.round(Number(r.total_collected) || 0).toLocaleString("en-US")} ج.م (${ratePct}%)، مقبوضات الخزنة ${Math.round(Number(r.total_receipts_qabd ?? r.total_collected) || 0).toLocaleString("en-US")} ج.م، إجمالي الذمم ${Math.round(Number(r.total_receivables) || 0).toLocaleString("en-US")} ج.م، الكمية ${Math.round(Number(r.total_qty) || 0).toLocaleString("en-US")} كجم.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: "إجمالي المبيعات",
          value: `${Math.round(Number(r.total_sales) || 0).toLocaleString("en-US")} ج.م`,
          rawValue: Number(r.total_sales) || 0,
          tone: "neutral",
        },
        {
          label: "عدد الفواتير",
          value: `${invCount} فاتورة`,
          rawValue: invCount,
          tone: "info",
        },
        {
          label: "نسبة التحصيل",
          value: `${ratePct}%`,
          rawValue: Number(r.collection_rate) || 0,
          tone: (Number(r.collection_rate) || 0) >= 0.6 ? "success" : "warning",
        },
        {
          label: "إجمالي الذمم",
          value: `${Math.round(Number(r.total_receivables) || 0).toLocaleString("en-US")} ج.م`,
          rawValue: Number(r.total_receivables) || 0,
          tone: "info",
        },
      ],
      table,
      citations: [
        {
          label: `تقرير ${r.report_date}`,
          section: "sales",
          date: r.report_date,
        },
      ],
      actions: [
        {
          type: "navigate",
          label: "فتح لوحة المبيعات",
          to: "/dashboard",
          search: r.id ? { reportId: String(r.id) } : undefined,
        },
      ],
    };
  },
};

const getCustomerStatementTool: AgentToolDefinition = {
  name: "get_customer_statement",
  section: "sales",
  description:
    "الاستعلام عن كشف حساب عميل ومشترياته وأسعاره وآخر رصيد له عبر التقارير المتاحة.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      customerName: {
        type: "string",
        description: "اسم العميل أو جزء منه.",
      },
      days: {
        type: "integer",
        description: "عدد أيام السجل (الافتراضي 30).",
      },
    },
    required: ["customerName"],
  },
  execute(args, context): AgentQueryResult {
    const query = String(args.customerName || "").trim();
    const reports = getSalesReports(context);
    if (!query || !reports.length) {
      return {
        answer: "البيان غير متوفر: يرجى تحديد اسم عميل صحيح.",
        source: "deterministic",
        section: "sales",
      };
    }

    const maxDays = Math.max(1, Math.min(120, Number(args.days) || 30));
    const historyRows: Array<{
      date: string;
      customerName: string;
      prev: number;
      sales: number;
      collected: number;
      outstanding: number;
      qty: number;
    }> = [];
    const productLines: Array<{
      date: string;
      product: string;
      qty: number;
      unitPrice: number;
      total: number;
    }> = [];

    let matchedCanonicalName = "";
    const latestMs = Date.parse(reports[0].report.report_date);

    for (const rep of reports) {
      const rd = String(rep.report?.report_date || "");
      const age = Math.round((latestMs - Date.parse(rd)) / 86_400_000);
      if (age > maxDays) continue;

      const cust = matchCustomerInReport(rep.customers || [], query);
      if (cust) {
        if (!matchedCanonicalName)
          matchedCanonicalName = resolveCustomerIdentity(String(cust.customer_name));
        historyRows.push({
          date: rd,
          customerName: resolveCustomerIdentity(String(cust.customer_name)),
          prev: Number(cust.prev_balance) || 0,
          sales: Number(cust.sales_amount) || 0,
          collected: Number(cust.collected_amount) || 0,
          outstanding: Number(cust.outstanding_amount) || 0,
          qty: Number(cust.total_qty) || 0,
        });
      }

      const targetKeys = getCustomerLookupKeys(matchedCanonicalName || query);
      for (const cp of rep.customerProducts || []) {
        if (!cp?.customer_name || !cp?.product_name) continue;
        if (isExcludedCustomer(cp.product_name)) continue;
        const cpKeys = getCustomerLookupKeys(cp.customer_name);
        const hit = cpKeys.some((ck) =>
          targetKeys.some(
            (qk) => ck === qk || (qk.length >= 4 && ck.includes(qk)),
          ),
        );
        if (hit) {
          const q = Number(cp.quantity) || 0;
          const t = Number(cp.total_amount) || 0;
          const up =
            cp.unit_price !== undefined &&
            cp.unit_price !== null &&
            Number(cp.unit_price) > 0
              ? Number(cp.unit_price)
              : q > 0
                ? t / q
                : 0;
          productLines.push({
            date: rd,
            product: String(cp.product_name),
            qty: q,
            unitPrice: Math.round(up * 100) / 100,
            total: t,
          });
        }
      }
    }

    if (historyRows.length === 0 && productLines.length === 0) {
      return {
        answer: `البيان غير متوفر: لم يتم العثور على حركات للعميل "${query}" خلال آخر ${maxDays} يوم.`,
        source: "deterministic",
        section: "sales",
      };
    }

    const latestRow = historyRows[0];
    const totalSales = historyRows.reduce((s, r) => s + r.sales, 0);
    const totalCollected = historyRows.reduce((s, r) => s + r.collected, 0);

    const table: ExportTableSpec = {
      title: `كشف حركات العميل: ${matchedCanonicalName || query}`,
      subtitle: `آخر ${maxDays} يوم (${historyRows.length} يوم نشاط)`,
      sheetName: "كشف حساب عميل",
      columns: [
        { key: "date", header: "التاريخ", type: "date", width: 13 },
        { key: "prev", header: "رصيد سابق", type: "currency", width: 15 },
        { key: "sales", header: "المبيعات", type: "currency", width: 15 },
        { key: "collected", header: "التحصيل", type: "currency", width: 15 },
        {
          key: "outstanding",
          header: "الرصيد الختامي",
          type: "currency",
          width: 16,
        },
        { key: "qty", header: "الكمية (كجم)", type: "number", width: 13 },
      ],
      rows: historyRows.map((r) => ({
        date: r.date,
        prev: r.prev,
        sales: r.sales,
        collected: r.collected,
        outstanding: r.outstanding,
        qty: r.qty,
      })),
    };

    return {
      answer: `كشف حساب ${matchedCanonicalName || query} (آخر ${maxDays} يوم): آخر رصيد متبقٍ ${Math.round(latestRow?.outstanding ?? 0).toLocaleString("en-US")} ج.م (بتاريخ ${latestRow?.date || "غير محدد"})، إجمالي مبيعات الفترة ${Math.round(totalSales).toLocaleString("en-US")} ج.م، إجمالي التحصيل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م، عدد بنود الأصناف ${productLines.length}.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: "آخر رصيد متبقٍ",
          value: `${Math.round(latestRow?.outstanding ?? 0).toLocaleString("en-US")} ج.م`,
          rawValue: latestRow?.outstanding ?? 0,
          tone: (latestRow?.outstanding ?? 0) > 100_000 ? "warning" : "neutral",
        },
        {
          label: `مبيعات (${maxDays} يوم)`,
          value: `${Math.round(totalSales).toLocaleString("en-US")} ج.م`,
          rawValue: totalSales,
          tone: "info",
        },
        {
          label: `تحصيل (${maxDays} يوم)`,
          value: `${Math.round(totalCollected).toLocaleString("en-US")} ج.م`,
          rawValue: totalCollected,
          tone: "success",
        },
      ],
      table,
      citations: [
        {
          label: `${matchedCanonicalName || query} (${latestRow?.date || ""})`,
          section: "sales",
          date: latestRow?.date,
        },
      ],
    };
  },
};

const getProductPriceRangeTool: AgentToolDefinition = {
  name: "get_product_price_range",
  section: "pricing",
  description:
    "حساب النطاقات السعرية (14 يوم و60 يوم) لمنتج محدد أو لكل الأصناف مع فصل الجملة (>=1000 كجم) والقطاعي (<1000 كجم) واستبعاد أخطاء الوحدات.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      productName: {
        type: "string",
        description:
          "اسم الصنف أو الخامة (اختياري؛ إن تُرك فارغاً يعرض جدول كل الأصناف الرئيسية).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    if (!reports.length) {
      return {
        answer: "البيان غير متوفر: لا توجد بيانات مبيعات لحساب الأسعار.",
        source: "deterministic",
        section: "pricing",
      };
    }

    const baselines = computeProductPriceBaselines(
      reports,
      context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG,
    );
    const prodQuery =
      typeof args.productName === "string" ? args.productName.trim() : "";

    if (prodQuery) {
      const mapped = mapToTargetPricingProduct(prodQuery);
      const qNorm = normalizeRawProductName(prodQuery);
      const qAr = normalizeArabicName(prodQuery);
      const found = baselines.list.find(
        (b) =>
          (mapped && b.productKey === mapped) ||
          normalizeRawProductName(b.displayName) === qNorm ||
          normalizeArabicName(b.displayName) === qAr ||
          normalizeRawProductName(b.displayName).includes(qNorm),
      );
      if (!found) {
        return {
          answer: `البيان غير متوفر: لم يتم العثور على مبيعات نظيفة للصنف "${prodQuery}" خلال 60 يوم.`,
          source: "deterministic",
          section: "pricing",
        };
      }

      const rows = [
        {
          window: "14 يوم — جملة (≥1000 كجم)",
          count: found.window14d.wholesale?.count ?? 0,
          min: found.window14d.wholesale?.min ?? null,
          max: found.window14d.wholesale?.max ?? null,
          median: found.window14d.wholesale?.median ?? null,
          weightedAvg: found.window14d.wholesale?.weightedAvg ?? null,
        },
        {
          window: "14 يوم — قطاعي (<1000 كجم)",
          count: found.window14d.retail?.count ?? 0,
          min: found.window14d.retail?.min ?? null,
          max: found.window14d.retail?.max ?? null,
          median: found.window14d.retail?.median ?? null,
          weightedAvg: found.window14d.retail?.weightedAvg ?? null,
        },
        {
          window: "60 يوم — جملة (≥1000 كجم)",
          count: found.window60d.wholesale?.count ?? 0,
          min: found.window60d.wholesale?.min ?? null,
          max: found.window60d.wholesale?.max ?? null,
          median: found.window60d.wholesale?.median ?? null,
          weightedAvg: found.window60d.wholesale?.weightedAvg ?? null,
        },
        {
          window: "60 يوم — قطاعي (<1000 كجم)",
          count: found.window60d.retail?.count ?? 0,
          min: found.window60d.retail?.min ?? null,
          max: found.window60d.retail?.max ?? null,
          median: found.window60d.retail?.median ?? null,
          weightedAvg: found.window60d.retail?.weightedAvg ?? null,
        },
      ];

      return {
        answer: `نطاق أسعار ${found.displayName} (حتى ${baselines.latestDate}): الأساس الفعلي للقطاعي ${found.effectiveRetailPrice} ج.م وللجملة ${found.effectiveWholesalePrice} ج.م، المتوسط النظيف 60 يوم: جملة ${found.window60d.wholesale?.weightedAvg ?? "غير متاح"} ج.م / قطاعي ${found.window60d.retail?.weightedAvg ?? "غير متاح"} ج.م (أخطاء وحدة مستبعدة: ${found.unitErrorCount60d}).`,
        source: "deterministic",
        section: "pricing",
        kpis: [
          {
            label: "أساس القطاعي",
            value: `${found.effectiveRetailPrice} ج.م`,
            rawValue: found.effectiveRetailPrice,
            tone: "info",
          },
          {
            label: "أساس الجملة",
            value: `${found.effectiveWholesalePrice} ج.م`,
            rawValue: found.effectiveWholesalePrice,
            tone: "success",
          },
          {
            label: "أخطاء وحدة مستبعدة",
            value: String(found.unitErrorCount60d),
            rawValue: found.unitErrorCount60d,
            tone: found.unitErrorCount60d > 0 ? "warning" : "neutral",
          },
        ],
        table: {
          title: `تحليل نطاق أسعار: ${found.displayName}`,
          subtitle: `استناداً إلى بيانات 14 يوم و60 يوم (حتى ${baselines.latestDate})`,
          sheetName: "نطاقات الأسعار",
          columns: [
            {
              key: "window",
              header: "النطاق والشريحة",
              type: "string",
              width: 26,
            },
            { key: "count", header: "عدد الحركات", type: "number", width: 13 },
            { key: "min", header: "أقل سعر", type: "currency", width: 13 },
            { key: "max", header: "أعلى سعر", type: "currency", width: 13 },
            { key: "median", header: "الوسيط", type: "currency", width: 13 },
            {
              key: "weightedAvg",
              header: "المتوسط المرجح",
              type: "currency",
              width: 16,
            },
          ],
          rows,
        },
        citations: [
          {
            label: `أسعار ${found.displayName} حتى ${baselines.latestDate}`,
            section: "pricing",
            date: baselines.latestDate,
          },
        ],
      };
    }

    const table: ExportTableSpec = {
      title: `دليل الأسعار المرجعية (14 يوم و60 يوم حتى ${baselines.latestDate})`,
      subtitle: "بعد استبعاد خدمات النقل/العمال/التصنيع وعزل أخطاء الوحدات",
      sheetName: "دليل الأسعار",
      columns: [
        { key: "product", header: "الصنف", type: "string", width: 24 },
        { key: "retail", header: "أساس القطاعي", type: "currency", width: 14 },
        {
          key: "wholesale",
          header: "أساس الجملة",
          type: "currency",
          width: 14,
        },
        { key: "min60", header: "أدنى 60 ي", type: "currency", width: 13 },
        { key: "max60", header: "أقصى 60 ي", type: "currency", width: 13 },
        { key: "count60", header: "حركات 60 ي", type: "number", width: 12 },
      ],
      rows: baselines.list.slice(0, 20).map((b) => ({
        product: b.displayName,
        retail: b.effectiveRetailPrice,
        wholesale: b.effectiveWholesalePrice,
        min60: b.window60d.overall?.min ?? 0,
        max60: b.window60d.overall?.max ?? 0,
        count60: b.window60d.overall?.count ?? 0,
      })),
    };

    return {
      answer: `تم حساب النطاقات السعرية النظيفة لعدد ${baselines.list.length} صنفاً حتى ${baselines.latestDate} (تم عزل ${baselines.unitErrors.length} سطر خطأ وحدة من المتوسطات).`,
      source: "deterministic",
      section: "pricing",
      table,
      citations: [
        {
          label: `تسعير ${baselines.latestDate}`,
          section: "pricing",
          date: baselines.latestDate,
        },
      ],
    };
  },
};

const getSalesAnomaliesTool: AgentToolDefinition = {
  name: "get_sales_anomalies",
  section: "sales",
  description:
    "استعراض تنبيهات التسعير، أخطاء الوحدات، العملاء المتأخرين عن موعد الشراء، وعدم اتزان القيود.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      category: {
        type: "string",
        description: "تصفية حسب الفئة (اختياري).",
        enum: [
          "unit_error",
          "price_deviation",
          "market_shift",
          "late_customers",
          "reconciliation",
        ],
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    const all = scanSalesPricingAndCreditAnomalies(
      reports,
      context.datasets?.liveCashflow ?? context.datasets?.cashflow,
      context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG,
    );
    const cat = typeof args.category === "string" ? args.category : "";
    const filtered = cat ? all.filter((a) => a.category === cat) : all;

    return {
      answer: filtered.length
        ? `تم رصد ${filtered.length} تنبيه في المبيعات والتسعير (${filtered.filter((a) => a.severity === "danger").length} حرج، ${filtered.filter((a) => a.severity === "warning").length} تحذير).`
        : "لا توجد تنبيهات نشطة مطابقة في قسم المبيعات والتسعير.",
      source: "deterministic",
      section: "sales",
      anomalies: filtered.slice(0, 25),
      table: {
        title: "تنبيهات المبيعات والتسعير والائتمان",
        sheetName: "تنبيهات المبيعات",
        columns: [
          { key: "severity", header: "الأولوية", type: "string", width: 10 },
          { key: "category", header: "الفئة", type: "string", width: 16 },
          { key: "title", header: "العنوان", type: "string", width: 32 },
          { key: "message", header: "التفاصيل", type: "string", width: 45 },
        ],
        rows: filtered.slice(0, 40).map((a) => ({
          severity:
            a.severity === "danger"
              ? "حرج"
              : a.severity === "warning"
                ? "تحذير"
                : "معلومة",
          category: a.category,
          title: a.title,
          message: a.message,
        })),
        rowTones: filtered.slice(0, 40).map((a) => a.severity),
      },
    };
  },
};

const proposePricingConfigUpdateTool: AgentToolDefinition = {
  name: "propose_pricing_config_update",
  section: "pricing",
  description:
    "اقتراح تعديل نسبة انحراف السعر المسموحة أو الحد الأدنى لقيمة السطر في إعدادات التسعير (يتطلب تأكيد المستخدم).",
  readOnly: false,
  requiresConfirmation: true,
  parameters: {
    type: "object",
    properties: {
      deviationPct: {
        type: "number",
        description: "نسبة الانحراف المسموحة % (مثلاً 3 أو 5).",
      },
      minLineAmount: {
        type: "number",
        description:
          "الحد الأدنى لقيمة الفاتورة بالجنيه لتنبيه الانحراف (مثلاً 500).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    if (context.readOnlyMode) {
      return {
        answer: "هذا الوضع للقراءة فقط ولا يسمح بتعديل إعدادات التسعير.",
        source: "deterministic",
        section: "pricing",
      };
    }

    const patch: Record<string, number> = {};
    if (args.deviationPct !== undefined) {
      const d = Number(args.deviationPct);
      if (Number.isFinite(d) && d > 0 && d <= 100) patch.deviationPct = d;
    }
    if (args.minLineAmount !== undefined) {
      const m = Number(args.minLineAmount);
      if (Number.isFinite(m) && m >= 0) patch.minLineAmount = Math.round(m);
    }

    if (Object.keys(patch).length === 0) {
      return {
        answer: "يرجى تحديد نسبة انحراف صالحة أو حد أدنى لقيمة السطر.",
        source: "deterministic",
        section: "pricing",
      };
    }

    const parts: string[] = [];
    if (patch.deviationPct !== undefined)
      parts.push(`نسبة الانحراف إلى ±${patch.deviationPct}%`);
    if (patch.minLineAmount !== undefined)
      parts.push(`الحد الأدنى للسطر إلى ${patch.minLineAmount} ج.م`);

    return {
      answer: `طلب تعديل إعدادات التسعير: ${parts.join(" و ")}. يرجى تأكيد التعديل لاعتماده ومزامنته.`,
      source: "deterministic",
      section: "pricing",
      actions: [
        {
          type: "mutate_pricing_config",
          label: `اعتماد تعديل ${parts.join(" و ")}`,
          patch,
          requiresConfirmation: true,
        },
      ],
    };
  },
};

const getSalesInvoicesTool: AgentToolDefinition = {
  name: "get_sales_invoices",
  section: "sales",
  description:
    "جلب عدد الفواتير وتفاصيل فواتير المبيعات (رقم الفاتورة، العميل، الإجمالي) ليوم محدد أو أحدث يوم، مع إمكانية التصفية باسم العميل أو الترتيب حسب القيمة.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      date: {
        type: "string",
        description:
          "تاريخ التقرير بصيغة YYYY-MM-DD (اختياري، الافتراضي أحدث يوم).",
      },
      customerName: {
        type: "string",
        description: "تصفية الفواتير لعميل محدد (اختياري).",
      },
      sortBy: {
        type: "string",
        enum: ["amount_desc", "order"],
        description:
          "ترتيب الفواتير: amount_desc (الأكبر قيمة أولاً) أو order (ترتيب الإصدار).",
      },
      limit: {
        type: "integer",
        description: "أقصى عدد فواتير في الجدول (الافتراضي 25، بحد أقصى 50).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    if (!reports.length) {
      return {
        answer: "البيان غير متوفر: لا توجد تقارير مبيعات محملة حالياً.",
        source: "deterministic",
        section: "sales",
      };
    }

    const reqDate =
      typeof args.date === "string" ? args.date.trim() : undefined;
    const rep = findReportByDate(reports, reqDate);
    if (reqDate && rep.report?.report_date !== reqDate) {
      return {
        answer: `البيان غير متوفر لتاريخ ${reqDate}. أحدث تقرير متاح هو ${rep.report?.report_date}.`,
        source: "deterministic",
        section: "sales",
      };
    }

    const r = rep.report || {};
    const rawInvoices = Array.isArray(rep.invoices) ? rep.invoices : [];
    const custQuery =
      typeof args.customerName === "string" ? args.customerName.trim() : "";
    let filtered = rawInvoices;
    if (custQuery) {
      const qKeys = getCustomerLookupKeys(custQuery);
      filtered = rawInvoices.filter((inv: any) => {
        const name = String(inv?.customer_name || "");
        const iKeys = getCustomerLookupKeys(name);
        return qKeys.some((qk) => iKeys.some((ik) => ik.includes(qk) || qk.includes(ik)));
      });
    }

    const sortBy = args.sortBy === "amount_desc" ? "amount_desc" : "order";
    const sorted = [...filtered];
    if (sortBy === "amount_desc") {
      sorted.sort(
        (a: any, b: any) =>
          (Number(b?.total_amount) || 0) - (Number(a?.total_amount) || 0),
      );
    }

    const limit = Math.max(1, Math.min(50, Number(args.limit) || 25));
    const shown = sorted.slice(0, limit);
    const count = custQuery
      ? filtered.length
      : Number(r.invoice_count) || rawInvoices.length;
    const totalSales = custQuery
      ? filtered.reduce((s: number, inv: any) => s + (Number(inv?.total_amount) || 0), 0)
      : Number(r.total_sales) || 0;
    const avg = count > 0 ? totalSales / count : 0;

    if (shown.length === 0) {
      return {
        answer: custQuery
          ? `لا توجد فواتير مسجلة للعميل "${custQuery}" يوم ${r.report_date}.`
          : `عدد فواتير مبيعات يوم ${r.report_date}: ${count} فاتورة (تفاصيل الفواتير الفردية غير متاحة).`,
        source: "deterministic",
        section: "sales",
      };
    }

    const table: ExportTableSpec = {
      title: custQuery
        ? `فواتير "${custQuery}" يوم ${r.report_date}`
        : `فواتير مبيعات يوم ${r.report_date}`,
      subtitle: `${count} فاتورة — إجمالي ${Math.round(totalSales).toLocaleString("en-US")} ج.م`,
      sheetName: "الفواتير",
      columns: [
        { key: "invoice_no", header: "رقم الفاتورة", type: "string", width: 14 },
        { key: "customer_name", header: "العميل", type: "string", width: 30 },
        { key: "total_amount", header: "الإجمالي (ج.م)", type: "currency", width: 16 },
      ],
      rows: shown.map((inv: any) => ({
        invoice_no: String(inv?.invoice_no || "—"),
        customer_name: String(inv?.customer_name || "—"),
        total_amount: Math.round((Number(inv?.total_amount) || 0) * 100) / 100,
      })),
      totalsRow: {
        invoice_no: `${count} فاتورة`,
        customer_name: "الإجمالي",
        total_amount: Math.round(totalSales * 100) / 100,
      },
    };

    return {
      answer: `فواتير يوم ${r.report_date}${custQuery ? ` (${custQuery})` : ""}: العدد ${count} فاتورة، الإجمالي ${Math.round(totalSales).toLocaleString("en-US")} ج.م، بمتوسط ${Math.round(avg).toLocaleString("en-US")} ج.م للفاتورة.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: "عدد الفواتير",
          value: `${count} فاتورة`,
          rawValue: count,
          tone: "info",
        },
        {
          label: "إجمالي الفواتير",
          value: `${Math.round(totalSales).toLocaleString("en-US")} ج.م`,
          rawValue: totalSales,
          tone: "neutral",
        },
      ],
      table,
      citations: [
        {
          label: `فواتير ${r.report_date}`,
          section: "sales",
          date: r.report_date,
        },
      ],
    };
  },
};

export const salesAdapter: SectionAdapter = {
  id: "sales",
  label: "المبيعات والتسعير اليومي",
  description:
    "تحليل المبيعات، التحصيل، التسعير 14/60 يوم، الائتمان، والاتزان المحاسبي",
  route: "/dashboard",
  supportsDataRefresh: true,
  scanAnomalies(context: AgentToolContext): AgentAnomaly[] {
    const reports = getSalesReports(context);
    return scanSalesPricingAndCreditAnomalies(
      reports,
      context.datasets?.liveCashflow ?? context.datasets?.cashflow,
      context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG,
    );
  },
  buildDigest(context: AgentToolContext) {
    return buildSalesDigest(context) ?? null;
  },
  getTools(): AgentToolDefinition[] {
    return [
      getSalesOverviewTool,
      getSalesInvoicesTool,
      getCustomerStatementTool,
      getProductPriceRangeTool,
      getSalesAnomaliesTool,
      proposePricingConfigUpdateTool,
    ];
  },
};
