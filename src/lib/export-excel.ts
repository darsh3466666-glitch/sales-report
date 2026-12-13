import type { ExportCellTone, ExportTableSpec } from "@/lib/agent/types";
import { exportDynamicWorkbook } from "./export-workbook";

interface ReportData {
  report: {
    report_date: string;
    total_sales: number;
    total_collected: number;
    collection_rate: number;
    total_qty: number;
    raw_material_qty: number;
    feed_qty: number;
    customer_count: number;
    invoice_count: number;
    average_invoice: number;
    total_receivables: number;
    opening_balance?: number;
  };
  customers: Array<{
    customer_name: string;
    sales_amount: number;
    collected_amount: number;
    outstanding_amount: number;
    collection_ratio: number;
    invoice_count: number;
    total_qty: number;
    risk_score: number;
    status: string;
    is_new?: boolean;
  }>;
  products: Array<{
    product_name: string;
    total_qty: number;
    total_amount: number;
    category: string | null;
  }>;
  customerProducts: Array<{
    customer_name: string;
    product_name: string;
    quantity: number;
    total_amount: number;
  }>;
}

function resolveCustomerTone(
  c: ReportData["customers"][number],
): ExportCellTone {
  if (c.risk_score >= 70 || c.status === "حرج" || c.status === "متوقف") {
    return "danger";
  }
  if (
    c.risk_score >= 40 ||
    c.status.includes("متأخر") ||
    c.status.includes("متابعة")
  ) {
    return "warning";
  }
  if (c.is_new) {
    return "info";
  }
  if (c.collection_ratio >= 0.9 || c.status === "ممتاز") {
    return "success";
  }
  return "default";
}

