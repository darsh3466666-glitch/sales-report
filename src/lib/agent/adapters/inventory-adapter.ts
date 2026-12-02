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

// Must stay strictly synchronized with public/inventory-app/index.html EXCLUDED_KEYWORDS
export const INVENTORY_EXCLUDED_KEYWORDS = [
  "تصنيع",
  "عمال",
  "نقل",
  "مصاريف نقل",
  "أجور عمال",
  "أجور تصنيع",
  "مصنعية",
  "أجور نقل",
] as const;

export function isExcludedInventoryItem(
  name?: string | null,
  group?: string | null,
): boolean {
  const text = `${name || ""} ${group || ""}`.trim();
  if (!text) return false;
  return INVENTORY_EXCLUDED_KEYWORDS.some((kw) => text.includes(kw));
}

function isBagOrPieceUnit(item: {
  is_feed?: boolean;
  unit?: string;
  name?: string;
}): boolean {
  if (item.is_feed === false) return true;
  const u = String(item.unit || "").trim();
  const n = String(item.name || "").trim();
  return (
    u.includes("شكار") ||
    u.includes("قطع") ||
    u.includes("عدد") ||
    u.includes("بكت") ||
    n.includes("شكاير")
  );
}

function getFilteredInventory(rawInv: any) {
  if (!rawInv || typeof rawInv !== "object") return null;

  const inventory = Array.isArray(rawInv.inventory)
    ? rawInv.inventory.filter(
        (i: any) => !isExcludedInventoryItem(i?.name, i?.group),
      )
    : [];
  const invoiceItems = Array.isArray(rawInv.invoices?.items)
    ? rawInv.invoices.items.filter(
        (i: any) => !isExcludedInventoryItem(i?.name, ""),
      )
    : [];
  const whItems = Array.isArray(rawInv.stock_evaluation?.warehouse_items)
    ? rawInv.stock_evaluation.warehouse_items.filter(
        (i: any) => !isExcludedInventoryItem(i?.name, i?.group),
      )
    : [];
  const evalAlerts = Array.isArray(rawInv.stock_evaluation?.alerts)
    ? rawInv.stock_evaluation.alerts.filter(
        (a: any) => !isExcludedInventoryItem(a?.name, a?.group),
      )
    : [];
  const reconItems = Array.isArray(rawInv.reconciliations?.items)
    ? rawInv.reconciliations.items.filter(
        (r: any) => !isExcludedInventoryItem(r?.name, r?.category),
      )
    : [];

  return {
    generatedAt: String(rawInv.generated_at || rawInv.print_date || ""),
    inventory,
    invoiceItems,
    whItems,
    evalAlerts,
    reconItems,
    reconSummary: rawInv.reconciliations?.summary || {},
    stats: rawInv.stats || {},
  };
}

export function buildInventoryDigest(
  context: AgentToolContext,
): CompactContextDigest["inventory"] | null {
  const data = getFilteredInventory(context.datasets?.inventory);
  if (!data) return null;

  const criticalItems = data.inventory.filter(
    (i: any) => !i.eval_excluded && i.stock_status === "critical",
  );
  const lowItems = data.inventory.filter(
    (i: any) => !i.eval_excluded && i.stock_status === "low",
  );

  const alertPool = data.evalAlerts.length
    ? data.evalAlerts
    : [...criticalItems, ...lowItems];

  return {
    generatedAt: data.generatedAt,
    itemCount: data.inventory.length,
    criticalCount: criticalItems.length,
    lowCount: lowItems.length,
    shortageAvgKgPerTon:
      data.reconSummary?.avg_kg_per_ton !== undefined
        ? Number(data.reconSummary.avg_kg_per_ton)
        : undefined,
    alerts: alertPool.slice(0, 10).map((a: any) => ({
      item: String(a.name || ""),
      status: String(a.stock_status || ""),
      daysCover: Number(a.coverage_days) || 0,
      deficitKg: Number(a.deficit_for_lead) || 0,
    })),
  };
}

