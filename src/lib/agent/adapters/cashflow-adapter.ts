import {
  type AgentAnomaly,
  type AgentQueryResult,
  type AgentToolContext,
  type AgentToolDefinition,
  type CompactContextDigest,
  type ExportTableSpec,
  type SectionAdapter,
} from "../types";
import { normalizeArabicName } from "../anomaly-engine";

function getCashflowGoal(context: AgentToolContext, cf: any): number {
  const override = context.datasets?.cashflowGoalOverride as
    | { weeklyGoal?: number }
    | null
    | undefined;
  const cfg = context.datasets?.cashflowConfig as
    | { weeklyGoal?: number }
    | null
    | undefined;
  const overrideGoal = Number(override?.weeklyGoal);
  if (Number.isFinite(overrideGoal) && overrideGoal > 0) return overrideGoal;
  return Number(cf?.weeklyGoal) || Number(cfg?.weeklyGoal) || 4_000_000;
}

function getEffectiveTotals(cf: any, weeklyGoal: number) {
  const totalExpected = Number(cf?.totalExpected) || 0;
  const totalCollected = Number(cf?.totalCollected) || 0;
  const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
  const collectionRate = totalExpected > 0 ? totalCollected / totalExpected : 0;
  return { totalExpected, totalCollected, remainingToTarget, collectionRate };
}

export function buildCashflowDigest(
  context: AgentToolContext,
): CompactContextDigest["cashflow"] | null {
  const cf = context.datasets?.cashflow as any;
  if (!cf || typeof cf !== "object") return null;

  const weeklyGoal = getCashflowGoal(context, cf);
  const { totalExpected, totalCollected, remainingToTarget, collectionRate } =
    getEffectiveTotals(cf, weeklyGoal);
  const refDate = String(cf.reportDate || cf.weekStart || "");
  const customers = Array.isArray(cf.customers) ? cf.customers : [];
  const overdueCount = customers.filter(
    (c: any) =>
      c?.dueDate &&
      refDate &&
      String(c.dueDate) < refDate &&
      (Number(c.remaining) || 0) > 0 &&
      (Number(c.rate) || 0) < 0.9,
  ).length;

  return {
    weekStart: String(cf.weekStart || ""),
    weekEnd: String(cf.weekEnd || ""),
    weeklyGoal,
    totalExpected,
    totalCollected,
    remainingToTarget,
    collectionRate,
    overdueCount,
    customerCount: customers.length,
  };
}