export async function exportReportToExcel(data: ReportData): Promise<void> {
  const r = data.report;
  const totalDebt =
    typeof r.total_receivables === "number" && !Number.isNaN(r.total_receivables)
      ? r.total_receivables
      : (r.opening_balance || 0) + (r.total_sales || 0) - (r.total_collected || 0);
  const newCustomersCount = data.customers.filter((c) =>
    Boolean(c.is_new),
  ).length;

  const summaryTable: ExportTableSpec = {
    title: `تقرير المبيعات اليومي — ${r.report_date}`,
    sheetName: "ملخص",
    generatedAt: r.report_date,
    kpis: [
      {
        label: "إجمالي المبيعات",
        value: `${Math.round(r.total_sales || 0).toLocaleString("en-US")} ج.م`,
        tone: "info",
      },
      {
        label: "إجمالي التحصيل",
        value: `${Math.round(r.total_collected || 0).toLocaleString("en-US")} ج.م`,
        tone: "success",
      },
      {
        label: "نسبة التحصيل",
        value: `${((r.collection_rate || 0) * 100).toFixed(1)}%`,
        tone: (r.collection_rate || 0) >= 0.8 ? "success" : "warning",
      },
      {
        label: "إجمالي المديونية",
        value: `${Math.round(totalDebt).toLocaleString("en-US")} ج.م`,
        tone: totalDebt > 0 ? "warning" : "success",
      },
    ],
    columns: [
      {
        key: "metric",
        header: "المؤشر",
        type: "string",
        width: 28,
        align: "right",
      },
      {
        key: "value",
        header: "القيمة",
        type: "number",
        width: 20,
        align: "center",
      },
      {
        key: "unit",
        header: "الوحدة",
        type: "string",
        width: 12,
        align: "center",
      },
    ],
    rows: [
      { metric: "إجمالي المبيعات", value: r.total_sales || 0, unit: "ج.م" },
      { metric: "إجمالي التحصيل", value: r.total_collected || 0, unit: "ج.م" },
      {
        metric: "نسبة التحصيل",
        value: `${((r.collection_rate || 0) * 100).toFixed(1)}%`,
        unit: "%",
      },
      {
        metric: "المديونية القديمة",
        value: r.opening_balance || 0,
        unit: "ج.م",
      },
      { metric: "مديونية اليوم", value: r.total_receivables || 0, unit: "ج.م" },
      { metric: "إجمالي المديونية", value: totalDebt, unit: "ج.م" },
      { metric: "إجمالي الكميات", value: r.total_qty || 0, unit: "كجم" },
      { metric: "كميات الخامات", value: r.raw_material_qty || 0, unit: "كجم" },
      { metric: "كميات الأعلاف", value: r.feed_qty || 0, unit: "كجم" },
      { metric: "عدد العملاء", value: r.customer_count || 0, unit: "عميل" },
      ...(newCustomersCount > 0
        ? [{ metric: "العملاء الجدد", value: newCustomersCount, unit: "عميل" }]
        : []),
      { metric: "عدد الفواتير", value: r.invoice_count || 0, unit: "فاتورة" },
      { metric: "متوسط الفاتورة", value: r.average_invoice || 0, unit: "ج.م" },
    ],
  };

  const todayCustomers = [...data.customers]
    .filter((c) => (c.sales_amount || 0) > 0)
    .sort((a, b) => (b.sales_amount || 0) - (a.sales_amount || 0));

  const customersTotalSales = todayCustomers.reduce(
    (sum, c) => sum + (c.sales_amount || 0),
    0,
  );
  const customersTotalCollected = todayCustomers.reduce(
    (sum, c) => sum + (c.collected_amount || 0),
    0,
  );
  const customersTotalOutstanding = todayCustomers.reduce(
    (sum, c) => sum + (c.outstanding_amount || 0),
    0,
  );
  const customersTotalQty = todayCustomers.reduce(
    (sum, c) => sum + (c.total_qty || 0),
    0,
  );
  const customersTotalInvoices = todayCustomers.reduce(
    (sum, c) =>
      sum +
      (c.invoice_count > 0 ? c.invoice_count : c.sales_amount > 0 ? 1 : 0),
    0,
  );

  const customersTable: ExportTableSpec = {
    title: `تفصيل العملاء — ${r.report_date}`,
    sheetName: "العملاء",
    generatedAt: r.report_date,
    orientation: "landscape",
    columns: [
      { key: "idx", header: "#", type: "number", width: 6, align: "center" },
      {
        key: "customer_name",
        header: "العميل",
        type: "string",
        width: 30,
        align: "right",
      },
      { key: "sales_amount", header: "المبيعات", type: "currency", width: 16 },
      {
        key: "collected_amount",
        header: "المحصل",
        type: "currency",
        width: 16,
      },
      {
        key: "outstanding_amount",
        header: "المتأخر",
        type: "currency",
        width: 16,
      },
      { key: "total_qty", header: "الكمية (كيلو)", type: "number", width: 14 },
      {
        key: "collection_ratio",
        header: "نسبة التحصيل",
        type: "percent",
        width: 14,
      },
      { key: "invoice_count", header: "الفواتير", type: "number", width: 10 },
      { key: "risk_score", header: "درجة المخاطرة", type: "number", width: 14 },
      {
        key: "status",
        header: "الحالة",
        type: "string",
        width: 14,
        align: "center",
      },
    ],
    rows: todayCustomers.map((c, i) => ({
      idx: i + 1,
      customer_name: c.customer_name,
      sales_amount: c.sales_amount || 0,
      collected_amount: c.collected_amount || 0,
      outstanding_amount: c.outstanding_amount || 0,
      total_qty: c.total_qty || 0,
      collection_ratio: c.collection_ratio || 0,
      invoice_count:
        c.invoice_count > 0 ? c.invoice_count : c.sales_amount > 0 ? 1 : 0,
      risk_score: c.risk_score || 0,
      status: c.is_new ? "عميل جديد" : c.status,
    })),
    rowTones: todayCustomers.map(resolveCustomerTone),
    totalsRow: {
      idx: "",
      customer_name: `الإجمالي (${todayCustomers.length} عميل)`,
      sales_amount: customersTotalSales,
      collected_amount: customersTotalCollected,
      outstanding_amount: customersTotalOutstanding,
      total_qty: customersTotalQty,
      collection_ratio:
        customersTotalSales > 0
          ? customersTotalCollected / customersTotalSales
          : 0,
      invoice_count: customersTotalInvoices,
      risk_score: "",
      status: "",
    },
  };

  const sortedProducts = [...data.products].sort(
    (a, b) => (b.total_qty || 0) - (a.total_qty || 0),
  );
  const productsTable: ExportTableSpec = {
    title: `ملخص الأصناف — ${r.report_date}`,
    sheetName: "المنتجات",
    generatedAt: r.report_date,
    columns: [
      { key: "idx", header: "#", type: "number", width: 6, align: "center" },
      {
        key: "product_name",
        header: "المنتج",
        type: "string",
        width: 30,
        align: "right",
      },
      {
        key: "category",
        header: "الفئة",
        type: "string",
        width: 16,
        align: "center",
      },
      { key: "total_qty", header: "الكمية", type: "number", width: 14 },
      { key: "total_amount", header: "القيمة", type: "currency", width: 16 },
    ],
    rows: sortedProducts.map((p, i) => ({
      idx: i + 1,
      product_name: p.product_name,
      category: p.category || "—",
      total_qty: p.total_qty || 0,
      total_amount: p.total_amount || 0,
    })),
    totalsRow: {
      idx: "",
      product_name: `الإجمالي (${sortedProducts.length} صنف)`,
      category: "",
      total_qty: sortedProducts.reduce((sum, p) => sum + (p.total_qty || 0), 0),
      total_amount: sortedProducts.reduce(
        (sum, p) => sum + (p.total_amount || 0),
        0,
      ),
    },
  };

  const tables: ExportTableSpec[] = [
    summaryTable,
    customersTable,
    productsTable,
  ];

  if (data.customerProducts?.length) {
    const cpRows = data.customerProducts;
    tables.push({
      title: `مبيعات العملاء التفصيلية — ${r.report_date}`,
      sheetName: "مبيعات العملاء",
      generatedAt: r.report_date,
      columns: [
        {
          key: "customer_name",
          header: "العميل",
          type: "string",
          width: 28,
          align: "right",
        },
        {
          key: "product_name",
          header: "المنتج",
          type: "string",
          width: 28,
          align: "right",
        },
        { key: "quantity", header: "الكمية", type: "number", width: 14 },
        {
          key: "unit_price",
          header: "سعر الوحدة",
          type: "currency",
          width: 14,
        },
        { key: "total_amount", header: "القيمة", type: "currency", width: 16 },
      ],
      rows: cpRows.map((cp) => ({
        customer_name: cp.customer_name,
        product_name: cp.product_name,
        quantity: cp.quantity || 0,
        unit_price: cp.quantity > 0 ? cp.total_amount / cp.quantity : 0,
        total_amount: cp.total_amount || 0,
      })),
      totalsRow: {
        customer_name: `الإجمالي (${cpRows.length} بند)`,
        product_name: "",
        quantity: cpRows.reduce((sum, cp) => sum + (cp.quantity || 0), 0),
        unit_price: "",
        total_amount: cpRows.reduce(
          (sum, cp) => sum + (cp.total_amount || 0),
          0,
        ),
      },
    });
  }

  await exportDynamicWorkbook({
    filename: `تقرير-${r.report_date}.xlsx`,
    title: `تقرير المبيعات اليومي — ${r.report_date}`,
    createdAt: r.report_date,
    tables,
  });
}
