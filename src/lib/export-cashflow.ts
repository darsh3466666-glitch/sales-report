import type { ExportCellTone, ExportTableSpec } from "@/lib/agent/types";
import type { CashFlowCustomer, CashFlowSummary } from "./cashflow.functions";
import { exportDynamicWorkbook } from "./export-workbook";

function resolveCashFlowTone(
  status: CashFlowCustomer["status"],
): ExportCellTone {
  switch (status) {
    case "مكتمل":
      return "success";
    case "جزئي":
      return "warning";
    case "لم يسدد":
      return "danger";
    case "لا يوجد استحقاق":
      return "muted";
    default:
      return "default";
  }
}

export async function exportCashFlowToExcel(
  data: CashFlowSummary,
): Promise<void> {
  const sumBalance = data.customers.reduce(
    (sum, c) => sum + (c.currentBalance || 0),
    0,
  );
  const sumExpected = data.customers.reduce(
    (sum, c) => sum + (c.expectedAmount || 0),
    0,
  );
  const sumCollected = data.customers.reduce(
    (sum, c) => sum + (c.totalCollected || 0),
    0,
  );
  const sumRemaining = data.customers.reduce(
    (sum, c) => sum + (c.remaining || 0),
    0,
  );

  const cashFlowTable: ExportTableSpec = {
    title: "شيت التدفقات النقدية الأسبوعي (Cash Flow)",
    subtitle: `تاريخ التقرير: ${data.reportDate}  •  دورة الأسبوع: ${data.weekLabel}`,
    sheetName: "Cash Flow",
    generatedAt: data.reportDate,
    orientation: "landscape",
    kpis: [
      {
        label: "المستهدف الأسبوعي",
        value: `${Math.round(data.weeklyGoal || 0).toLocaleString("en-US")} ج.م`,
        tone: "info",
      },
      {
        label: "إجمالي المتوقع",
        value: `${Math.round(data.totalExpected || 0).toLocaleString("en-US")} ج.م`,
      },
      {
        label: "إجمالي المحصل",
        value: `${Math.round(data.totalCollected || 0).toLocaleString("en-US")} ج.م`,
        tone:
          (data.totalCollected || 0) >= (data.weeklyGoal || 0)
            ? "success"
            : "info",
      },
      {
        label: "من الشيت / من الخزينة مباشر",
        value: `${Math.round(data.collectedFromSheet || 0).toLocaleString("en-US")} / ${Math.round(data.collectedFromTreasury || 0).toLocaleString("en-US")} ج.م`,
      },
      {
        label: "نسبة التحصيل",
        value: `${((data.collectionRate || 0) * 100).toFixed(1)}%`,
        tone: (data.collectionRate || 0) >= 0.8 ? "success" : "warning",
      },
      {
        label: "المتبقي للوصول للمستهدف",
        value: `${Math.round(data.remainingToTarget || 0).toLocaleString("en-US")} ج.م`,
        tone: (data.remainingToTarget || 0) > 0 ? "warning" : "success",
      },
    ],
    columns: [
      { key: "index", header: "م", type: "number", width: 6, align: "center" },
      {
        key: "currentBalance",
        header: "الرصيد الحالي",
        type: "currency",
        width: 17,
      },
      {
        key: "customerName",
        header: "العميل",
        type: "string",
        width: 32,
        align: "right",
      },
      { key: "expectedAmount", header: "المتوقع", type: "currency", width: 16 },
      { key: "totalCollected", header: "المحصل", type: "currency", width: 16 },
      {
        key: "dueDate",
        header: "موعد السداد",
        type: "date",
        width: 14,
        align: "center",
      },
      { key: "rate", header: "نسبة السداد", type: "percent", width: 13 },
      {
        key: "status",
        header: "حالة السداد",
        type: "string",
        width: 14,
        align: "center",
      },
      { key: "remaining", header: "المتبقى", type: "currency", width: 16 },
      {
        key: "notes",
        header: "ملاحظات",
        type: "string",
        width: 28,
        align: "right",
      },
    ],
    rows: data.customers.map((c) => ({
      index: c.index,
      currentBalance: c.currentBalance || 0,
      customerName: c.customerName,
      expectedAmount: c.expectedAmount || 0,
      totalCollected: c.totalCollected || 0,
      dueDate: c.dueDate || "",
      rate: c.rate || 0,
      status: c.status,
      remaining: c.remaining || 0,
      notes: c.notes || "",
    })),
    rowTones: data.customers.map((c) => resolveCashFlowTone(c.status)),
    totalsRow: {
      index: "",
      currentBalance: sumBalance,
      customerName: `الإجمالي (${data.customers.length} عميل)`,
      expectedAmount: sumExpected,
      totalCollected: sumCollected,
      dueDate: "",
      rate: sumExpected > 0 ? sumCollected / sumExpected : 0,
      status: "",
      remaining: sumRemaining,
      notes: "",
    },
  };

  const tables: ExportTableSpec[] = [cashFlowTable];

  const treasuryTxs = data.weeklyTreasuryTransactions?.length
    ? data.weeklyTreasuryTransactions
    : data.unmatchedTreasuryTx || [];

  if (treasuryTxs.length > 0) {
    tables.push({
      title: `حركات الخزينة المباشرة — ${data.weekLabel}`,
      subtitle: `تاريخ التقرير: ${data.reportDate}`,
      sheetName: "حركات الخزينة",
      generatedAt: data.reportDate,
      orientation: "landscape",
      columns: [
        { key: "idx", header: "م", type: "number", width: 6, align: "center" },
        {
          key: "date",
          header: "التاريخ",
          type: "date",
          width: 14,
          align: "center",
        },
        {
          key: "matchedCustomer",
          header: "العميل المطابق",
          type: "string",
          width: 28,
          align: "right",
        },
        {
          key: "type",
          header: "النوع",
          type: "string",
          width: 14,
          align: "center",
        },
        { key: "amount", header: "المبلغ", type: "currency", width: 16 },
        {
          key: "receipt",
          header: "رقم الإيصال",
          type: "string",
          width: 14,
          align: "center",
        },
        {
          key: "description",
          header: "البيان",
          type: "string",
          width: 34,
          align: "right",
        },
      ],
      rows: treasuryTxs.map((tx, idx) => ({
        idx: idx + 1,
        date: tx.date || "",
        matchedCustomer: tx.matchedCustomer || "غير مطابق",
        type: tx.type || "—",
        amount: tx.amount || 0,
        receipt: tx.receipt || "—",
        description: tx.description || "",
      })),
      rowTones: treasuryTxs.map((tx) =>
        tx.matchedCustomer ? "success" : "warning",
      ),
      totalsRow: {
        idx: "",
        date: "",
        matchedCustomer: `الإجمالي (${treasuryTxs.length} حركة)`,
        type: "",
        amount: treasuryTxs.reduce((sum, tx) => sum + (tx.amount || 0), 0),
        receipt: "",
        description: "",
      },
    });
  }

  await exportDynamicWorkbook({
    filename: `كاش_فلو_${data.reportDate}.xlsx`,
    title: "شيت التدفقات النقدية الأسبوعي",
    createdAt: data.reportDate,
    tables,
  });
}