export function scanCashflowAnomalies(
  context: AgentToolContext,
): AgentAnomaly[] {
  const cf = context.datasets?.cashflow as any;
  if (!cf || typeof cf !== "object") return [];

  const anomalies: AgentAnomaly[] = [];
  const refDate = String(cf.reportDate || cf.weekStart || "");
  const refMs = refDate ? Date.parse(refDate) : Date.now();
  const customers = Array.isArray(cf.customers) ? cf.customers : [];
  const masterCustomers = Array.isArray(cf.masterCustomers)
    ? cf.masterCustomers
    : [];
  const weeklyGoal = getCashflowGoal(context, cf);
  const { totalExpected, totalCollected, remainingToTarget } =
    getEffectiveTotals(cf, weeklyGoal);

  // 1. Overdue customers (sorted by remaining desc)
  const overdue = customers
    .filter(
      (c: any) =>
        c?.customerName &&
        c?.dueDate &&
        refDate &&
        String(c.dueDate) < refDate &&
        (Number(c.remaining) || 0) > 0 &&
        (Number(c.rate) || 0) < 0.9,
    )
    .sort(
      (a: any, b: any) =>
        (Number(b.remaining) || 0) - (Number(a.remaining) || 0),
    );

  for (const c of overdue) {
    const dueMs = Date.parse(String(c.dueDate));
    const daysOverdue =
      Number.isFinite(dueMs) && Number.isFinite(refMs)
        ? Math.max(1, Math.round((refMs - dueMs) / 86_400_000))
        : 1;
    const rem = Number(c.remaining) || 0;
    const isCritical = daysOverdue >= 14 || rem >= 100_000;
    const slug = normalizeArabicName(c.customerName)
      .replace(/\s+/g, "_")
      .slice(0, 40);

    anomalies.push({
      id: `cf_overdue_${cf.weekStart || refDate}_${slug}`,
      section: "cashflow",
      category: "cashflow",
      severity: isCritical ? "danger" : "warning",
      title: `متأخر تحصيل (${daysOverdue} يوم): ${c.customerName}`,
      message: `تاريخ الاستحقاق ${c.dueDate}، المتبقي من المستهدف ${Math.round(rem).toLocaleString("en-US")} ج.م من أصل متوقع ${Math.round(Number(c.expectedAmount) || 0).toLocaleString("en-US")} ج.م (الرصيد الحي ${Math.round(Number(c.currentBalance) || 0).toLocaleString("en-US")} ج.م).`,
      entityName: String(c.customerName),
      customerName: String(c.customerName),
      date: String(c.dueDate),
      metricValue: rem,
      baselineValue: Number(c.expectedAmount) || 0,
      unit: "ج.م",
      route: "/cashflow",
      meta: {
        daysOverdue,
        currentBalance: Number(c.currentBalance) || 0,
        expectedAmount: Number(c.expectedAmount) || 0,
        collected: Number(c.totalCollected ?? c.collectedFromSheet) || 0,
        notes: c.notes || "",
      },
    });
  }

  // 2. Pinned override > live balance
  for (const c of customers) {
    if (!c?.isPinned || !c?.customerName) continue;
    const exp = Number(c.expectedAmount) || 0;
    const bal = Number(c.currentBalance) || 0;
    if (exp > Math.max(0, bal) + 1) {
      const slug = normalizeArabicName(c.customerName)
        .replace(/\s+/g, "_")
        .slice(0, 40);
      anomalies.push({
        id: `cf_pinned_gt_bal_${cf.weekStart || refDate}_${slug}`,
        section: "cashflow",
        category: "cashflow",
        severity: "warning",
        title: `تثبيت متوقع أكبر من الرصيد الحي: ${c.customerName}`,
        message: `العميل مثبت بمبلغ متوقع ${Math.round(exp).toLocaleString("en-US")} ج.م بينما رصيده الحي الفعلي ${Math.round(bal).toLocaleString("en-US")} ج.م فقط.`,
        entityName: String(c.customerName),
        customerName: String(c.customerName),
        date: refDate,
        metricValue: exp,
        baselineValue: bal,
        unit: "ج.م",
        route: "/cashflow",
      });
    }
  }

  // 3. Master anomalies: negative balances & "خالص" with non-zero balance
  const negativeMasters = masterCustomers
    .filter((m: any) => (Number(m?.currentBalance) || 0) < -1)
    .sort(
      (a: any, b: any) =>
        (Number(a.currentBalance) || 0) - (Number(b.currentBalance) || 0),
    );

  if (negativeMasters.length > 0) {
    const preview = negativeMasters
      .slice(0, 4)
      .map(
        (m: any) =>
          `${m.customerName} (${Math.round(Number(m.currentBalance)).toLocaleString("en-US")} ج.م)`,
      )
      .join("، ");
    anomalies.push({
      id: `cf_master_negative_${cf.weekStart || refDate}`,
      section: "cashflow",
      category: "cashflow",
      severity: "warning",
      title: `أرصدة دائنة/سالبة في الدليل (${negativeMasters.length} عملاء)`,
      message: `يوجد ${negativeMasters.length} عميل برصيد سالب في Master Data أبرزهم: ${preview}.`,
      date: refDate,
      metricValue: negativeMasters.length,
      unit: "عميل",
      route: "/cashflow",
      meta: {
        items: negativeMasters.map((m: any) => ({
          customerName: m.customerName,
          currentBalance: Number(m.currentBalance) || 0,
          dueDate: m.dueDate,
        })),
      },
    });
  }

  const khalisNonZero = masterCustomers.filter(
    (m: any) =>
      Boolean(m?.isKhalis) && Math.abs(Number(m?.currentBalance) || 0) > 1,
  );
  if (khalisNonZero.length > 0) {
    const preview = khalisNonZero
      .slice(0, 4)
      .map(
        (m: any) =>
          `${m.customerName} (${Math.round(Number(m.currentBalance)).toLocaleString("en-US")} ج.م)`,
      )
      .join("، ");
    anomalies.push({
      id: `cf_master_khalis_${cf.weekStart || refDate}`,
      section: "cashflow",
      category: "cashflow",
      severity: "warning",
      title: `عملاء "خالص" بأرصدة غير صفرية (${khalisNonZero.length})`,
      message: `رغم وسمهم "خالص"، توجد أرصدة معلقة لديهم: ${preview}.`,
      date: refDate,
      metricValue: khalisNonZero.length,
      unit: "عميل",
      route: "/cashflow",
      meta: {
        items: khalisNonZero.map((m: any) => ({
          customerName: m.customerName,
          currentBalance: Number(m.currentBalance) || 0,
          dueDate: m.dueDate,
        })),
      },
    });
  }

  // 4. Weekly goal gap
  if (weeklyGoal > 0 && remainingToTarget > 0) {
    const expectedGap = weeklyGoal - totalExpected;
    const isPlanShort = expectedGap > 0;
    anomalies.push({
      id: `cf_weekly_goal_gap_${cf.weekStart || refDate}`,
      section: "cashflow",
      category: "cashflow",
      severity: isPlanShort ? "warning" : "info",
      title: isPlanShort
        ? `فجوة عن مستهدف الأسبوع (${Math.round(expectedGap).toLocaleString("en-US")} ج.م)`
        : `متبقي لتحقيق المستهدف الأسبوعي: ${Math.round(remainingToTarget).toLocaleString("en-US")} ج.م`,
      message: `المستهدف الأسبوعي ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م، المحصل حتى الآن ${Math.round(totalCollected).toLocaleString("en-US")} ج.م، وإجمالي المتوقع بالخطة ${Math.round(totalExpected).toLocaleString("en-US")} ج.م.`,
      date: refDate,
      metricValue: totalCollected,
      baselineValue: weeklyGoal,
      deviationPct:
        Math.round(((totalCollected - weeklyGoal) / weeklyGoal) * 1000) / 10,
      unit: "ج.م",
      route: "/cashflow",
    });
  }

  return anomalies;
}

