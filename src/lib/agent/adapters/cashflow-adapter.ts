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
import {
  classifyTreasuryChannel,
  computeCashflowSummary,
  computeTreasuryChannelBreakdown,
  type ComputedCashflowSummary,
} from "../cashflow-computed";
import { memoryAliasMap } from "../long-memory";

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

// The raw cashflow_data.json carries STALE totals (totalCollected = 7,105):
// the real collection only exists after the treasury-matching loop. Recompute
// it once per dataset object (the matching loop is pure over the snapshot).
const computedCache = new WeakMap<
  object,
  { goal: number; aliasKey: string; summary: ComputedCashflowSummary | null }
>();

const liveComputedCache = new WeakMap<
  object,
  { goal: number; refDate: string; summary: ComputedCashflowSummary }
>();

function buildSummaryFromLiveCashflow(
  live: any,
  goal: number,
  fallbackRefDate: string,
): ComputedCashflowSummary {
  const refDate = String(
    live.reportDate || fallbackRefDate || live.weekStart || "",
  );
  const cached = liveComputedCache.get(live);
  if (cached && cached.goal === goal && cached.refDate === refDate) {
    return cached.summary;
  }

  const totalExpected = Number(live.totalExpected) || 0;
  const totalCollected = Number(live.totalCollected) || 0;
  const collectedFromSheet = Number(live.collectedFromSheet) || 0;
  const collectedFromTreasury = Number(live.collectedFromTreasury) || 0;
  const remainingToTarget = Math.max(0, goal - totalCollected);
  const collectionRate =
    totalExpected > 0 ? totalCollected / totalExpected : 0;

  const customers = (Array.isArray(live.customers) ? live.customers : []).map(
    (c: any) => ({
      customerName: String(c.customerName || ""),
      normalizedName: String(
        c.normalizedName || normalizeArabicName(c.customerName || ""),
      ),
      currentBalance: Number(c.currentBalance) || 0,
      expectedAmount: Number(c.expectedAmount) || 0,
      collectedFromSheet: Number(c.collectedFromSheet) || 0,
      collectedFromTreasury: Number(c.collectedFromTreasury) || 0,
      totalCollected: Number(c.totalCollected) || 0,
      dueDate: String(c.dueDate || ""),
      rate: Number(c.rate) || 0,
      status: String(c.status || "لم يسدد"),
      remaining: Number(c.remaining) || 0,
      notes: String(c.notes || ""),
      isPinned: Boolean(c.isPinned),
      isUnexpectedInflow: Boolean(c.isUnexpectedInflow),
      treasuryTransactions: Array.isArray(c.treasuryTransactions)
        ? c.treasuryTransactions
        : [],
    }),
  );

  const overdue = customers
    .filter(
      (c: any) =>
        c.dueDate &&
        refDate &&
        c.dueDate < refDate &&
        c.remaining > 0 &&
        c.expectedAmount > 0 &&
        c.rate < 0.9,
    )
    .map((c: any) => ({
      customerName: c.customerName,
      dueDate: c.dueDate,
      remaining: c.remaining,
      expected: c.expectedAmount,
      collected: c.totalCollected,
      currentBalance: c.currentBalance,
      rate: c.rate,
    }));

  const summary: ComputedCashflowSummary = {
    weekStart: String(live.weekStart || ""),
    weekEnd: String(live.weekEnd || ""),
    reportDate: refDate,
    weeklyGoal: goal,
    totalExpected,
    totalCollected,
    collectedFromSheet,
    collectedFromTreasury,
    remainingToTarget,
    collectionRate,
    goalRate: goal > 0 ? totalCollected / goal : 0,
    customerCount: customers.length,
    overdueCount: overdue.length,
    customers,
    overdue,
    unmatchedTreasuryTx: Array.isArray(live.unmatchedTreasuryTx)
      ? live.unmatchedTreasuryTx
      : [],
  };

  liveComputedCache.set(live, { goal, refDate, summary });
  return summary;
}

