import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { fmtNumber, fmtPct } from "@/lib/formatters";
import { sortProducts } from "@/lib/product-sorting";
import { fetchStaticJson } from "@/lib/static-json";
import { CustomerTable } from "@/components/dashboard/CustomerTable";
import { AiSummaryCard } from "@/components/dashboard/AiSummaryCard";
import { DailyPricingReport } from "@/components/dashboard/DailyPricingReport";
import { OpeningBalanceEditor } from "@/components/dashboard/OpeningBalanceEditor";
import { KpiStripSection } from "@/components/dashboard/KpiStripSection";
import { TopProductsSection } from "@/components/dashboard/TopProductsSection";
import { AlertsEngineSection, type AlertItem } from "@/components/dashboard/AlertsEngineSection";
import { TemporalComparisonTable } from "@/components/dashboard/TemporalComparisonTable";
import { AlertTriangle } from "lucide-react";

const ReportChartsSection = lazy(() =>
  import("@/components/dashboard/ReportChartsSection").then((m) => ({
    default: m.ReportChartsSection,
  })),
);
import { getAgentAnomalies, subscribeAgentHub } from "@/lib/agent/data-hub";
import { scanSalesPricingAndCreditAnomalies } from "@/lib/agent/anomaly-engine";
import {
  getLocalAlertAcks,
  getLocalPricingConfig,
  subscribeAlertAcks,
  subscribePricingConfig,
} from "@/lib/agent/settings-sync";
import type {
  AgentAnomaly,
  AlertAcksMap,
  AnomalyCategory,
  PriceRangeConfig,
} from "@/lib/agent/types";

export interface DashData {
  report: {
    id: string;
    report_date: string;
    total_sales: number;
    total_collected: number;
    total_receipts_qabd?: number;
    total_collected_from_sheet?: number;
    total_sales_from_sheet?: number;
    collection_rate: number;
    total_qty: number;
    raw_material_qty: number;
    feed_qty: number;
    customer_count: number;
    invoice_count: number;
    average_invoice: number;
    total_receivables: number;
    opening_balance: number;
    receivables_source?: string;
    receivables_unverified?: boolean;
    receivables_status_reason?: string | null;
    receivables_reconciliation?: {
      expected_receivables: number;
      actual_receivables: number;
      diff: number;
      discrepancies?: Array<{
        code?: string;
        customer_name: string;
        prev_balance: number;
        sales_amount: number;
        qabd_amount: number;
        expected_balance: number;
        current_balance: number;
        diff: number;
      }>;
    } | null;
    ai_summary: unknown;
  };
  customers: Array<{
    id: string;
    customer_name: string;
    sales_amount: number;
    collected_amount: number;
    prev_balance: number;
    outstanding_amount: number;
    collection_ratio: number;
    invoice_count: number;
    total_qty: number;
    risk_score: number;
    status: string;
    is_new?: boolean;
  }>;
  invoices?: Array<{
    invoice_no?: string | null;
    customer_name?: string | null;
  }>;
  products: Array<{
    id: string;
    product_name: string;
    total_qty: number;
    total_amount: number;
  }>;
  customerProducts?: Array<{
    customer_name: string;
    product_name: string;
    quantity: number;
    total_amount: number;
    unit_price?: number;
  }>;
  inventory?: Array<{
    id: string;
    item_name: string;
    balance: number;
    unit: string;
  }>;
  comparisons: {
    yesterday: {
      total_sales: number;
      total_collected: number;
      total_receipts_qabd?: number;
      total_qty: number;
      total_receivables: number;
      total_collected_from_sheet?: number;
      total_sales_from_sheet?: number;
      opening_balance?: number;
    } | null;
    lastWeek: {
      total_sales: number;
      total_collected: number;
      total_receipts_qabd?: number;
      total_qty: number;
      total_receivables: number;
      total_collected_from_sheet?: number;
      total_sales_from_sheet?: number;
      opening_balance?: number;
    } | null;
    lastMonth: {
      total_sales: number;
      total_collected: number;
      total_receipts_qabd?: number;
      total_qty: number;
      total_receivables: number;
      total_collected_from_sheet?: number;
      total_sales_from_sheet?: number;
      opening_balance?: number;
    } | null;
  };
  history: Array<{
    report_date: string;
    total_sales: number;
    total_collected: number;
  }>;
  categories?: Array<{
    category: string;
    total_qty: number;
    total_amount: number;
  }>;
}