const getCashflowStatusTool: AgentToolDefinition = {
  name: "get_cashflow_status",
  section: "cashflow",
  description:
    "إرجاع حالة دورة التدفقات النقدية الحالية، المستهدف الأسبوعي، المحصل، المتبقي، ومعاملات الخزنة.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        description: "عدد العملاء في الجدول (الافتراضي 15).",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const cf = context.datasets?.cashflow as any;
    if (!cf) {
      return {
        answer: "البيان غير متوفر: بيانات التدفقات النقدية غير محملة.",
        source: "deterministic",
        section: "cashflow",
      };
    }

    const weeklyGoal = getCashflowGoal(context, cf);
    const { totalExpected, totalCollected, remainingToTarget, collectionRate } =
      getEffectiveTotals(cf, weeklyGoal);
    const customers = Array.isArray(cf.customers) ? cf.customers : [];
    const limit = Math.max(1, Math.min(60, Number(args.limit) || 15));
    const sorted = [...customers]
      .sort(
        (a: any, b: any) =>
          (Number(b.remaining) || 0) - (Number(a.remaining) || 0),
      )
      .slice(0, limit);

    const table: ExportTableSpec = {
      title: `جدول التدفقات النقدية (${cf.weekStart} إلى ${cf.weekEnd})`,
      subtitle: `المستهدف ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م | المحصل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م`,
      sheetName: "الكاش فلو",
      columns: [
        { key: "customer", header: "العميل", type: "string", width: 28 },
        { key: "dueDate", header: "الاستحقاق", type: "date", width: 13 },
        { key: "expected", header: "المتوقع", type: "currency", width: 15 },
        { key: "collected", header: "المحصل", type: "currency", width: 15 },
        { key: "remaining", header: "المتبقي", type: "currency", width: 15 },
        { key: "status", header: "الحالة", type: "string", width: 12 },
      ],
      rows: sorted.map((c: any) => ({
        customer: String(c.customerName),
        dueDate: String(c.dueDate || ""),
        expected: Number(c.expectedAmount) || 0,
        collected: Number(c.totalCollected ?? c.collectedFromSheet) || 0,
        remaining: Number(c.remaining) || 0,
        status: String(c.status || ""),
      })),
    };

    const pct = (collectionRate * 100).toFixed(1);
    const goalPct =
      weeklyGoal > 0 ? ((totalCollected / weeklyGoal) * 100).toFixed(1) : "0.0";

    return {
      answer: `دورة الكاش فلو (${cf.weekStart} إلى ${cf.weekEnd}): المستهدف ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م، المتوقع تحصيله ${Math.round(totalExpected).toLocaleString("en-US")} ج.م، المحصل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م (${goalPct}% من المستهدف و${pct}% من المتوقع)، المتبقي للمستهدف ${Math.round(remainingToTarget).toLocaleString("en-US")} ج.م.`,
      source: "deterministic",
      section: "cashflow",
      kpis: [
        {
          label: "المستهدف الأسبوعي",
          value: `${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م`,
          rawValue: weeklyGoal,
          tone: "info",
        },
        {
          label: "المحصل الفعلي",
          value: `${Math.round(totalCollected).toLocaleString("en-US")} ج.م`,
          rawValue: totalCollected,
          tone: totalCollected >= weeklyGoal ? "success" : "warning",
        },
        {
          label: "المتبقي للمستهدف",
          value: `${Math.round(remainingToTarget).toLocaleString("en-US")} ج.م`,
          rawValue: remainingToTarget,
          tone: remainingToTarget > 0 ? "danger" : "success",
        },
      ],
      table,
      citations: [
        {
          label: `كاش فلو ${cf.weekStart}`,
          section: "cashflow",
          date: cf.reportDate,
        },
      ],
      actions: [
        { type: "navigate", label: "فتح صفحة الكاش فلو", to: "/cashflow" },
      ],
    };
  },
};