export function getComputedCashflow(
  context: AgentToolContext,
): ComputedCashflowSummary | null {
  const cf = context.datasets?.cashflow as any;
  const live = context.datasets?.liveCashflow as any;
  if (live && typeof live === "object" && Array.isArray(live.customers)) {
    const goal = getCashflowGoal(context, live);
    return buildSummaryFromLiveCashflow(live, goal, String(cf?.reportDate || ""));
  }
  if (!cf || typeof cf !== "object") return null;
  const goal = getCashflowGoal(context, cf);
  // Learned aliases from the unified long-term memory are part of the
  // cache key: a newly saved alias must change the matching result.
  const extraAliases = memoryAliasMap(context.longMemory);
  const aliasKey = JSON.stringify(extraAliases);
  const cached = computedCache.get(cf);
  if (cached && cached.goal === goal && cached.aliasKey === aliasKey) {
    return cached.summary;
  }
  const summary = computeCashflowSummary(cf, goal, extraAliases);
  computedCache.set(cf, { goal, aliasKey, summary });
  return summary;
}

function getEffectiveTotals(
  cf: any,
  weeklyGoal: number,
  computed?: ComputedCashflowSummary | null,
) {
  // Prefer the recomputed (matched) totals; fall back to the raw file totals
  // only if the matching computation is unavailable.
  const totalExpected =
    (computed?.totalExpected ?? Number(cf?.totalExpected)) || 0;
  const totalCollected =
    (computed?.totalCollected ?? Number(cf?.totalCollected)) || 0;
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
  const computed = getComputedCashflow(context);
  const { totalExpected, totalCollected, remainingToTarget, collectionRate } =
    getEffectiveTotals(cf, weeklyGoal, computed);
  const refDate = String(cf.reportDate || cf.weekStart || "");
  const customers = computed?.customers ?? (Array.isArray(cf.customers) ? cf.customers : []);
  const overdueList = computed?.overdue ?? [];
  const overdueCount = computed?.overdueCount ?? customers.filter(
    (c: any) =>
      c?.dueDate &&
      refDate &&
      String(c.dueDate) < refDate &&
      (Number(c.remaining) || 0) > 0 &&
      (Number(c.rate) || 0) < 0.9,
  ).length;
  const topOverdue = [...overdueList]
    .sort((a, b) => (Number(b.remaining) || 0) - (Number(a.remaining) || 0))
    .slice(0, 5)
    .map((o) => ({
      customerName: o.customerName,
      remaining: Math.round(Number(o.remaining) || 0),
      dueDate: o.dueDate,
    }));

  const txs = Array.isArray(cf.weeklyTreasuryTransactions)
    ? cf.weeklyTreasuryTransactions
    : [];
  const channels = computeTreasuryChannelBreakdown(txs);

  return {
    asOfDate: refDate,
    weekStart: String(cf.weekStart || ""),
    weekEnd: String(cf.weekEnd || ""),
    weeklyGoal,
    totalExpected,
    totalCollected,
    remainingToTarget,
    collectionRate,
    overdueCount,
    customerCount: customers.length,
    cashAmount: Math.round(channels.cash),
    walletAmount: Math.round(channels.wallet),
    bankAmount: Math.round(channels.bank),
    otherAmount: Math.round(channels.other),
    unmatchedCount: computed?.unmatchedTreasuryTx?.length ?? 0,
    topOverdue,
  };
}

