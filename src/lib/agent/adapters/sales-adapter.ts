import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AgentQueryMeta,
  type AgentQueryResult,
  type AgentToolContext,
  type AgentToolDefinition,
  type AlertAcksMap,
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
import { getExtendedCustomerKeys, resolveCustomerMatch } from "../customer-match";
import { getComputedCashflow } from "./cashflow-adapter";
import {
  aggregateDateRangeSales,
  aggregateProductSales,
  bestSalesDay,
  compareProductPriceWindows,
  productCustomerPrices,
  productPriceOnDate,
  resolveSalesProductName,
} from "../sales-aggregation";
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

function isAlertActiveInDigest(alertId: string, acks: AlertAcksMap): boolean {
  const entry = acks?.[alertId];
  if (!entry) return true;
  if (entry.status === "resolved" || entry.status === "acknowledged") return false;
  if (entry.status === "snoozed" && entry.expiresAt) {
    const exp = Date.parse(entry.expiresAt);
    if (Number.isFinite(exp) && exp > Date.now()) return false;
  }
  return true;
}

export function buildSalesDigest(
  context: AgentToolContext,
): CompactContextDigest["sales"] | null {
  const reports = getSalesReports(context);
  if (reports.length === 0) return null;
  const latest = reports[0];
  const r = latest.report || {};

  const computedCf = getComputedCashflow(context);
  const topDebtorsSource: "cashflow" | "sales" =
    computedCf && computedCf.customers.length > 0 ? "cashflow" : "sales";
  const topDebtorsAsOfDate =
    topDebtorsSource === "cashflow"
      ? String(computedCf?.reportDate || "")
      : String(r.report_date || "");

  const topDebtors =
    topDebtorsSource === "cashflow"
      ? [...computedCf!.customers]
          .filter((c) => (Number(c.currentBalance) || 0) > 0)
          .sort(
            (a, b) =>
              (Number(b.currentBalance) || 0) -
              (Number(a.currentBalance) || 0),
          )
          .slice(0, 10)
          .map((c) => ({
            name: String(c.customerName),
            outstanding:
              Math.round((Number(c.currentBalance) || 0) * 100) / 100,
            ...(c.dueDate ? { dueDate: String(c.dueDate) } : {}),
          }))
      : (latest.customers || [])
          .filter(
            (c: any) => c?.customer_name && !isExcludedCustomer(c.customer_name),
          )
          .filter((c: any) => (Number(c.outstanding_amount) || 0) > 0)
          .sort(
            (a: any, b: any) =>
              (Number(b.outstanding_amount) || 0) -
              (Number(a.outstanding_amount) || 0),
          )
          .slice(0, 10)
          .map((c: any) => ({
            name: String(c.customer_name),
            outstanding:
              Math.round((Number(c.outstanding_amount) || 0) * 100) / 100,
          }));

  const rawSalesAnomalies = Array.isArray(context.precomputedAnomalies)
    ? context.precomputedAnomalies
    : scanSalesPricingAndCreditAnomalies(
        reports,
        context.datasets?.liveCashflow ?? context.datasets?.cashflow,
        context.pricingConfig || DEFAULT_PRICE_RANGE_CONFIG,
      );
  const priceAnomalies = rawSalesAnomalies.filter(
    (a) =>
      (a.category === "price_deviation" ||
        a.category === "unit_error" ||
        a.category === "market_shift") &&
      isAlertActiveInDigest(a.id, context.alertAcks),
  );

  const topProducts = (latest.products || [])
    .filter((p: any) => p?.product_name && !isExcludedCustomer(p.product_name))
    .sort(
      (a: any, b: any) =>
        (Number(b.total_amount) || 0) - (Number(a.total_amount) || 0),
    )
    .slice(0, 6)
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
    activePriceAlertCount: priceAnomalies.length,
    topDebtorsSource,
    ...(topDebtorsAsOfDate ? { topDebtorsAsOfDate } : {}),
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

function collectAllCustomerNamesForAdapter(
  reports: any[],
  computedCf: ReturnType<typeof getComputedCashflow>,
  rawCf: any,
): string[] {
  const names = new Set<string>();
  for (const rep of reports) {
    for (const c of rep.customers || []) {
      if (c?.customer_name && !isExcludedCustomer(c.customer_name)) {
        names.add(String(c.customer_name));
      }
    }
  }
  for (const c of computedCf?.customers || []) {
    if (c?.customerName) names.add(String(c.customerName));
  }
  for (const m of rawCf?.masterCustomers || []) {
    if (m?.customerName) names.add(String(m.customerName));
  }
  return Array.from(names);
}

function findCustomerCashflowEntry(
  canonicalName: string,
  computedCf: ReturnType<typeof getComputedCashflow>,
  rawCf: any,
): {
  currentBalance?: number;
  expectedAmount?: number;
  remaining?: number;
  dueDate?: string;
  status?: string;
  collectedFromTreasury?: number;
  sourceKind: "weekly" | "master";
} | null {
  const keys = getExtendedCustomerKeys(canonicalName);
  const weekly = (computedCf?.customers || []).find((c) =>
    getExtendedCustomerKeys(c.customerName).some((k) => keys.includes(k)),
  );
  if (weekly) {
    return {
      currentBalance: Number(weekly.currentBalance) || 0,
      expectedAmount: Number(weekly.expectedAmount) || 0,
      remaining: Number(weekly.remaining) || 0,
      dueDate: String(weekly.dueDate || ""),
      status: String(weekly.status || ""),
      collectedFromTreasury: Number(weekly.collectedFromTreasury) || 0,
      sourceKind: "weekly",
    };
  }
  const master = (rawCf?.masterCustomers || []).find((m: any) =>
    getExtendedCustomerKeys(String(m?.customerName || "")).some((k) =>
      keys.includes(k),
    ),
  );
  if (master) {
    return {
      currentBalance: Number(master.currentBalance) || 0,
      dueDate: String(master.dueDate || ""),
      sourceKind: "master",
    };
  }
  return null;
}

const getCustomerStatementTool: AgentToolDefinition = {
  name: "get_customer_statement",
  section: "sales",
  description:
    "الاستعلام عن كشف حساب عميل، رصيده الحي، استحقاقه في الكاش فلو، عدد الفواتير، ورصيد بداية ونهاية الفترة من بداية السنة (2026-01-01) وحتى اليوم. عند السؤال عن مدة طويلة أو شهر محدد مثل من شهر 6 حتى اليوم مرّر fromDate و toDate بصيغة YYYY-MM-DD.",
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
        description: "عدد أيام السجل (الافتراضي 30، بحد أقصى 400). لا يُقيّد إذا مرّرت fromDate/toDate.",
      },
      fromDate: {
        type: "string",
        description: "تاريخ بداية الفترة بصيغة YYYY-MM-DD (مثلاً 2026-06-01).",
      },
      toDate: {
        type: "string",
        description: "تاريخ نهاية الفترة بصيغة YYYY-MM-DD (مثلاً 2026-12-07).",
      },
      date: {
        type: "string",
        description:
          "تاريخ محدد بصيغة YYYY-MM-DD لإرجاع بنود الأصناف والكميات في هذا اليوم (يفعل includeItems تلقائياً).",
      },
      includeItems: {
        type: "boolean",
        description:
          "إرجاع تفاصيل الأصناف والكميات المشتراة للعميل (الافتراضي false لتوفير التوكنز).",
      },
    },
    required: ["customerName"],
  },
  execute(args, context): AgentQueryResult {
    const query = String(args.customerName || "").trim();
    const reports = getSalesReports(context);
    const rawCf = context.datasets?.cashflow as any;
    const computedCf = getComputedCashflow(context);
    const salesAsOfDate = String(reports[0]?.report?.report_date || "");
    const cfAsOfDate = String(computedCf?.reportDate || rawCf?.reportDate || "");
    const sources: NonNullable<AgentQueryMeta["sources"]> = [
      ...(salesAsOfDate ? [{ source: "sales" as const, asOfDate: salesAsOfDate }] : []),
      ...(cfAsOfDate ? [{ source: "cashflow" as const, asOfDate: cfAsOfDate }] : []),
    ];

    if (!query || (!reports.length && !computedCf)) {
      return {
        answer: "البيان غير متوفر: يرجى تحديد اسم عميل صحيح.",
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    const allNames = collectAllCustomerNamesForAdapter(reports, computedCf, rawCf);
    let resolved = resolveCustomerMatch({
      queryOrSentence: query,
      candidates: allNames,
      longMemory: context.longMemory,
      stripSentenceFiller: false,
    });
    if (resolved.status === "none") {
      resolved = resolveCustomerMatch({
        queryOrSentence: query,
        candidates: allNames,
        longMemory: context.longMemory,
        stripSentenceFiller: true,
      });
    }

    if (resolved.status === "ambiguous") {
      const candidateDetails = resolved.candidates.slice(0, 8).map((name) => {
        const cfEntry = findCustomerCashflowEntry(name, computedCf, rawCf);
        let fallbackBal: number | undefined;
        if (cfEntry?.currentBalance === undefined) {
          for (const rep of reports) {
            const hit = matchCustomerInReport(rep.customers || [], name);
            if (hit) {
              fallbackBal = Number(hit.outstanding_amount) || 0;
              break;
            }
          }
        }
        return {
          customerName: name,
          currentBalance: cfEntry?.currentBalance ?? fallbackBal,
          ...(cfEntry?.dueDate ? { dueDate: cfEntry.dueDate } : {}),
        };
      });
      const listText = candidateDetails
        .map((c, idx) => {
          const balPart =
            c.currentBalance !== undefined
              ? ` (${Math.round(c.currentBalance).toLocaleString("en-US")} ج.م)`
              : "";
          return `${idx + 1}) ${c.customerName}${balPart}`;
        })
        .join("، ");
      return {
        answer: `البيان غير متوفر بشكل محدد: الاسم «${query}» يطابق عدة عملاء (${listText}) — حدد العميل المطلوب بالاسم الكامل.`,
        source: "deterministic",
        section: "sales",
        meta: {
          sources,
          candidates: candidateDetails,
        },
      };
    }

    if (resolved.status === "none" || !resolved.canonicalName) {
      return {
        answer: `البيان غير متوفر: لم يتم العثور على عميل مطابق للاسم "${query}" في التقارير أو الكاش فلو.`,
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    const canonicalName = resolved.canonicalName;
    const reqDate =
      typeof args.date === "string" && args.date.trim()
        ? args.date.trim()
        : undefined;
    const rawFrom =
      typeof args.fromDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.fromDate.trim())
        ? args.fromDate.trim()
        : undefined;
    const rawTo =
      typeof args.toDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.toDate.trim())
        ? args.toDate.trim()
        : undefined;
    const fromDate = rawFrom && rawTo && rawFrom > rawTo ? rawTo : rawFrom;
    const toDate = rawFrom && rawTo && rawFrom > rawTo ? rawFrom : rawTo;
    const hasExplicitRange = Boolean(fromDate || toDate);
    const includeItems = Boolean(args.includeItems) || Boolean(reqDate);
    const maxDays = Math.max(1, Math.min(400, Number(args.days) || 30));

    const historyRows: Array<{
      date: string;
      customerName: string;
      prev: number;
      sales: number;
      collected: number;
      outstanding: number;
      qty: number;
      invoices: number;
    }> = [];
    const productLines: Array<{
      date: string;
      product: string;
      qty: number;
      unitPrice: number;
      total: number;
    }> = [];

    const targetKeys = getExtendedCustomerKeys(canonicalName);
    const latestMs = reports.length ? Date.parse(reports[0].report.report_date) : Date.now();

    for (const rep of reports) {
      const rd = String(rep.report?.report_date || "");
      if (hasExplicitRange) {
        if (fromDate && rd < fromDate) continue;
        if (toDate && rd > toDate) continue;
      } else {
        const age = Math.round((latestMs - Date.parse(rd)) / 86_400_000);
        if (age > maxDays && rd !== reqDate) continue;
      }

      const cust = (rep.customers || []).find((c: any) => {
        if (!c?.customer_name || isExcludedCustomer(c.customer_name)) return false;
        return getExtendedCustomerKeys(c.customer_name).some((k) =>
          targetKeys.includes(k),
        );
      });
      if (cust) {
        const invCount =
          cust.invoice_count !== undefined && cust.invoice_count !== null
            ? Number(cust.invoice_count) || 0
            : (rep.invoices || []).filter(
                (inv: any) =>
                  inv?.customer_name &&
                  getExtendedCustomerKeys(String(inv.customer_name)).some((k) =>
                    targetKeys.includes(k),
                  ),
              ).length;
        historyRows.push({
          date: rd,
          customerName: resolveCustomerIdentity(String(cust.customer_name)),
          prev: Number(cust.prev_balance) || 0,
          sales: Number(cust.sales_amount) || 0,
          collected: Number(cust.collected_amount) || 0,
          outstanding: Number(cust.outstanding_amount) || 0,
          qty: Number(cust.total_qty) || 0,
          invoices: invCount,
        });
      }

      for (const cp of rep.customerProducts || []) {
        if (!cp?.customer_name || !cp?.product_name) continue;
        if (isExcludedCustomer(cp.product_name)) continue;
        if (reqDate && rd !== reqDate) continue;
        const cpKeys = getExtendedCustomerKeys(cp.customer_name);
        const hit = cpKeys.some((ck) => targetKeys.includes(ck));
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

    const cfCust = findCustomerCashflowEntry(canonicalName, computedCf, rawCf);

    if (historyRows.length === 0 && productLines.length === 0 && !cfCust) {
      return {
        answer: `البيان غير متوفر: لم يتم العثور على حركات للعميل "${canonicalName}" خلال آخر ${maxDays} يوم.`,
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    const latestRow = historyRows[0];
    const earliestRow = historyRows[historyRows.length - 1];
    const totalSales = historyRows.reduce((s, r) => s + r.sales, 0);
    const totalCollected = historyRows.reduce((s, r) => s + r.collected, 0);
    const totalInvoices = historyRows.reduce((s, r) => s + r.invoices, 0);
    const periodLabel = hasExplicitRange
      ? `من ${fromDate || earliestRow?.date || salesAsOfDate} إلى ${toDate || latestRow?.date || salesAsOfDate}`
      : `آخر ${maxDays} يوم`;

    const boundedItems = includeItems ? productLines.slice(0, 35) : undefined;
    const table: ExportTableSpec =
      reqDate && boundedItems && boundedItems.length > 0
        ? {
            title: `مشتريات ${canonicalName} يوم ${reqDate}`,
            subtitle: `${boundedItems.length} بند`,
            sheetName: "تفاصيل أصناف عميل",
            columns: [
              { key: "date", header: "التاريخ", type: "date", width: 13 },
              { key: "product", header: "الصنف", type: "string", width: 24 },
              { key: "qty", header: "الكمية (كجم)", type: "number", width: 13 },
              { key: "unitPrice", header: "السعر", type: "currency", width: 13 },
              { key: "total", header: "الإجمالي", type: "currency", width: 15 },
            ],
            rows: boundedItems.map((it) => ({
              date: it.date,
              product: it.product,
              qty: it.qty,
              unitPrice: it.unitPrice,
              total: it.total,
            })),
          }
        : {
            title: `كشف حركات العميل: ${canonicalName}`,
            subtitle: `${periodLabel} (${historyRows.length} يوم نشاط)`,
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

    const cfSuffix =
      cfCust?.sourceKind === "weekly"
        ? ` | في الكاش فلو (تحديث ${cfAsOfDate}): استحقاق ${cfCust.dueDate || "غير محدد"}، متوقع ${Math.round(cfCust.expectedAmount ?? 0).toLocaleString("en-US")} ج.م، المتبقي ${Math.round(cfCust.remaining ?? 0).toLocaleString("en-US")} ج.م (${cfCust.status || "—"}).`
        : cfCust
          ? ` | الرصيد الحي بالدليل (تحديث ${cfAsOfDate}): ${Math.round(cfCust.currentBalance ?? 0).toLocaleString("en-US")} ج.م${cfCust.dueDate ? ` (استحقاق ${cfCust.dueDate})` : ""}.`
          : "";

    const baseBalance = latestRow?.outstanding ?? cfCust?.currentBalance ?? 0;
    const baseDateLabel = latestRow?.date || cfAsOfDate || "غير محدد";
    const itemsSummary =
      includeItems && boundedItems && boundedItems.length > 0
        ? ` | البنود: ${boundedItems.slice(0, 12).map((b) => `${b.product} (${Math.round(b.qty).toLocaleString("en-US")})`).join("، ")}.`
        : "";
    const rangeDetailsSuffix =
      historyRows.length > 0 && (hasExplicitRange || maxDays > 30)
        ? `، عدد الفواتير ${totalInvoices} فاتورة، وكان رصيد بداية الفترة قبل ${earliestRow.date} يبلغ ${Math.round(earliestRow.prev).toLocaleString("en-US")} ج.م (وبعد حركة ${earliestRow.date}: ${Math.round(earliestRow.outstanding).toLocaleString("en-US")} ج.م)`
        : "";

    return {
      answer:
        historyRows.length > 0
          ? `كشف حساب ${canonicalName} (${periodLabel}): آخر رصيد متبقٍ ${Math.round(baseBalance).toLocaleString("en-US")} ج.م (بتاريخ ${baseDateLabel})، إجمالي مبيعات الفترة ${Math.round(totalSales).toLocaleString("en-US")} ج.م، إجمالي التحصيل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م${rangeDetailsSuffix}، عدد بنود الأصناف ${productLines.length}.${cfSuffix}${itemsSummary}`
          : `كشف حساب ${canonicalName}: لا توجد فواتير مبيعات خلال ${periodLabel} (حتى ${salesAsOfDate}).${cfSuffix}`,
      source: "deterministic",
      section: "sales",
      kpis: [
        {
          label: "آخر رصيد متبقٍ",
          value: `${Math.round(baseBalance).toLocaleString("en-US")} ج.م`,
          rawValue: baseBalance,
          tone: baseBalance > 100_000 ? "warning" : "neutral",
        },
        {
          label: `مبيعات (${hasExplicitRange ? "الفترة" : `${maxDays} يوم`})`,
          value: `${Math.round(totalSales).toLocaleString("en-US")} ج.م`,
          rawValue: totalSales,
          tone: "info",
        },
        {
          label: `تحصيل (${hasExplicitRange ? "الفترة" : `${maxDays} يوم`})`,
          value: `${Math.round(totalCollected).toLocaleString("en-US")} ج.م`,
          rawValue: totalCollected,
          tone: "success",
        },
        ...(historyRows.length > 0 && (hasExplicitRange || maxDays > 30)
          ? [
              {
                label: "عدد الفواتير",
                value: `${totalInvoices} فاتورة`,
                rawValue: totalInvoices,
                tone: "info" as const,
              },
              {
                label: `رصيد البداية (${earliestRow.date})`,
                value: `${Math.round(earliestRow.prev).toLocaleString("en-US")} ج.م`,
                rawValue: earliestRow.prev,
                tone: "neutral" as const,
              },
            ]
          : []),
      ],
      table: table.rows.length > 0 ? table : undefined,
      meta: {
        sources,
        ...(boundedItems ? { productLines: boundedItems } : {}),
        ...(cfCust ? { cashflowCustomer: cfCust } : {}),
      },
      citations: [
        {
          label: `${canonicalName} (${baseDateLabel})`,
          section: "sales",
          date: baseDateLabel,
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

const getSalesPeriodSummaryTool: AgentToolDefinition = {
  name: "get_sales_period_summary",
  section: "sales",
  description:
    "حساب إجمالي المبيعات والتحصيل والكميات لفترة تاريخية محددة (fromDate..toDate) أو إرجاع أفضل يوم مبيعات خلال آخر N يوم.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["range", "best_day"],
        description: "range لإجمالي فترة من/إلى، أو best_day لأفضل يوم مبيعات.",
      },
      fromDate: {
        type: "string",
        description: "تاريخ البداية YYYY-MM-DD (مطلوب مع range).",
      },
      toDate: {
        type: "string",
        description: "تاريخ النهاية YYYY-MM-DD (مطلوب مع range).",
      },
      days: {
        type: "integer",
        description: "عدد الأيام للبحث في best_day (الافتراضي 30).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    const asOfDate = String(reports[0]?.report?.report_date || "");
    const sources = asOfDate ? [{ source: "sales" as const, asOfDate }] : [];
    if (!reports.length) {
      return {
        answer: "البيان غير متوفر: لا توجد تقارير مبيعات محملة حالياً.",
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    const mode = args.mode === "best_day" ? "best_day" : "range";
    if (mode === "best_day") {
      const days = Math.max(1, Math.min(400, Number(args.days) || 30));
      const best = bestSalesDay(reports, days);
      if (!best) {
        return {
          answer: `البيان غير متوفر: لا توجد تقارير مبيعات في آخر ${days} يوم.`,
          source: "deterministic",
          section: "sales",
          meta: { sources },
        };
      }
      return {
        answer: `أفضل يوم مبيعات في آخر ${days} يوم هو ${best.date}: المبيعات ${Math.round(best.sales).toLocaleString("en-US")} ج.م، والتحصيل ${Math.round(best.collected).toLocaleString("en-US")} ج.م.`,
        source: "deterministic",
        section: "sales",
        kpis: [
          { label: "أفضل يوم", value: best.date, tone: "info" },
          { label: "مبيعات اليوم", value: `${Math.round(best.sales).toLocaleString("en-US")} ج.م`, rawValue: best.sales, tone: "success" },
          { label: "تحصيل اليوم", value: `${Math.round(best.collected).toLocaleString("en-US")} ج.م`, rawValue: best.collected, tone: "success" },
        ],
        meta: { sources },
        citations: [{ label: `تقرير ${best.date}`, section: "sales", date: best.date }],
      };
    }

    const d1 = typeof args.fromDate === "string" ? args.fromDate.trim() : "";
    const d2 = typeof args.toDate === "string" ? args.toDate.trim() : "";
    if (!d1 || !d2) {
      return {
        answer: "يرجى تحديد تاريخ البداية (fromDate) وتاريخ النهاية (toDate) بصيغة YYYY-MM-DD.",
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }
    const from = d1 <= d2 ? d1 : d2;
    const to = d1 <= d2 ? d2 : d1;
    const agg = aggregateDateRangeSales(reports, from, to);
    if (!agg) {
      return {
        answer: `البيان غير متوفر: لا توجد تقارير مبيعات في الفترة من ${from} إلى ${to}.`,
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    return {
      answer: `إجمالي مبيعات الفترة من ${from} إلى ${to} (${agg.reportCount} تقارير): المبيعات ${Math.round(agg.totalSales).toLocaleString("en-US")} ج.م، التحصيل ${Math.round(agg.totalCollected).toLocaleString("en-US")} ج.م، الكمية ${Math.round(agg.totalQty).toLocaleString("en-US")} كجم.`,
      source: "deterministic",
      section: "sales",
      kpis: [
        { label: "إجمالي المبيعات", value: `${Math.round(agg.totalSales).toLocaleString("en-US")} ج.م`, rawValue: agg.totalSales, tone: "info" },
        { label: "إجمالي التحصيل", value: `${Math.round(agg.totalCollected).toLocaleString("en-US")} ج.م`, rawValue: agg.totalCollected, tone: "success" },
      ],
      table: {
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
      },
      meta: { sources },
      citations: [{ label: `مبيعات ${from} إلى ${to}`, section: "sales", date: to }],
    };
  },
};

const getProductSalesStatsTool: AgentToolDefinition = {
  name: "get_product_sales_stats",
  section: "sales",
  description:
    "إحصائيات مبيعات وأسعار صنف دقيقاً: مبيعات صنف خلال N يوم، مقارنة مبيعات صنفين، سعر صنف في يوم محدد، مقارنة متوسط سعر آخر N يوم بالأسبوع السابق، أو أرخص وأغلى عميل اشترى الصنف.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: [
          "product_sales",
          "compare_products",
          "price_on_date",
          "compare_price_windows",
          "customer_prices",
        ],
        description: "نوع التحليل المطلوب للصنف.",
      },
      productName: {
        type: "string",
        description: "اسم الصنف الأول.",
      },
      secondProductName: {
        type: "string",
        description: "اسم الصنف الثاني (مطلوب مع compare_products فقط).",
      },
      days: {
        type: "integer",
        description: "عدد الأيام (الافتراضي: 7 للمبيعات والمقارنة السعرية، 14 لمقارنة صنفين، 60 لأسعار العملاء).",
      },
      date: {
        type: "string",
        description: "تاريخ محدد YYYY-MM-DD (مطلوب مع price_on_date).",
      },
    },
    required: ["mode", "productName"],
  },
  execute(args, context): AgentQueryResult {
    const reports = getSalesReports(context);
    const asOfDate = String(reports[0]?.report?.report_date || "");
    const sources = asOfDate ? [{ source: "sales" as const, asOfDate }] : [];
    if (!reports.length) {
      return {
        answer: "البيان غير متوفر: لا توجد تقارير مبيعات محملة حالياً.",
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    const mode = String(args.mode || "product_sales");
    const rawProd1 = String(args.productName || "").trim();
    const prod1 = resolveSalesProductName(rawProd1, reports);
    if (!prod1) {
      return {
        answer: `البيان غير متوفر: لم يتم العثور على الصنف "${rawProd1}" في تقارير المبيعات.`,
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }

    if (mode === "compare_products") {
      const rawProd2 = String(args.secondProductName || "").trim();
      const prod2 = rawProd2 ? resolveSalesProductName(rawProd2, reports) : null;
      if (!prod2) {
        return {
          answer: `البيان غير متوفر: لم يتم العثور على الصنف الثاني "${rawProd2}" للمقارنة.`,
          source: "deterministic",
          section: "sales",
          meta: { sources },
        };
      }
      const days = Math.max(1, Math.min(400, Number(args.days) || 14));
      const a = aggregateProductSales(reports, prod1, days);
      const b = aggregateProductSales(reports, prod2, days);
      if (!a || !b) {
        return {
          answer: `البيان غير متوفر لمقارنة ${prod1} و${prod2} في آخر ${days} يوم.`,
          source: "deterministic",
          section: "sales",
          meta: { sources },
        };
      }
      return {
        answer: `مقارنة مبيعات آخر ${days} يوم: ${a.productName} — الكمية ${Math.round(a.qty).toLocaleString("en-US")} كجم بقيمة ${Math.round(a.value).toLocaleString("en-US")} ج.م (متوسط ${a.avgPrice !== null ? a.avgPrice.toFixed(2) : "—"}); ${b.productName} — الكمية ${Math.round(b.qty).toLocaleString("en-US")} كجم بقيمة ${Math.round(b.value).toLocaleString("en-US")} ج.م (متوسط ${b.avgPrice !== null ? b.avgPrice.toFixed(2) : "—"}).`,
        source: "deterministic",
        section: "sales",
        table: {
          title: `مقارنة مبيعات صنفين (آخر ${days} يوم)`,
          sheetName: "مقارنة أصناف",
          columns: [
            { key: "product", header: "الصنف", type: "string", width: 26 },
            { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
            { key: "value", header: "القيمة", type: "currency", width: 16 },
            { key: "avg", header: "متوسط السعر", type: "currency", width: 14 },
          ],
          rows: [a, b].map((x) => ({
            product: x.productName,
            qty: Math.round(x.qty * 10) / 10,
            value: Math.round(x.value),
            avg: x.avgPrice !== null ? Math.round(x.avgPrice * 100) / 100 : null,
          })),
        },
        meta: { sources },
        citations: [{ label: `مبيعات آخر ${days} يوم`, section: "sales", date: a.toDate }],
      };
    }

    if (mode === "price_on_date") {
      const date = String(args.date || "").trim();
      if (!date) {
        return {
          answer: "يرجى تحديد التاريخ بصيغة YYYY-MM-DD.",
          source: "deterministic",
          section: "pricing",
          meta: { sources },
        };
      }
      const onDate = productPriceOnDate(reports, prod1, date);
      if (!onDate) {
        return {
          answer: `البيان غير متوفر: لا توجد مبيعات للصنف ${prod1} يوم ${date} في الفواتير.`,
          source: "deterministic",
          section: "pricing",
          meta: { sources },
        };
      }
      return {
        answer: `سعر ${prod1} يوم ${date}: متوسط السعر المرجح ${onDate.avgPrice !== null ? onDate.avgPrice.toFixed(2) : "غير متاح"} ج.م (${onDate.lines} فواتير، كمية ${Math.round(onDate.qty).toLocaleString("en-US")} كجم، قيمة ${Math.round(onDate.value).toLocaleString("en-US")} ج.م${onDate.minPrice !== null && onDate.maxPrice !== null ? `، الأسعار بين ${onDate.minPrice.toFixed(2)} و${onDate.maxPrice.toFixed(2)} ج.م` : ""}).`,
        source: "deterministic",
        section: "pricing",
        kpis: [
          { label: "متوسط السعر", value: onDate.avgPrice !== null ? `${onDate.avgPrice.toFixed(2)} ج.م` : "غير متاح", tone: "info" },
          { label: "الكمية", value: `${Math.round(onDate.qty).toLocaleString("en-US")} كجم`, rawValue: onDate.qty, tone: "neutral" },
        ],
        meta: { sources },
        citations: [{ label: `فواتير ${date}`, section: "pricing", date }],
      };
    }

    if (mode === "compare_price_windows") {
      const days = Math.max(1, Math.min(60, Number(args.days) || 7));
      const cmp = compareProductPriceWindows(reports, prod1, days);
      if (!cmp || (cmp.recent.avgPrice === null && cmp.previous.avgPrice === null)) {
        return {
          answer: `البيان غير متوفر لمقارنة سعر ${prod1} خلال نافذتي ${days} يوم.`,
          source: "deterministic",
          section: "pricing",
          meta: { sources },
        };
      }
      const fmtAvg = (v: number | null) =>
        v === null ? "غير متاح" : `${v.toFixed(2)} ج.م`;
      return {
        answer: `سعر ${prod1}: متوسط السعر المرجح في آخر ${days} أيام (${cmp.recent.fromDate} إلى ${cmp.recent.toDate}) ${fmtAvg(cmp.recent.avgPrice)}، مقابل الفترة السابقة (${cmp.previous.fromDate} إلى ${cmp.previous.toDate}) ${fmtAvg(cmp.previous.avgPrice)}${cmp.diff !== null && cmp.diffPct !== null ? ` — الفرق ${cmp.diff >= 0 ? "+" : ""}${cmp.diff.toFixed(2)} ج.م (${cmp.diff >= 0 ? "+" : ""}${cmp.diffPct.toFixed(1)}%)` : ""}.`,
        source: "deterministic",
        section: "pricing",
        kpis: [
          { label: `متوسط آخر ${days} أيام`, value: fmtAvg(cmp.recent.avgPrice), tone: "info" },
          { label: "متوسط الفترة السابقة", value: fmtAvg(cmp.previous.avgPrice), tone: "neutral" },
          ...(cmp.diffPct !== null
            ? [{ label: "التغير", value: `${cmp.diffPct >= 0 ? "+" : ""}${cmp.diffPct.toFixed(1)}%`, tone: cmp.diffPct >= 0 ? ("warning" as const) : ("success" as const) }]
            : []),
        ],
        meta: { sources },
        citations: [{ label: `أسعار ${prod1}`, section: "pricing", date: cmp.recent.toDate }],
      };
    }

    if (mode === "customer_prices") {
      const days = Math.max(1, Math.min(400, Number(args.days) || 60));
      const rows = productCustomerPrices(reports, prod1, days);
      if (!rows.length) {
        return {
          answer: `البيان غير متوفر: لا توجد مبيعات للصنف ${prod1} خلال آخر ${days} يوم.`,
          source: "deterministic",
          section: "pricing",
          meta: { sources },
        };
      }
      const cheapest = rows[0];
      const priciest = rows[rows.length - 1];
      return {
        answer: `أرخص عميل اشترى ${prod1} (آخر ${days} يوم): ${cheapest.customer} بمتوسط ${cheapest.avgPrice.toFixed(2)} ج.م (كمية ${Math.round(cheapest.qty).toLocaleString("en-US")} كجم). وأغلى عميل: ${priciest.customer} بمتوسط ${priciest.avgPrice.toFixed(2)} ج.م (كمية ${Math.round(priciest.qty).toLocaleString("en-US")} كجم).`,
        source: "deterministic",
        section: "pricing",
        table: {
          title: `أسعار عملاء ${prod1} (آخر ${days} يوم)`,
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
        },
        meta: { sources },
        citations: [{ label: `فواتير ${prod1}`, section: "pricing", date: asOfDate }],
      };
    }

    // Default: product_sales
    const days = Math.max(1, Math.min(400, Number(args.days) || 7));
    const agg = aggregateProductSales(reports, prod1, days);
    if (!agg) {
      return {
        answer: `البيان غير متوفر: لا توجد مبيعات للصنف ${prod1} في آخر ${days} يوم.`,
        source: "deterministic",
        section: "sales",
        meta: { sources },
      };
    }
    return {
      answer: `مبيعات ${prod1} في آخر ${days} أيام (${agg.fromDate} إلى ${agg.toDate}): الكمية ${Math.round(agg.qty).toLocaleString("en-US")} كجم، والقيمة ${Math.round(agg.value).toLocaleString("en-US")} ج.م (${agg.lines} فواتير، متوسط السعر ${agg.avgPrice !== null ? agg.avgPrice.toFixed(2) : "غير متاح"} ج.م).`,
      source: "deterministic",
      section: "sales",
      kpis: [
        { label: "الكمية", value: `${Math.round(agg.qty).toLocaleString("en-US")} كجم`, rawValue: agg.qty, tone: "info" },
        { label: "القيمة", value: `${Math.round(agg.value).toLocaleString("en-US")} ج.م`, rawValue: agg.value, tone: "success" },
      ],
      table: {
        title: `مبيعات ${prod1} (آخر ${days} يوم)`,
        sheetName: "مبيعات صنف",
        columns: [
          { key: "product", header: "الصنف", type: "string", width: 26 },
          { key: "qty", header: "الكمية (كجم)", type: "number", width: 14 },
          { key: "value", header: "القيمة", type: "currency", width: 16 },
          { key: "lines", header: "عدد الفواتير", type: "number", width: 13 },
        ],
        rows: [
          {
            product: prod1,
            qty: Math.round(agg.qty * 10) / 10,
            value: Math.round(agg.value),
            lines: agg.lines,
          },
        ],
      },
      meta: { sources },
      citations: [{ label: `مبيعات آخر ${days} يوم`, section: "sales", date: agg.toDate }],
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
      getSalesPeriodSummaryTool,
      getProductSalesStatsTool,
      getCustomerStatementTool,
      getProductPriceRangeTool,
      getSalesAnomaliesTool,
      proposePricingConfigUpdateTool,
    ];
  },
};