const getCashflowOverdueTool: AgentToolDefinition = {
  name: "get_cashflow_overdue",
  section: "cashflow",
  description:
    "استعراض العملاء المتأخرين عن السداد في الكاش فلو وأخطاء المثبتين والأرصدة السالبة/خالص.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {},
  },
  execute(_args, context): AgentQueryResult {
    const anomalies = scanCashflowAnomalies(context);
    const cf = context.datasets?.cashflow as any;
    const overdue = anomalies.filter((a) => a.id.startsWith("cf_overdue_"));

    return {
      answer: overdue.length
        ? `يوجد ${overdue.length} عميل متأخر عن موعد الاستحقاق في الكاش فلو، وإجمالي تنبيهات الكاش فلو ${anomalies.length}.`
        : "لا يوجد عملاء متأخرون عن السداد في دورة الكاش فلو الحالية.",
      source: "deterministic",
      section: "cashflow",
      anomalies,
      table: {
        title: "العملاء المتأخرون في الكاش فلو",
        sheetName: "متأخرو الكاش فلو",
        columns: [
          { key: "customer", header: "العميل", type: "string", width: 28 },
          { key: "dueDate", header: "الاستحقاق", type: "date", width: 13 },
          { key: "remaining", header: "المتبقي", type: "currency", width: 16 },
          { key: "expected", header: "المتوقع", type: "currency", width: 16 },
        ],
        rows: overdue.map((a) => ({
          customer: a.customerName || a.entityName || "",
          dueDate: a.date || "",
          remaining: a.metricValue ?? 0,
          expected: a.baselineValue ?? 0,
        })),
        rowTones: overdue.map((a) => a.severity),
      },
      citations: cf?.reportDate
        ? [
            {
              label: `كاش فلو ${cf.reportDate}`,
              section: "cashflow",
              date: cf.reportDate,
            },
          ]
        : undefined,
    };
  },
};