export function scanCashflowAnomalies(
  context: AgentToolContext,
): AgentAnomaly[] {
  const cf = context.datasets?.cashflow as any;
  if (!cf || typeof cf !== "object") return [];

  const anomalies: AgentAnomaly[] = [];
  const computed = getComputedCashflow(context);
  const refDate = String(computed?.reportDate || cf.reportDate || cf.weekStart || "");
  const customers =
    computed?.customers ?? (Array.isArray(cf.customers) ? cf.customers : []);
  const masterCustomers = Array.isArray(cf.masterCustomers)
    ? cf.masterCustomers
    : [];
  const weeklyGoal = getCashflowGoal(context, cf);
  const { totalExpected, totalCollected, remainingToTarget } =
    getEffectiveTotals(cf, weeklyGoal, computed);

  // 1. Overdue customers, computed from the matched cashflow summary
  // (due date before the report date, still owing, <90% collected).
  // These are the cf_overdue_* anomalies get_cashflow_overdue filters on.
  const overdueList = computed?.overdue ?? [];
  for (const o of overdueList) {
    const slug = normalizeArabicName(o.customerName)
      .replace(/\s+/g, "_")
      .slice(0, 40);
    const collectedAmt = Number(o.collected) || 0;
    const hasPartial = collectedAmt > 0;
    anomalies.push({
      id: `cf_overdue_${computed?.weekStart || cf.weekStart || refDate}_${slug}`,
      section: "cashflow",
      category: "cashflow_overdue",
      severity: "warning",
      title: hasPartial
        ? `عميل متأخر عن الاستحقاق (سداد جزئي): ${o.customerName}`
        : `عميل متأخر عن الاستحقاق: ${o.customerName}`,
      message: hasPartial
        ? `العميل ${o.customerName} استحقاقه ${o.dueDate}؛ سدد ${Math.round(collectedAmt).toLocaleString("en-US")} ج.م والمتبقي عليه ${Math.round(o.remaining).toLocaleString("en-US")} ج.م من متوقع ${Math.round(o.expected).toLocaleString("en-US")} ج.م.`
        : `العميل ${o.customerName} متأخر عن موعد الاستحقاق ${o.dueDate}، والمتبقي عليه ${Math.round(o.remaining).toLocaleString("en-US")} ج.م من متوقع ${Math.round(o.expected).toLocaleString("en-US")} ج.م.`,
      entityName: String(o.customerName),
      customerName: String(o.customerName),
      date: o.dueDate,
      metricValue: o.remaining,
      baselineValue: o.expected,
      unit: "ج.م",
      route: "/cashflow",
      ...(hasPartial ? { meta: { collected: collectedAmt } } : {}),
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
    const computed = getComputedCashflow(context);
    const { totalExpected, totalCollected, remainingToTarget, collectionRate } =
      getEffectiveTotals(cf, weeklyGoal, computed);
    const customers =
      computed?.customers ?? (Array.isArray(cf.customers) ? cf.customers : []);
    const weekStart = computed?.weekStart || cf.weekStart;
    const weekEnd = computed?.weekEnd || cf.weekEnd;
    const limit = Math.max(1, Math.min(60, Number(args.limit) || 15));
    const sorted = [...customers]
      .sort(
        (a: any, b: any) =>
          (Number(b.remaining) || 0) - (Number(a.remaining) || 0),
      )
      .slice(0, limit);

    const table: ExportTableSpec = {
      title: `جدول التدفقات النقدية (${weekStart} إلى ${weekEnd})`,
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
      answer: `دورة الكاش فلو (${weekStart} إلى ${weekEnd}): المستهدف ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م، المتوقع تحصيله ${Math.round(totalExpected).toLocaleString("en-US")} ج.م، المحصل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م (${goalPct}% من المستهدف و${pct}% من المتوقع)، المتبقي للمستهدف ${Math.round(remainingToTarget).toLocaleString("en-US")} ج.م.`,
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

function buildCashflowOverdueResult(
  anomalies: AgentAnomaly[],
  cf: any,
  minRemaining = 0,
): AgentQueryResult {
  const overdue = anomalies
    .filter((a) => a.id.startsWith("cf_overdue_"))
    .filter((a) => (Number(a.metricValue) || 0) >= minRemaining);

  const names = overdue
    .map(
      (a) =>
        `${a.customerName || a.entityName} (استحقاق ${a.date}، متبقٍ ${Math.round(Number(a.metricValue) || 0).toLocaleString("en-US")} ج.م)`,
    )
    .join("، ");

  return {
    answer: overdue.length
      ? minRemaining > 0
        ? `يوجد ${overdue.length} عميل متأخر يبلغ المتبقي عليه ${Math.round(minRemaining).toLocaleString("en-US")} ج.م فأكثر في الكاش فلو: ${names}.`
        : `يوجد ${overdue.length} عميل متأخر عن موعد الاستحقاق في الكاش فلو: ${names}.`
      : minRemaining > 0
        ? `لا يوجد عملاء متأخرون يبلغ المتبقي عليهم ${Math.round(minRemaining).toLocaleString("en-US")} ج.م فأكثر في دورة الكاش فلو الحالية.`
        : "لا يوجد عملاء متأخرون عن السداد في دورة الكاش فلو الحالية.",
    source: "deterministic",
    section: "cashflow",
    anomalies: overdue,
    table: overdue.length
      ? {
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
        }
      : undefined,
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
}

function buildMasterItemsTable(
  title: string,
  sheetName: string,
  items: Array<{ customerName?: unknown; currentBalance?: unknown; dueDate?: unknown }>,
): ExportTableSpec | undefined {
  if (items.length === 0) return undefined;
  return {
    title,
    sheetName,
    columns: [
      { key: "customer", header: "العميل", type: "string", width: 30 },
      { key: "balance", header: "الرصيد الحالي", type: "currency", width: 16 },
      { key: "dueDate", header: "الاستحقاق", type: "date", width: 13 },
    ],
    rows: items.map((item) => ({
      customer: String(item.customerName || ""),
      balance: Number(item.currentBalance) || 0,
      dueDate: String(item.dueDate || ""),
    })),
    rowTones: items.map(() => "warning" as const),
  };
}

const CASHFLOW_ANOMALY_CATEGORY_LABELS: Record<string, string> = {
  negative_balance: "أرصدة سالبة/دائنة",
  khalis_nonzero: "عملاء خالص بأرصدة",
  pinned_gt_balance: "تثبيت > الرصيد الحي",
  overdue: "متأخرو الاستحقاق",
  weekly_goal_gap: "فجوة المستهدف",
};

function anomalyCategoryKey(a: AgentAnomaly): string {
  if (a.id.startsWith("cf_master_negative_")) return "negative_balance";
  if (a.id.startsWith("cf_master_khalis_")) return "khalis_nonzero";
  if (a.id.startsWith("cf_pinned_gt_bal_")) return "pinned_gt_balance";
  if (a.id.startsWith("cf_overdue_")) return "overdue";
  if (a.id.startsWith("cf_weekly_goal_gap_")) return "weekly_goal_gap";
  return "other";
}

const getCashflowOverdueTool: AgentToolDefinition = {
  name: "get_cashflow_overdue",
  section: "cashflow",
  description:
    "استعراض العملاء المتأخرين عن موعد الاستحقاق في الكاش فلو فقط (لا تستخدمها للأرصدة السالبة أو خالص أو أخطاء المثبتين).",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      minRemaining: {
        type: "number",
        description:
          "اختياري: عرض المتأخرين الذين يبلغ المتبقي عليهم هذا المبلغ فأكثر فقط.",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const anomalies = scanCashflowAnomalies(context);
    const cf = context.datasets?.cashflow as any;
    const minRemaining =
      Number(args?.minRemaining) > 0 ? Number(args.minRemaining) : 0;
    return buildCashflowOverdueResult(anomalies, cf, minRemaining);
  },
};

const getCashflowAnomaliesTool: AgentToolDefinition = {
  name: "get_cashflow_anomalies",
  section: "cashflow",
  description:
    "استعراض تنبيهات ومخالفات الكاش فلو وإرجاع الجدول المطابق لكل فئة: الأرصدة الدائنة/السالبة في الدليل (negative_balance)، عملاء خالص بأرصدة غير صفرية (khalis_nonzero)، تثبيت متوقع أكبر من الرصيد الحي (pinned_gt_balance)، المتأخرون (overdue)، فجوة المستهدف (weekly_goal_gap)، أو الكل (all).",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      category: {
        type: "string",
        description: "فئة التنبيه المطلوبة (الافتراضي all).",
        enum: [
          "negative_balance",
          "khalis_nonzero",
          "pinned_gt_balance",
          "overdue",
          "weekly_goal_gap",
          "all",
        ],
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const anomalies = scanCashflowAnomalies(context);
    const cf = context.datasets?.cashflow as any;
    const category =
      typeof args?.category === "string" && args.category.trim()
        ? args.category.trim()
        : "all";
    const citations = cf?.reportDate
      ? [
          {
            label: `كاش فلو ${cf.reportDate}`,
            section: "cashflow" as const,
            date: cf.reportDate,
          },
        ]
      : undefined;

    if (category === "overdue") {
      return buildCashflowOverdueResult(anomalies, cf, 0);
    }

    if (category === "negative_balance" || category === "khalis_nonzero") {
      const matched = anomalies.filter(
        (a) => anomalyCategoryKey(a) === category,
      );
      const items = matched.flatMap((a) =>
        Array.isArray(a.meta?.items)
          ? (a.meta.items as Array<{
              customerName?: unknown;
              currentBalance?: unknown;
              dueDate?: unknown;
            }>)
          : [],
      );
      const isNegative = category === "negative_balance";
      const title = isNegative
        ? "العملاء ذوو الأرصدة الدائنة/السالبة في الدليل"
        : 'عملاء "خالص" بأرصدة غير صفرية';
      const sheetName = isNegative ? "أرصدة دائنة سالبة" : "عملاء خالص";
      const emptyMsg = isNegative
        ? "لا يوجد عملاء بأرصدة دائنة/سالبة في دليل العملاء حالياً."
        : 'لا يوجد عملاء موسومون "خالص" ولديهم أرصدة غير صفرية حالياً.';

      return {
        answer: matched.length
          ? matched.map((a) => `${a.title}: ${a.message}`).join(" | ")
          : emptyMsg,
        source: "deterministic",
        section: "cashflow",
        anomalies: matched,
        table: buildMasterItemsTable(title, sheetName, items),
        citations,
      };
    }

    if (category === "pinned_gt_balance") {
      const pinned = anomalies.filter(
        (a) => anomalyCategoryKey(a) === "pinned_gt_balance",
      );
      return {
        answer: pinned.length
          ? `تم رصد ${pinned.length} عميل مثبت بمبلغ متوقع أكبر من رصيده الحي الفعلي.`
          : "لا توجد حالات تثبيت متوقع أكبر من الرصيد الحي حالياً.",
        source: "deterministic",
        section: "cashflow",
        anomalies: pinned,
        table: pinned.length
          ? {
              title: "تثبيت متوقع أكبر من الرصيد الحي",
              sheetName: "أخطاء المثبتين",
              columns: [
                { key: "customer", header: "العميل", type: "string", width: 28 },
                { key: "expected", header: "المتوقع المثبت", type: "currency", width: 16 },
                { key: "balance", header: "الرصيد الحي", type: "currency", width: 16 },
                { key: "diff", header: "الفرق", type: "currency", width: 15 },
              ],
              rows: pinned.map((a) => {
                const exp = Number(a.metricValue) || 0;
                const bal = Number(a.baselineValue) || 0;
                return {
                  customer: a.customerName || a.entityName || "",
                  expected: exp,
                  balance: bal,
                  diff: Math.max(0, exp - Math.max(0, bal)),
                };
              }),
              rowTones: pinned.map((a) => a.severity),
            }
          : undefined,
        citations,
      };
    }

    const filtered =
      category === "all"
        ? anomalies
        : anomalies.filter((a) => anomalyCategoryKey(a) === category);

    return {
      answer: filtered.length
        ? `تم رصد ${filtered.length} تنبيه في الكاش فلو (${filtered.filter((a) => a.severity === "warning" || a.severity === "danger").length} تحذير/حرج).`
        : "لا توجد تنبيهات نشطة في الكاش فلو حالياً.",
      source: "deterministic",
      section: "cashflow",
      anomalies: filtered.slice(0, 30),
      table: filtered.length
        ? {
            title: "تنبيهات ومخالفات الكاش فلو",
            sheetName: "تنبيهات الكاش فلو",
            columns: [
              { key: "severity", header: "الأولوية", type: "string", width: 10 },
              { key: "category", header: "الفئة", type: "string", width: 18 },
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
              category:
                CASHFLOW_ANOMALY_CATEGORY_LABELS[anomalyCategoryKey(a)] ||
                "كاش فلو",
              title: a.title,
              message: a.message,
            })),
            rowTones: filtered.slice(0, 40).map((a) => a.severity),
          }
        : undefined,
      citations,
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

const getCashflowChannelBreakdownTool: AgentToolDefinition = {
  name: "get_cashflow_channel_breakdown",
  section: "cashflow",
  description:
    "إرجاع تفصيل قنوات تحصيل الكاش فلو (كاش نقدي، محافظ إلكترونية مثل اتصالات/فودافون كاش/إنستاباي، بنوك، وأخرى)، الحركات غير المطابقة بالخزنة، ومقارنة الأسبوع السابق من الأرشيف.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      mode: {
        type: "string",
        enum: ["all", "channels", "history"],
        description:
          "نوع الاستعلام: channels لتقسيم كاش/محافظ/بنوك، history لمقارنة الأسبوع السابق، أو all لكليهما.",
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

    const mode =
      args.mode === "channels" || args.mode === "history" ? args.mode : "all";
    const weeklyGoal = getCashflowGoal(context, cf);
    const computed = getComputedCashflow(context);
    const { totalCollected } = getEffectiveTotals(cf, weeklyGoal, computed);
    const asOfDate = String(computed?.reportDate || cf.reportDate || cf.weekStart || "");
    const weekStart = String(computed?.weekStart || cf.weekStart || "");
    const weekEnd = String(computed?.weekEnd || cf.weekEnd || "");
    const txs = Array.isArray(cf.weeklyTreasuryTransactions)
      ? cf.weeklyTreasuryTransactions
      : [];
    const channels = computeTreasuryChannelBreakdown(txs);
    const unmatched = computed?.unmatchedTreasuryTx ?? [];

    const history = Array.isArray((context.datasets as any)?.cashflowHistory)
      ? (context.datasets as any).cashflowHistory
      : [];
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

    const historyText = prior
      ? (() => {
          const prevCollected = Number(prior.totalCollected) || 0;
          const diff = totalCollected - prevCollected;
          const pct =
            prevCollected > 0 ? ((diff / prevCollected) * 100).toFixed(1) : "0.0";
          return `مقارنة بالأسبوع السابق (${prior.weekLabel || prior.endDate}): ${Math.round(prevCollected).toLocaleString("en-US")} ج.م (فارق ${diff >= 0 ? "+" : ""}${Math.round(diff).toLocaleString("en-US")} ج.م / ${diff >= 0 ? "+" : ""}${pct}%).`;
        })()
      : "لا توجد دورة كاش فلو سابقة محفوظة للمقارنة (أرشيف الدورات فارغ).";

    const channelLine = `قنوات الخزنة (${txs.length} حركة بإجمالي ${Math.round(channels.total).toLocaleString("en-US")} ج.م): كاش نقدي ${Math.round(channels.cash).toLocaleString("en-US")} ج.م، محافظ إلكترونية ${Math.round(channels.wallet).toLocaleString("en-US")} ج.م، بنوك ${Math.round(channels.bank).toLocaleString("en-US")} ج.م${channels.other > 0 ? `، غير مصنف ${Math.round(channels.other).toLocaleString("en-US")} ج.م` : ""}. الحركات غير المطابقة: ${unmatched.length}.`;

    const answer =
      mode === "history"
        ? `تحصيل الكاش فلو هذا الأسبوع (${weekStart} إلى ${weekEnd}): المحصل ${Math.round(totalCollected).toLocaleString("en-US")} ج.م من مستهدف ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م. ${historyText}`
        : mode === "channels"
          ? `${channelLine} المحصل المحسوب للدورة: ${Math.round(totalCollected).toLocaleString("en-US")} ج.م.`
          : `${channelLine} المحصل المحسوب: ${Math.round(totalCollected).toLocaleString("en-US")} ج.م من مستهدف ${Math.round(weeklyGoal).toLocaleString("en-US")} ج.م. ${historyText}`;

    const rows = [
      { channel: "كاش نقدي", amount: channels.cash, share: channels.total ? channels.cash / channels.total : 0 },
      { channel: "محافظ إلكترونية", amount: channels.wallet, share: channels.total ? channels.wallet / channels.total : 0 },
      { channel: "بنوك", amount: channels.bank, share: channels.total ? channels.bank / channels.total : 0 },
      ...(channels.other > 0
        ? [{ channel: "أخرى / غير مصنفة", amount: channels.other, share: channels.total ? channels.other / channels.total : 0 }]
        : []),
      { channel: "الإجمالي (وارد الخزنة)", amount: channels.total, share: 1 },
    ];

    return {
      answer,
      source: "deterministic",
      section: "cashflow",
      kpis: [
        { label: "كاش نقدي", value: `${Math.round(channels.cash).toLocaleString("en-US")} ج.م`, rawValue: channels.cash, tone: "info" },
        { label: "محافظ إلكترونية", value: `${Math.round(channels.wallet).toLocaleString("en-US")} ج.م`, rawValue: channels.wallet, tone: "info" },
        { label: "بنوك", value: `${Math.round(channels.bank).toLocaleString("en-US")} ج.م`, rawValue: channels.bank, tone: "info" },
        { label: "غير مطابق", value: String(unmatched.length), rawValue: unmatched.length, tone: unmatched.length > 0 ? "warning" : "success" },
      ],
      table: {
        title: `قنوات تحصيل الكاش فلو (${weekStart} إلى ${weekEnd})`,
        sheetName: "قنوات الكاش فلو",
        columns: [
          { key: "channel", header: "القناة", type: "string", width: 22 },
          { key: "amount", header: "المبلغ", type: "currency", width: 16 },
          { key: "share", header: "النسبة", type: "percent", width: 12 },
        ],
        rows,
      },
      meta: {
        sources: [{ source: "cashflow", asOfDate }],
        channelTotals: {
          cash: channels.cash,
          wallet: channels.wallet,
          bank: channels.bank,
          other: channels.other,
          total: channels.total,
        },
        unmatchedCount: unmatched.length,
        hasPriorCycle: Boolean(prior),
        // Expose explicit bucket breakdown of tx types for debugging/transparency
        txBuckets: txs.slice(0, 100).map((t: any) => ({
          type: String(t?.type || ""),
          bucket: classifyTreasuryChannel(t?.type),
          amount: Number(t?.amount) || 0,
        })),
      },
      citations: asOfDate
        ? [{ label: `كاش فلو ${asOfDate}`, section: "cashflow", date: asOfDate }]
        : undefined,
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
      getCashflowChannelBreakdownTool,
      getCashflowOverdueTool,
      getCashflowAnomaliesTool,
      proposeCashflowGoalTool,
    ];
  },
};