const CATEGORY_COLORS = ["#00E5FF", "#30D158", "#FF453A", "#FFD23F", "#32D74B"];

function pctDiff(curr: number, prev: number | undefined): number | undefined {
  if (prev === undefined || prev === null || prev === 0) return undefined;
  return ((curr - prev) / prev) * 100;
}

const LIVE_ALERT_CATEGORIES = new Set<AnomalyCategory>([
  "unit_error",
  "price_deviation",
  "market_shift",
  "late_customers",
  "reconciliation",
]);

const LIVE_CATEGORY_BADGES: Record<AnomalyCategory, string> = {
  unit_error: "خطأ وحدة",
  price_deviation: "انحراف سعر",
  market_shift: "تحرك سوق",
  stop_supply: "إيقاف توريد",
  late_customers: "متأخر عن موعد الشراء",
  reconciliation: "فرق اتزان",
  cashflow: "كاش فلو",
  inventory: "مخزون",
};

const MAX_INLINE_AGENT_ALERTS = 8;

export function DashboardContent({
  data,
  onCustomerSelect,
  onUpdateSummary,
  readOnly = false,
}: {
  data: DashData;
  onCustomerSelect: (n: string) => void;
  onUpdateSummary: () => void;
  readOnly?: boolean;
}) {
  const r = data.report;
  const y = data.comparisons.yesterday;
  const w = data.comparisons.lastWeek;
  const m = data.comparisons.lastMonth;

  const [hubAnomalies, setHubAnomalies] = useState<AgentAnomaly[]>([]);
  const [alertAcks, setAlertAcks] = useState<AlertAcksMap>(() =>
    getLocalAlertAcks(),
  );
  const [pricingConfig, setPricingConfig] = useState<PriceRangeConfig>(() =>
    getLocalPricingConfig(),
  );

  useEffect(() => {
    let active = true;
    const syncHub = () => {
      void getAgentAnomalies()
        .then((list) => {
          if (active && Array.isArray(list)) {
            setHubAnomalies(list);
          }
        })
        .catch(() => {});
    };
    syncHub();
    const unsubHub = subscribeAgentHub(syncHub);
    const unsubAcks = subscribeAlertAcks(setAlertAcks);
    const unsubPricing = subscribePricingConfig(setPricingConfig);
    const onLocalAcks = (e: Event) => {
      const detail = (e as CustomEvent<AlertAcksMap>)?.detail;
      setAlertAcks(detail ?? getLocalAlertAcks());
    };
    window.addEventListener("agent:acks-changed", onLocalAcks);

    return () => {
      active = false;
      unsubHub();
      unsubAcks();
      unsubPricing();
      window.removeEventListener("agent:acks-changed", onLocalAcks);
    };
  }, []);

  const { data: stockEval } = useQuery({
    queryKey: ["inventoryStockAlerts"],
    queryFn: async () => {
      if (typeof window === "undefined") return null;
      const basePath = window.location.pathname.startsWith("/sales-report")
        ? "/sales-report/"
        : "/";
      const json =
        (await fetchStaticJson<any>("data/inventory-alerts.json", {
          baseUrl: basePath,
        }).catch(() => null)) ??
        (await fetchStaticJson<any>("inventory_data.json", {
          baseUrl: basePath,
        }).catch(() => null));
      if (!json) return null;
      return (json?.stock_evaluation ?? null) as {
        alerts?: Array<{
          code: string;
          name: string;
          group: string;
          unit: string;
          balance: number;
          daily_rate: number;
          coverage_days: number | null;
          lead_days: number;
          target_days: number;
          stock_status: "critical" | "low";
          deficit_for_lead: number;
          recommended_refill_qty: number;
        }>;
      } | null;
    },
    enabled: typeof window !== "undefined",
    refetchInterval: 60000,
    staleTime: 30000,
  });

  const getReportTotalDebt = (report: any) => {
    if (!report) return 0;
    if (
      typeof report.total_receivables === "number" &&
      !Number.isNaN(report.total_receivables)
    ) {
      return report.total_receivables;
    }
    return (
      (report.opening_balance || 0) +
      (report.total_sales || 0) -
      (report.total_receipts_qabd ?? report.total_collected ?? 0)
    );
  };

  const totalDebt = getReportTotalDebt(r);

  // Active clients — customers with sales activity today
  const todayCustomers = data.customers.filter((c) => c.sales_amount > 0);

  const activeCustomersCount = useMemo(() => {
    return (data.customers || []).filter((c) => (c.sales_amount || 0) > 0).length;
  }, [data.customers]);

  const newCustomersCount = useMemo(() => {
    return (data.customers || []).filter(
      (c) => c.is_new && (c.sales_amount || 0) > 0,
    ).length;
  }, [data.customers]);

  const totalInvoicesCount = useMemo(() => {
    const sumFromCustomers = (data.customers || []).reduce(
      (sum, c) => sum + (c.invoice_count || 0),
      0,
    );
    const rawInvoicesCount = (data.invoices || []).length;
    return Math.max(r.invoice_count || 0, sumFromCustomers, rawInvoicesCount);
  }, [data.customers, data.invoices, r.invoice_count]);

  const avgInvoiceValue = useMemo(() => {
    return totalInvoicesCount > 0
      ? (r.total_sales || 0) / totalInvoicesCount
      : r.average_invoice || 0;
  }, [r.total_sales, totalInvoicesCount, r.average_invoice]);

  const top3Sales = [...todayCustomers]
    .sort((a, b) => b.sales_amount - a.sales_amount)
    .slice(0, 3)
    .reduce((s, c) => s + c.sales_amount, 0);
  const concentrationPct =
    r.total_sales > 0 ? (top3Sales / r.total_sales) * 100 : 0;

  // Distribution chart Data
  const categoryDistribution = useMemo(() => {
    const categories = [
      { category: "خامات", total_qty: r.raw_material_qty || 0 },
      { category: "علف", total_qty: r.feed_qty || 0 },
    ].filter((c) => c.total_qty > 0);

    let total = categories.reduce((acc, curr) => acc + curr.total_qty, 0);
    if (!total) total = 1;
    return categories.map((c, index) => ({
      name: c.category,
      value: c.total_qty,
      pct: c.total_qty / total,
      color: CATEGORY_COLORS[index % CATEGORY_COLORS.length],
    }));
  }, [r.raw_material_qty, r.feed_qty]);

  // Product sales chart Data
  const { productSalesData, productMaxQty } = useMemo(() => {
    let list = [...data.products]
      .filter(
        (p) =>
          p.total_qty > 0 &&
          !["تصنيع", "عمال", "نقل"].includes(p.product_name.trim()),
      )
      .sort((a, b) => b.total_qty - a.total_qty)
      .map((p) => {
        let color = "#87A8A4";
        if (/ذره|ذرة/.test(p.product_name)) color = "#A2C3A4";
        else if (/نخاله|نخالة|ردة/.test(p.product_name)) color = "#E56B6F";
        else if (/صويا/.test(p.product_name)) color = "#F2A65A";
        else if (/كسب/.test(p.product_name)) color = "#1F6373";
        else if (/رجيع/.test(p.product_name)) color = "#E88B8D";
        else if (/دي دي/.test(p.product_name)) color = "#5D9C96";
        else if (/حلاب/.test(p.product_name)) color = "#2BA8A2";
        else if (/بريمكس/.test(p.product_name)) color = "#DDA15E";

        return {
          name: p.product_name,
          qty: p.total_qty,
          salesQty: (p as any).sales_qty ?? p.total_qty,
          mfgQty: (p as any).mfg_qty ?? 0,
          amount: p.total_amount,
          color,
        };
      });

    list = sortProducts(list, (p) => p.name);
    const maxQty = list.length > 0 ? Math.max(...list.map((p) => p.qty)) : 1;

    return {
      productSalesData: list,
      productMaxQty: maxQty,
    };
  }, [data.products]);

  // History trend (last 15)
  const historyChart = useMemo(() => {
    return [...data.history]
      .reverse()
      .slice(-15)
      .map((h) => ({
        date: h.report_date.slice(5),
        sales: h.total_sales,
        collected: h.total_collected,
      }));
  }, [data.history]);

  // Alerts engine (combines Stock, Sales, and Live Price/Unit/Stop-Supply/VIP-Churn/Reconciliation alerts)
  const { alerts, extraAlertsCount } = useMemo(() => {
    const list: AlertItem[] = [];

    const sourceAnomalies =
      hubAnomalies.length > 0
        ? hubAnomalies
        : scanSalesPricingAndCreditAnomalies([data], null, pricingConfig);

    const activeLiveAnomalies = sourceAnomalies
      .filter(
        (a) => LIVE_ALERT_CATEGORIES.has(a.category) && !alertAcks[a.id],
      )
      .sort((a, b) => {
        const rank = (sev: AgentAnomaly["severity"]) =>
          sev === "danger" ? 0 : sev === "warning" ? 1 : 2;
        return rank(a.severity) - rank(b.severity);
      });

    const visibleLive = activeLiveAnomalies.slice(0, MAX_INLINE_AGENT_ALERTS);
    const extraCount = Math.max(
      0,
      activeLiveAnomalies.length - visibleLive.length,
    );

    for (const a of visibleLive) {
      const metaParts: string[] = [];
      if (a.customerName) metaParts.push(`العميل: ${a.customerName}`);
      if (a.productName) metaParts.push(`الصنف: ${a.productName}`);
      if (a.date) metaParts.push(`التاريخ: ${a.date}`);
      if (typeof a.deviationPct === "number") {
        metaParts.push(
          `الانحراف: ${a.deviationPct > 0 ? "+" : ""}${a.deviationPct.toFixed(1)}%`,
        );
      }

      list.push({
        id: a.id,
        type: a.severity,
        title: a.title,
        msg: a.message,
        badge: LIVE_CATEGORY_BADGES[a.category] || a.category,
        meta: metaParts.length > 0 ? metaParts.join(" | ") : undefined,
        linkTo:
          a.route === "/cashflow"
            ? "/cashflow"
            : a.route === "/inventory"
              ? "/inventory"
              : undefined,
      });
    }

    if (stockEval?.alerts?.length) {
      for (const a of stockEval.alerts) {
        const isCrit = a.stock_status === "critical";
        const rawCov = a.coverage_days ?? 0;
        const roundedCov = Math.round(rawCov);
        const covLabel =
          a.balance <= 0
            ? "نفد الرصيد"
            : roundedCov < 1
              ? "أقل من يوم"
              : `يكفي ${fmtNumber(roundedCov, 0)} يوم`;
        list.push({
          type: isCrit ? "danger" : "warning",
          title: `${isCrit ? "مخزون حرج" : "مخزون منخفض"}: ${a.name}`,
          msg: `الرصيد ${fmtNumber(a.balance, 0)} ${a.unit} | السحب اليومي ${fmtNumber(a.daily_rate, a.daily_rate >= 10 ? 0 : 1)}/ي (${covLabel} من مهلة ${a.lead_days} أيام)`,
          meta: `لتغطية المهلة: +${fmtNumber(Math.ceil(a.deficit_for_lead), 0)} ${a.unit} | مقترح التموين (${a.target_days} ي): +${fmtNumber(Math.ceil(a.recommended_refill_qty), 0)} ${a.unit}`,
          linkTo: "/inventory",
        });
      }
    }
    if (concentrationPct > 50) {
      list.push({
        type: "danger",
        title: "تركيز مبيعات مرتفع",
        msg: `أعلى 3 عملاء يمثلون ${concentrationPct.toFixed(1)}% من المبيعات`,
      });
    }
    if (r.collection_rate < 0.5 && r.total_sales > 0) {
      list.push({
        type: "warning",
        title: "نسبة تحصيل منخفضة",
        msg: `نسبة التحصيل اليوم ${fmtPct(r.collection_rate)}`,
      });
    }
    const colDiff = y ? pctDiff(r.total_collected, y.total_collected) : undefined;
    if (colDiff !== undefined && colDiff < -20) {
      list.push({
        type: "warning",
        title: "تراجع التحصيل",
        msg: `انخفاض ${Math.abs(colDiff).toFixed(1)}% عن أمس`,
      });
    }
    const recDiff = y
      ? pctDiff(getReportTotalDebt(r), getReportTotalDebt(y))
      : undefined;
    if (recDiff !== undefined && recDiff > 10) {
      list.push({
        type: "warning",
        title: "نمو الذمم",
        msg: `زيادة الذمم بـ ${recDiff.toFixed(1)}%`,
      });
    }
    const noCollection = todayCustomers.filter(
      (c) => c.sales_amount > 0 && c.collected_amount === 0,
    );
    if (noCollection.length > 5) {
      list.push({
        type: "info",
        title: "عملاء بدون تحصيل",
        msg: `${noCollection.length} عميل بمبيعات بدون أي تحصيل`,
      });
    }
    const highRisk = todayCustomers.filter((c) => c.risk_score >= 70);
    if (highRisk.length > 0) {
      list.push({
        type: "danger",
        title: "عملاء خطر عالي",
        msg: `${highRisk.length} عميل ضمن المخاطر العالية`,
      });
    }
    if (m && pctDiff(r.total_sales, m.total_sales)! < -15) {
      list.push({
        type: "warning",
        title: "تراجع المبيعات شهرياً",
        msg: `انخفاض ${Math.abs(pctDiff(r.total_sales, m.total_sales)!).toFixed(1)}% عن الشهر الماضي`,
      });
    }
    return { alerts: list, extraAlertsCount: extraCount };
  }, [
    hubAnomalies,
    data,
    pricingConfig,
    alertAcks,
    stockEval,
    concentrationPct,
    r.collection_rate,
    r.total_sales,
    r.total_collected,
    y,
    m,
    todayCustomers,
  ]);

  return (
    <>
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 flex-wrap">
          <h2 className="text-xl font-bold">
            تقرير يوم{" "}
            {new Date(r.report_date).toLocaleDateString("ar-EG-u-nu-latn", {
              weekday: "long",
              year: "numeric",
              month: "long",
              day: "numeric",
            })}
          </h2>
        </div>

        <OpeningBalanceEditor
          reportId={r.id}
          value={r.opening_balance || 0}
          onUpdated={onUpdateSummary}
          readOnly={readOnly}
        />
      </div>

      {/* KPI Strip */}
      <KpiStripSection
        report={r}
        yesterdayReport={y}
        totalDebt={totalDebt}
        getReportTotalDebt={getReportTotalDebt}
        pctDiff={pctDiff}
        activeCustomersCount={activeCustomersCount}
        newCustomersCount={newCustomersCount}
        totalInvoicesCount={totalInvoicesCount}
        avgInvoiceValue={avgInvoiceValue}
      />

      {r.receivables_unverified && (
        <Card className="border border-border border-l-4 border-l-destructive bg-destructive/10 dark:bg-destructive/20 rounded-2xl overflow-hidden">
          <CardContent className="p-4 flex items-start gap-3">
            <AlertTriangle className="h-6 w-6 text-destructive shrink-0 mt-0.5" />
            <div>
              <h3 className="font-bold text-destructive">
                تنبيه: المديونية النهائية غير مؤكدة
              </h3>
              <p className="text-sm text-foreground/90">
                {r.receivables_status_reason ||
                  "ملف «اجمالي عملاء حالي.xlsx» غير متوفر أو قديم — يرجى تحديث الملف وإعادة المزامنة."}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {r.receivables_reconciliation &&
        Math.abs(r.receivables_reconciliation.diff || 0) > 0.01 && (
          <Card className="border border-amber-500/40 border-l-4 border-l-amber-500 bg-amber-500/10 rounded-2xl overflow-hidden">
            <CardContent className="p-4 flex items-start gap-3">
              <AlertTriangle className="h-6 w-6 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1 text-sm">
                <h3 className="font-bold text-amber-700 dark:text-amber-300">
                  تنبيه مراجعة المديونية (فرق معادلة اليوم:{" "}
                  {Number(r.receivables_reconciliation.diff).toLocaleString(
                    "en-US",
                    { minimumFractionDigits: 2, maximumFractionDigits: 2 },
                  )}{" "}
                  ج.م)
                </h3>
                <p className="text-foreground/90">
                  المديونية المعتمدة من «اجمالي عملاء حالي» (
                  {Number(
                    r.receivables_reconciliation.actual_receivables,
                  ).toLocaleString("en-US", {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{" "}
                  ج.م) تختلف عن معادلة اليوم (
                  {Number(
                    r.receivables_reconciliation.expected_receivables,
                  ).toLocaleString("en-US", {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{" "}
                  ج.م) بسبب حركات يوم إجازة أو إشعارات/تسويات خارج القبض.
                </p>
                {Array.isArray(r.receivables_reconciliation.discrepancies) &&
                  r.receivables_reconciliation.discrepancies.length > 0 && (
                    <ul className="list-disc list-inside text-xs text-foreground/80 pt-1 space-y-0.5">
                      {r.receivables_reconciliation.discrepancies
                        .slice(0, 8)
                        .map((d: any, idx: number) => (
                          <li key={idx}>
                            <span className="font-semibold">
                              {d.customer_name}
                            </span>
                            {d.code ? ` (${d.code})` : ""}: السابق{" "}
                            {Number(d.prev_balance).toLocaleString("en-US")} ←
                            الحالي{" "}
                            {Number(d.current_balance).toLocaleString("en-US")}{" "}
                            (فرق{" "}
                            {Number(d.diff).toLocaleString("en-US", {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            })}{" "}
                            ج.م)
                          </li>
                        ))}
                    </ul>
                  )}
              </div>
            </CardContent>
          </Card>
        )}

      <CustomerTable
        customers={data.customers}
        customerProducts={data.customerProducts || []}
        onSelect={onCustomerSelect}
      />

      {/* Daily Pricing Matrix Report */}
      <DailyPricingReport
        reportDate={r.report_date}
        customerProducts={data.customerProducts || []}
        customersList={data.customers || []}
      />

      {concentrationPct > 50 && (
        <Card className="border border-border border-l-4 border-l-destructive bg-destructive/10 dark:bg-destructive/20 rounded-2xl overflow-hidden">
          <CardContent className="p-4 flex items-center gap-3">
            <AlertTriangle className="h-8 w-8 text-destructive" />
            <div>
              <h3 className="font-bold text-destructive">
                تنبيه: تركيز عالي في المبيعات
              </h3>
              <p className="text-sm">
                أعلى 3 عملاء يمثلون {concentrationPct.toFixed(1)}% من إجمالي
                المبيعات — خطر اعتمادية مرتفع.
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      <AiSummaryCard
        reportId={r.id}
        summary={r.ai_summary as never}
        onUpdate={onUpdateSummary}
      />

      {/* Report Charts Section */}
      <Suspense
        fallback={
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <Skeleton className="h-[340px] rounded-2xl" />
            <Skeleton className="h-[340px] rounded-2xl" />
          </div>
        }
      >
        <ReportChartsSection
          categoryDistribution={categoryDistribution}
          historyChart={historyChart}
        />
      </Suspense>

      {/* Product Details Bars */}
      <TopProductsSection
        productSalesData={productSalesData}
        productMaxQty={productMaxQty}
        inventory={data.inventory}
      />

      {/* Alerts Engine */}
      <AlertsEngineSection alerts={alerts} extraAlertsCount={extraAlertsCount} />

      {/* Temporal Comparison Table */}
      <TemporalComparisonTable
        currentReport={r}
        yesterdayReport={y}
        lastWeekReport={w}
        lastMonthReport={m}
        getReportTotalDebt={getReportTotalDebt}
      />
    </>
  );
}