const proposeCashflowGoalTool: AgentToolDefinition = {
  name: "propose_cashflow_goal",
  section: "cashflow",
  description:
    "اقتراح تعديل مستهدف التحصيل الأسبوعي للكاش فلو (يتطلب تأكيد المستخدم الصريح قبل التنفيذ).",
  readOnly: false,
  requiresConfirmation: true,
  parameters: {
    type: "object",
    properties: {
      newGoal: {
        type: "number",
        description: "قيمة المستهدف الأسبوعي الجديد بالجنيه المصري (رقم موجب).",
      },
      reason: {
        type: "string",
        description: "سبب التعديل المقترح (اختياري).",
      },
    },
    required: ["newGoal"],
  },
  execute(args, context): AgentQueryResult {
    if (context.readOnlyMode) {
      return {
        answer:
          "هذا الوضع للقراءة فقط ولا يسمح بتعديل مستهدف التحصيل الأسبوعي.",
        source: "deterministic",
        section: "cashflow",
      };
    }

    const newGoal = Math.round(Number(args.newGoal));
    if (!Number.isFinite(newGoal) || newGoal <= 0) {
      return {
        answer: "قيمة مستهدف التحصيل الأسبوعي يجب أن تكون رقماً موجباً.",
        source: "deterministic",
        section: "cashflow",
      };
    }

    const cf = context.datasets?.cashflow as any;
    const currentGoal = getCashflowGoal(context, cf);
    const reason =
      typeof args.reason === "string" && args.reason.trim()
        ? args.reason.trim()
        : undefined;

    return {
      answer: `طلب تعديل مستهدف التحصيل الأسبوعي من ${currentGoal.toLocaleString("en-US")} ج.م إلى ${newGoal.toLocaleString("en-US")} ج.م.${reason ? ` السبب: ${reason}.` : ""} يرجى تأكيد التعديل لتطبيقه.`,
      source: "deterministic",
      section: "cashflow",
      kpis: [
        {
          label: "المستهدف الحالي",
          value: `${currentGoal.toLocaleString("en-US")} ج.م`,
          rawValue: currentGoal,
          tone: "neutral",
        },
        {
          label: "المستهدف المقترح",
          value: `${newGoal.toLocaleString("en-US")} ج.م`,
          rawValue: newGoal,
          tone: "info",
        },
      ],
      actions: [
        {
          type: "mutate_cashflow_goal",
          label: `اعتماد المستهدف الجديد (${newGoal.toLocaleString("en-US")} ج.م)`,
          newGoal,
          currentGoal,
          reason,
          requiresConfirmation: true,
        },
      ],
    };
  },
};

export const cashflowAdapter: SectionAdapter = {
  id: "cashflow",
  label: "التدفقات النقدية والتحصيل",
  description: "متابعة التحصيل الأسبوعي، المتأخرين، المثبتين، وخزنة النور",
  route: "/cashflow",
  supportsDataRefresh: true,
  scanAnomalies(context: AgentToolContext): AgentAnomaly[] {
    return scanCashflowAnomalies(context);
  },
  buildDigest(context: AgentToolContext) {
    return buildCashflowDigest(context) ?? null;
  },
  getTools(): AgentToolDefinition[] {
    return [
      getCashflowStatusTool,
      getCashflowOverdueTool,
      proposeCashflowGoalTool,
    ];
  },
};