export function scanInventoryAnomalies(
  context: AgentToolContext,
): AgentAnomaly[] {
  const data = getFilteredInventory(context.datasets?.inventory);
  if (!data) return [];

  const anomalies: AgentAnomaly[] = [];
  const dateTag = data.generatedAt.slice(0, 10) || "latest";
  const slug = (s: string) =>
    normalizeArabicName(s).replace(/\s+/g, "_").slice(0, 40) || "item";

  const alertedCodesOrNames = new Set<string>();

  // 1. Critical & low stock alerts (merge stock_evaluation.alerts + inventory critical/low)
  const stockAlertSource = new Map<string, any>();
  for (const a of data.evalAlerts) {
    if (!a?.name) continue;
    stockAlertSource.set(String(a.code || normalizeArabicName(a.name)), a);
  }
  for (const i of data.inventory) {
    if (i?.eval_excluded) continue;
    if (i?.stock_status === "critical" || i?.stock_status === "low") {
      const k = String(i.code || normalizeArabicName(i.name));
      if (!stockAlertSource.has(k)) stockAlertSource.set(k, i);
    }
  }

  for (const item of stockAlertSource.values()) {
    const isCritical =
      item.stock_status === "critical" || Number(item.balance) <= 0;
    const cov = Number(item.coverage_days);
    const lead = Number(item.lead_days) || 0;
    const bal = Number(item.balance) || 0;
    const rate = Number(item.daily_rate) || 0;
    const deficit = Number(item.deficit_for_lead) || 0;
    const refill = Number(item.recommended_refill_qty) || 0;
    const unit = String(item.unit || "كيلو");

    alertedCodesOrNames.add(normalizeArabicName(item.name));
    anomalies.push({
      id: `inv_stock_${dateTag}_${slug(item.name)}`,
      section: "inventory",
      category: "inventory",
      severity: isCritical ? "danger" : "warning",
      title: `${isCritical ? "مخزون حرج" : "مخزون منخفض"}: ${item.name}`,
      message: `الرصيد ${bal.toLocaleString("en-US")} ${unit}، معدل السحب ${rate.toFixed(1)}/يوم، يكفي ${Number.isFinite(cov) ? cov.toFixed(1) : "0"} يوم (زمن التوريد ${lead} يوم).${deficit > 0 ? ` عجز التوريد ${Math.round(deficit).toLocaleString("en-US")} ${unit}` : ""}${refill > 0 ? ` | الكمية المقترحة للطلب: ${Math.round(refill).toLocaleString("en-US")} ${unit}.` : ""}`,
      entityName: String(item.name),
      productName: String(item.name),
      date: dateTag,
      metricValue: Number.isFinite(cov) ? cov : 0,
      baselineValue: lead,
      unit: "يوم",
      route: "/inventory",
      meta: {
        balance: bal,
        dailyRate: rate,
        coverageDays: cov,
        leadDays: lead,
        deficitForLead: deficit,
        recommendedRefillQty: refill,
        itemUnit: unit,
      },
    });
  }

  // 2. Near-lead items (coverage_days <= lead_days + 1.5 and not already alerted)
  for (const item of data.inventory) {
    if (item?.eval_excluded || item?.stock_status === "inactive") continue;
    const norm = normalizeArabicName(item.name || "");
    if (!norm || alertedCodesOrNames.has(norm)) continue;

    const rate = Number(item.daily_rate) || 0;
    const lead = Number(item.lead_days) || 0;
    const cov =
      item.coverage_days === null || item.coverage_days === undefined
        ? NaN
        : Number(item.coverage_days);
    if (rate > 0 && lead > 0 && Number.isFinite(cov) && cov <= lead + 1.5) {
      anomalies.push({
        id: `inv_near_lead_${dateTag}_${slug(item.name)}`,
        section: "inventory",
        category: "inventory",
        severity: "info",
        title: `قرب حد التوريد: ${item.name} (${cov.toFixed(1)} يوم)`,
        message: `الرصيد ${(Number(item.balance) || 0).toLocaleString("en-US")} ${item.unit || "كيلو"} يكفي ${cov.toFixed(1)} يوم مقابل مهلة توريد ${lead} يوم (استهلاك يومي ${rate.toFixed(1)}).`,
        entityName: String(item.name),
        productName: String(item.name),
        date: dateTag,
        metricValue: cov,
        baselineValue: lead,
        unit: "يوم",
        route: "/inventory",
        meta: { balance: item.balance, dailyRate: rate, leadDays: lead },
      });
    }
  }

  // 3. Reconciliation shortages (strictly separating kg/feed vs bags/pieces!)
  for (const rec of data.reconItems) {
    if (!rec?.name) continue;
    if (
      rec.status !== "عجز" &&
      !(
        Number(rec.diff) > 0 &&
        String(rec.shortage_level || "").length > 0 &&
        rec.raw_diff < 0
      )
    ) {
      continue;
    }
    const level = String(rec.shortage_level || "");
    if (level !== "high" && level !== "moderate") continue;

    const isBags = isBagOrPieceUnit(rec);
    const diff = Number(rec.diff) || 0;
    const kgPerTon = Number(rec.kg_per_ton) || 0;
    const unitLabel = isBags
      ? String(rec.unit || "قطعة")
      : String(rec.unit || "كيلو");

    anomalies.push({
      id: `inv_recon_${dateTag}_${slug(rec.name)}`,
      section: "inventory",
      category: "inventory",
      severity: level === "high" ? "danger" : "warning",
      title: `عجز تسوية (${level === "high" ? "مرتفع" : "متوسط"}): ${rec.name}`,
      message: isBags
        ? `عجز ${diff.toLocaleString("en-US")} ${unitLabel} (شكائر/مستلزمات — لا يُجمع مع عجز الخامات بالكيلو). آخر تسوية: ${String(rec.last_tasweya_date || "").slice(0, 10)}.`
        : `عجز ${diff.toLocaleString("en-US")} ${unitLabel} بمعدل ${kgPerTon.toFixed(2)} كجم/طن (الحد الآمن ${rec.threshold_safe ?? 0} / المرتفع ${rec.threshold_high ?? 0}).`,
      entityName: String(rec.name),
      productName: String(rec.name),
      date: String(rec.last_tasweya_date || dateTag).slice(0, 10),
      metricValue: isBags ? diff : kgPerTon,
      baselineValue: isBags
        ? undefined
        : Number(rec.threshold_high) || undefined,
      unit: isBags ? unitLabel : "كجم/طن",
      route: "/inventory",
      meta: {
        isBags,
        diff,
        kgPerTon,
        shortagePct: rec.shortage_pct,
        currentStockBalance: rec.current_stock_balance,
      },
    });
  }

  // 4. Purchase/invoice price drift > 10%
  for (const invItem of data.invoiceItems) {
    if (!invItem?.name) continue;
    const avgP = Number(invItem.avg_price) || 0;
    const latestP = Number(invItem.latest_price) || 0;
    if (avgP <= 0 || latestP <= 0) continue;
    const driftPct = ((latestP - avgP) / avgP) * 100;
    if (Math.abs(driftPct) > 10) {
      const roundedDrift = Math.round(driftPct * 10) / 10;
      anomalies.push({
        id: `inv_price_drift_${dateTag}_${slug(invItem.name)}`,
        section: "inventory",
        category: "inventory",
        severity: "warning",
        title: `تغير سعر فاتورة (${roundedDrift > 0 ? "+" : ""}${roundedDrift}%): ${invItem.name}`,
        message: `أحدث سعر ${latestP.toLocaleString("en-US")} ج.م مقابل المتوسط التاريخي ${avgP.toFixed(2)} ج.م.`,
        entityName: String(invItem.name),
        productName: String(invItem.name),
        date: dateTag,
        metricValue: latestP,
        baselineValue: Math.round(avgP * 100) / 100,
        deviationPct: roundedDrift,
        unit: "ج.م",
        route: "/inventory",
      });
    }
  }

  // 5. Idle active items (daily_rate === 0 && balance >= 50)
  const idleItems = data.inventory.filter(
    (i: any) =>
      !i?.eval_excluded &&
      i?.stock_status !== "inactive" &&
      (Boolean(i?.is_idle) ||
        ((Number(i?.daily_rate) || 0) === 0 &&
          (Number(i?.balance) || 0) >= 50)),
  );
  if (idleItems.length > 0) {
    const preview = idleItems
      .slice(0, 4)
      .map(
        (i: any) =>
          `${i.name} (${(Number(i.balance) || 0).toLocaleString("en-US")} ${i.unit || ""})`,
      )
      .join("، ");
    anomalies.push({
      id: `inv_idle_items_${dateTag}`,
      section: "inventory",
      category: "inventory",
      severity: "info",
      title: `أصناف راكدة بدون سحب 30 يوم (${idleItems.length} أصناف)`,
      message: `أرصدة نشطة دون حركة سحب خلال آخر 30 يوم: ${preview}.`,
      date: dateTag,
      metricValue: idleItems.length,
      unit: "صنف",
      route: "/inventory",
      meta: {
        items: idleItems.map((i: any) => ({
          name: i.name,
          balance: i.balance,
          unit: i.unit,
        })),
      },
    });
  }

  return anomalies;
}

const getInventoryStatusTool: AgentToolDefinition = {
  name: "get_inventory_status",
  section: "inventory",
  description:
    "إرجاع أرصدة المخزون، أيام التغطية، الأصناف الحرجة والمنخفضة، وكميات إعادة الطلب الموصى بها (بعد استبعاد بنود النقل/العمال/التصنيع).",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      itemName: {
        type: "string",
        description: "اسم صنف محدد للبحث (اختياري).",
      },
      onlyAlerts: {
        type: "boolean",
        description: "عرض الأصناف الحرجة والمنخفضة فقط.",
      },
    },
  },
  execute(args, context): AgentQueryResult {
    const data = getFilteredInventory(context.datasets?.inventory);
    if (!data) {
      return {
        answer: "البيان غير متوفر: بيانات المخزون غير محملة.",
        source: "deterministic",
        section: "inventory",
      };
    }

    const itemQuery =
      typeof args.itemName === "string" ? args.itemName.trim() : "";
    const qNorm = normalizeArabicName(itemQuery);
    let items = data.inventory.filter(
      (i: any) => i.stock_status !== "inactive",
    );

    if (qNorm) {
      items = items.filter((i: any) =>
        normalizeArabicName(i.name || "").includes(qNorm),
      );
    } else if (args.onlyAlerts) {
      items = items.filter(
        (i: any) =>
          !i.eval_excluded &&
          (i.stock_status === "critical" ||
            i.stock_status === "low" ||
            (Number(i.coverage_days) > 0 &&
              Number(i.coverage_days) <= (Number(i.lead_days) || 0) + 1.5)),
      );
    }

    items.sort((a: any, b: any) => {
      const ca = a.coverage_days ?? 9999;
      const cb = b.coverage_days ?? 9999;
      return ca - cb;
    });

    const critCount = data.inventory.filter(
      (i: any) => !i.eval_excluded && i.stock_status === "critical",
    ).length;
    const lowCount = data.inventory.filter(
      (i: any) => !i.eval_excluded && i.stock_status === "low",
    ).length;

    const table: ExportTableSpec = {
      title: qNorm
        ? `رصيد وتغطية الصنف: ${itemQuery}`
        : "تقرير أرصدة المخزون وأيام التغطية",
      subtitle: `تحديث ${data.generatedAt}`,
      sheetName: "المخزون والتغطية",
      columns: [
        { key: "name", header: "الصنف", type: "string", width: 26 },
        { key: "balance", header: "الرصيد", type: "number", width: 13 },
        { key: "unit", header: "الوحدة", type: "string", width: 10 },
        { key: "dailyRate", header: "السحب اليومي", type: "number", width: 14 },
        { key: "coverage", header: "التغطية (يوم)", type: "number", width: 13 },
        { key: "refill", header: "مقترح الطلب", type: "number", width: 14 },
        { key: "status", header: "الحالة", type: "string", width: 12 },
      ],
      rows: items.slice(0, 35).map((i: any) => ({
        name: String(i.name),
        balance: Number(i.balance) || 0,
        unit: String(i.unit || "كيلو"),
        dailyRate: Math.round((Number(i.daily_rate) || 0) * 100) / 100,
        coverage:
          i.coverage_days === null || i.coverage_days === undefined
            ? null
            : Number(i.coverage_days),
        refill: Math.round((Number(i.recommended_refill_qty) || 0) * 100) / 100,
        status: String(i.stock_status_label || i.stock_status || ""),
      })),
      rowTones: items
        .slice(0, 35)
        .map((i: any) =>
          i.stock_status === "critical"
            ? "danger"
            : i.stock_status === "low"
              ? "warning"
              : undefined,
        ),
    };

    return {
      answer: qNorm
        ? items.length
          ? `الصنف ${items[0].name}: الرصيد ${(Number(items[0].balance) || 0).toLocaleString("en-US")} ${items[0].unit || "كيلو"}، السحب اليومي ${(Number(items[0].daily_rate) || 0).toFixed(1)}، يكفي ${items[0].coverage_days ?? "غير محدد"} يوم (${items[0].stock_status_label || items[0].stock_status}).`
          : `البيان غير متوفر: لم يتم العثور على الصنف "${itemQuery}" في المخزون.`
        : `حالة المخزون (${data.generatedAt}): ${data.inventory.length} صنف نشط بعد استبعاد البنود الخدمية، منها ${critCount} حرج و${lowCount} منخفض التغطية.`,
      source: "deterministic",
      section: "inventory",
      kpis: [
        {
          label: "إجمالي الأصناف",
          value: String(data.inventory.length),
          rawValue: data.inventory.length,
          tone: "info",
        },
        {
          label: "أصناف حرجة",
          value: String(critCount),
          rawValue: critCount,
          tone: critCount > 0 ? "danger" : "success",
        },
        {
          label: "أصناف منخفضة",
          value: String(lowCount),
          rawValue: lowCount,
          tone: lowCount > 0 ? "warning" : "success",
        },
      ],
      table,
      citations: [
        {
          label: `المخزون ${data.generatedAt.slice(0, 10)}`,
          section: "inventory",
          date: data.generatedAt.slice(0, 10),
        },
      ],
      actions: [
        { type: "navigate", label: "فتح إدارة المخزون", to: "/inventory" },
      ],
    };
  },
};

const getInventoryReconciliationsTool: AgentToolDefinition = {
  name: "get_inventory_reconciliations",
  section: "inventory",
  description:
    "عرض تقرير تسويات المخزون (العجز والزيادة) مع الفصل التام بين الخامات بالكيلو والشكائر بالقطعة، وتغيرات أسعار الفواتير.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {},
  },
  execute(_args, context): AgentQueryResult {
    const data = getFilteredInventory(context.datasets?.inventory);
    if (!data) {
      return {
        answer: "البيان غير متوفر: بيانات التسويات غير محملة.",
        source: "deterministic",
        section: "inventory",
      };
    }

    const sum = data.reconSummary || {};
    const shortageFeedKg =
      Number(sum.total_shortage_feed_kg ?? sum.total_shortage_kg) || 0;
    const shortagePieces = Number(sum.total_shortage_pieces) || 0;
    const avgKgPerTon = Number(sum.avg_kg_per_ton) || 0;

    const shortages = data.reconItems
      .filter((r: any) => r.status === "عجز")
      .sort((a: any, b: any) => (Number(b.diff) || 0) - (Number(a.diff) || 0));

    const table: ExportTableSpec = {
      title: "تفاصيل عجز التسويات والجرد",
      subtitle: `خامات/أعلاف: ${shortageFeedKg.toLocaleString("en-US")} كجم | شكاير: ${shortagePieces.toLocaleString("en-US")} قطعة`,
      sheetName: "عجز التسويات",
      columns: [
        { key: "name", header: "الصنف", type: "string", width: 26 },
        { key: "groupType", header: "التصنيف", type: "string", width: 14 },
        { key: "diff", header: "كمية العجز", type: "number", width: 13 },
        { key: "unit", header: "الوحدة", type: "string", width: 10 },
        { key: "kgPerTon", header: "كجم/طن", type: "number", width: 12 },
        { key: "level", header: "المستوى", type: "string", width: 14 },
      ],
      rows: shortages.map((r: any) => ({
        name: String(r.name),
        groupType: isBagOrPieceUnit(r) ? "شكائر/قطع" : "خامات/أعلاف",
        diff: Number(r.diff) || 0,
        unit: String(r.unit || ""),
        kgPerTon: isBagOrPieceUnit(r) ? null : Number(r.kg_per_ton) || 0,
        level: String(r.shortage_level_label || r.shortage_level || ""),
      })),
      rowTones: shortages.map((r: any) =>
        r.shortage_level === "high"
          ? "danger"
          : r.shortage_level === "moderate"
            ? "warning"
            : undefined,
      ),
    };

    return {
      answer: `ملخص التسويات (${sum.total_items_with_tasweya ?? data.reconItems.length} صنف، ${sum.total_tasweyat_count ?? 0} تسوية): عجز الخامات والأعلاف ${shortageFeedKg.toLocaleString("en-US")} كجم (متوسط ${avgKgPerTon} كجم/طن)، وعجز الشكاير والمستلزمات بشكل منفصل ${shortagePieces.toLocaleString("en-US")} قطعة (${sum.high_shortage_items_count ?? 0} عجز مرتفع).`,
      source: "deterministic",
      section: "inventory",
      kpis: [
        {
          label: "عجز الخامات (كجم)",
          value: `${shortageFeedKg.toLocaleString("en-US")} كجم`,
          rawValue: shortageFeedKg,
          tone: "danger",
        },
        {
          label: "عجز الشكاير (قطعة)",
          value: `${shortagePieces.toLocaleString("en-US")} ق`,
          rawValue: shortagePieces,
          tone: "warning",
        },
        {
          label: "متوسط العجز/طن",
          value: `${avgKgPerTon} كجم/طن`,
          rawValue: avgKgPerTon,
          tone: avgKgPerTon > 10 ? "warning" : "info",
        },
      ],
      table,
      citations: [
        {
          label: `تسويات المخزون`,
          section: "inventory",
          date: data.generatedAt.slice(0, 10),
        },
      ],
    };
  },
};

export const inventoryAdapter: SectionAdapter = {
  id: "inventory",
  label: "المخزون والتسويات",
  description:
    "أرصدة المخازن، أيام التغطية، عجز التسويات بالكيلو والشكاير، وتغير أسعار الفواتير",
  route: "/inventory",
  supportsDataRefresh: true,
  scanAnomalies(context: AgentToolContext): AgentAnomaly[] {
    return scanInventoryAnomalies(context);
  },
  buildDigest(context: AgentToolContext) {
    return buildInventoryDigest(context) ?? null;
  },
  getTools(): AgentToolDefinition[] {
    return [getInventoryStatusTool, getInventoryReconciliationsTool];
  },
};
