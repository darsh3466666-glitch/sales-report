import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpLeft,
  Check,
  Clock,
  Copy,
  Download,
  Eye,
  EyeOff,
  Info,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import { toast } from "sonner";
import type {
  AgentAnomaly,
  AlertAcksMap,
  AlertSeverity,
  AnomalyCategory,
  ExportTableSpec,
  LocalSecretsVault,
} from "@/lib/agent/types";
import {
  getAgentAnomalies,
  refreshAgentSection,
  subscribeAgentHub,
} from "@/lib/agent/data-hub";
import {
  acknowledgeAlert,
  fetchAlertAcks,
  getLocalAlertAcks,
  subscribeAlertAcks,
  unacknowledgeAlert,
} from "@/lib/agent/settings-sync";
import {
  getUnlockedVaultSync,
  tryAutoUnlockVault,
} from "@/lib/agent/vault-crypto";
import { sendTelegramAlert } from "@/lib/agent/llm-client";
import { exportTableToExcel } from "@/lib/export-workbook";
import { fmtNumber } from "@/lib/formatters";
import {
  copyWhatsAppSummary,
  formatAnomaliesForWhatsApp,
  formatSingleAnomalyForWhatsApp,
} from "./WhatsAppShareHelper";

export type AlertsSectionFilter =
  | "all"
  | "pricing_units"
  | "credit_recon"
  | "cashflow"
  | "inventory";

export type AlertsSeverityFilter = "all" | AlertSeverity;

export interface AlertsTabProps {
  readOnlyMode?: boolean;
  onExplainWithAi: (anomaly: AgentAnomaly) => void;
  onCloseDrawer?: () => void;
  onCountChange?: (activeCount: number, dangerCount: number) => void;
}

const SECTION_FILTERS: Array<{ id: AlertsSectionFilter; label: string }> = [
  { id: "all", label: "الكل" },
  { id: "pricing_units", label: "أسعار/وحدات" },
  { id: "credit_recon", label: "ائتمان واتزان" },
  { id: "cashflow", label: "كاش فلو" },
  { id: "inventory", label: "مخزون" },
];

const SEVERITY_FILTERS: Array<{ id: AlertsSeverityFilter; label: string }> = [
  { id: "all", label: "كل الدرجات" },
  { id: "danger", label: "حرج" },
  { id: "warning", label: "تحذير" },
  { id: "info", label: "ملاحظات" },
];

const CATEGORY_LABELS: Record<AnomalyCategory, string> = {
  unit_error: "خطأ وحدة / سعر شاذ",
  price_deviation: "انحراف سعر",
  market_shift: "تحرك سوق جماعي",
  stop_supply: "إيقاف توريد",
  vip_churn: "تراجع عميل VIP",
  reconciliation: "فرق اتزان",
  cashflow: "كاش فلو",
  inventory: "مخزون",
};

const SEVERITY_ORDER: Record<AlertSeverity, number> = {
  danger: 0,
  warning: 1,
  info: 2,
};

function matchesSectionFilter(
  anomaly: AgentAnomaly,
  filter: AlertsSectionFilter,
): boolean {
  if (filter === "all") return true;
  if (filter === "pricing_units") {
    return (
      anomaly.category === "unit_error" ||
      anomaly.category === "price_deviation" ||
      anomaly.category === "market_shift" ||
      anomaly.section === "pricing"
    );
  }
  if (filter === "credit_recon") {
    return (
      anomaly.category === "stop_supply" ||
      anomaly.category === "vip_churn" ||
      anomaly.category === "reconciliation"
    );
  }
  if (filter === "cashflow") {
    return anomaly.section === "cashflow" || anomaly.category === "cashflow";
  }
  if (filter === "inventory") {
    return anomaly.section === "inventory" || anomaly.category === "inventory";
  }
  return true;
}

function getTargetRoute(anomaly: AgentAnomaly): {
  to: string;
  search?: Record<string, string>;
} {
  if (anomaly.route) {
    return { to: anomaly.route, search: anomaly.routeQuery };
  }
  if (anomaly.section === "cashflow" || anomaly.category === "cashflow") {
    return { to: "/cashflow" };
  }
  if (anomaly.section === "inventory" || anomaly.category === "inventory") {
    return { to: "/inventory" };
  }
  return { to: "/dashboard", search: anomaly.routeQuery };
}

function extractUnitHint(anomaly: AgentAnomaly): {
  correctedPrice?: number;
  factor?: number;
} {
  const meta = anomaly.meta ?? {};
  const rawPrice =
    meta.correctedUnitPrice ??
    meta.suspectedUnitPrice ??
    meta.suggestedPrice ??
    meta.correctedPrice ??
    meta.suggestedUnitPrice;
  const rawFactor = meta.factor ?? meta.scaleFactor ?? meta.ratio;
  const correctedPrice =
    typeof rawPrice === "number" && Number.isFinite(rawPrice) && rawPrice > 0
      ? rawPrice
      : undefined;
  const factor =
    typeof rawFactor === "number" && Number.isFinite(rawFactor) && rawFactor > 0
      ? rawFactor
      : undefined;
  return { correctedPrice, factor };
}

export function AlertsTab({
  readOnlyMode = false,
  onExplainWithAi,
  onCloseDrawer,
  onCountChange,
}: AlertsTabProps) {
  const navigate = useNavigate();
  const [anomalies, setAnomalies] = useState<AgentAnomaly[]>([]);
  const [acks, setAcks] = useState<AlertAcksMap>(() => getLocalAlertAcks());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [sectionFilter, setSectionFilter] =
    useState<AlertsSectionFilter>("all");
  const [severityFilter, setSeverityFilter] =
    useState<AlertsSeverityFilter>("all");
  const [showAcknowledged, setShowAcknowledged] = useState(false);
  const [vault, setVault] = useState<LocalSecretsVault | null>(() =>
    getUnlockedVaultSync(),
  );

  const loadAnomalies = useCallback(async () => {
    try {
      const list = await getAgentAnomalies();
      setAnomalies(Array.isArray(list) ? list : []);
    } catch {
      // Keep previous list on transient error
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAnomalies();
    void fetchAlertAcks().then(setAcks).catch(() => {});
    void tryAutoUnlockVault().then((v) => {
      if (v) setVault(v);
    });

    const unsubHub = subscribeAgentHub(() => {
      void loadAnomalies();
    });
    const unsubAcks = subscribeAlertAcks((next) => {
      setAcks(next);
    });
    const onVaultChange = () => {
      setVault(getUnlockedVaultSync());
    };
    window.addEventListener("agent:vault-changed", onVaultChange);

    return () => {
      unsubHub();
      unsubAcks();
      window.removeEventListener("agent:vault-changed", onVaultChange);
    };
  }, [loadAnomalies]);

  const sortedAnomalies = useMemo(() => {
    return [...anomalies].sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sevDiff !== 0) return sevDiff;
      return Math.abs(b.deviationPct ?? 0) - Math.abs(a.deviationPct ?? 0);
    });
  }, [anomalies]);

  const { activeCount, dangerCount, ackCount } = useMemo(() => {
    let active = 0;
    let danger = 0;
    let acked = 0;
    for (const a of sortedAnomalies) {
      if (acks[a.id]) {
        acked++;
      } else {
        active++;
        if (a.severity === "danger") danger++;
      }
    }
    return { activeCount: active, dangerCount: danger, ackCount: acked };
  }, [sortedAnomalies, acks]);

  useEffect(() => {
    onCountChange?.(activeCount, dangerCount);
  }, [activeCount, dangerCount, onCountChange]);

  const filteredAnomalies = useMemo(() => {
    return sortedAnomalies.filter((item) => {
      const isAcked = Boolean(acks[item.id]);
      if (!showAcknowledged && isAcked) return false;
      if (severityFilter !== "all" && item.severity !== severityFilter) {
        return false;
      }
      return matchesSectionFilter(item, sectionFilter);
    });
  }, [
    sortedAnomalies,
    acks,
    showAcknowledged,
    severityFilter,
    sectionFilter,
  ]);

  const hasTelegram = Boolean(
    !readOnlyMode && vault?.telegramBotToken && vault?.telegramChatId,
  );
  const canUseAi = Boolean(vault?.apiKey);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshAgentSection();
      await loadAnomalies();
      toast.success("تم تحديث فحص التنبيهات");
    } catch {
      toast.error("تعذر تحديث التنبيهات");
    } finally {
      setRefreshing(false);
    }
  };

  const handleAck = async (
    id: string,
    status: "acknowledged" | "snoozed" | "resolved",
  ) => {
    try {
      const updated = await acknowledgeAlert(id, status, undefined, 24);
      setAcks(updated);
      window.dispatchEvent(
        new CustomEvent("agent:acks-changed", { detail: updated }),
      );
      toast.success(
        status === "snoozed"
          ? "تم تأجيل التنبيه لمدة 24 ساعة"
          : status === "resolved"
            ? "تم إغلاق التنبيه"
            : "تم تأكيد مراجعة التنبيه",
      );
    } catch {
      toast.error("تعذر حفظ حالة التنبيه");
    }
  };

  const handleUnack = async (id: string) => {
    try {
      const updated = await unacknowledgeAlert(id);
      setAcks(updated);
      window.dispatchEvent(
        new CustomEvent("agent:acks-changed", { detail: updated }),
      );
      toast.success("تمت استعادة التنبيه");
    } catch {
      toast.error("تعذر استعادة التنبيه");
    }
  };

  const handleCopyAllWhatsApp = async () => {
    const text = formatAnomaliesForWhatsApp(filteredAnomalies);
    const ok = await copyWhatsAppSummary(text);
    if (ok) toast.success("تم نسخ ملخص التنبيهات لواتساب");
    else toast.error("تعذر النسخ للحافظة");
  };

  const handleExportExcel = async () => {
    if (!filteredAnomalies.length) {
      toast.info("لا توجد تنبيهات لتصديرها");
      return;
    }
    const table: ExportTableSpec = {
      id: "agent-alerts",
      title: "سجل تنبيهات الرقابة الذكية",
      subtitle: `تاريخ التصدير: ${new Date().toLocaleDateString("ar-EG-u-nu-latn")}`,
      sheetName: "التنبيهات",
      columns: [
        { key: "severity", header: "الدرجة", type: "string", width: 12 },
        { key: "category", header: "التصنيف", type: "string", width: 22 },
        { key: "title", header: "العنوان", type: "string", width: 28 },
        { key: "entity", header: "العميل / الصنف", type: "string", width: 26 },
        { key: "message", header: "التفاصيل", type: "string", width: 44 },
        { key: "metric", header: "القيمة المسجلة", type: "number", width: 16 },
        { key: "baseline", header: "المرجع", type: "number", width: 16 },
        { key: "deviation", header: "الانحراف %", type: "percent", width: 14 },
        { key: "date", header: "التاريخ", type: "date", width: 14 },
      ],
      rows: filteredAnomalies.map((a) => ({
        severity:
          a.severity === "danger"
            ? "حرج"
            : a.severity === "warning"
              ? "تحذير"
              : "ملاحظة",
        category: CATEGORY_LABELS[a.category] || a.category,
        title: a.title,
        entity: a.entityName || a.customerName || a.productName || "—",
        message: a.message,
        metric: a.metricValue ?? null,
        baseline: a.baselineValue ?? null,
        deviation:
          typeof a.deviationPct === "number" ? a.deviationPct / 100 : null,
        date: a.date || "—",
      })),
      rowTones: filteredAnomalies.map((a) => a.severity),
    };
    try {
      await exportTableToExcel(table, "تنبيهات-الرقابة-الذكية");
      toast.success("تم تنزيل ملف Excel للتنبيهات");
    } catch {
      toast.error("تعذر تصدير ملف Excel");
    }
  };

  const handleSendTelegram = async (anomaly: AgentAnomaly) => {
    if (!vault?.telegramBotToken || !vault?.telegramChatId) return;
    setSendingId(anomaly.id);
    try {
      const text = formatSingleAnomalyForWhatsApp(anomaly);
      const res = await sendTelegramAlert(text, vault);
      if (res.ok) {
        toast.success("تم إرسال التنبيه عبر تليجرام");
      } else {
        toast.error(res.error || "فشل الإرسال عبر تليجرام");
      }
    } catch {
      toast.error("حدث خطأ أثناء إرسال تليجرام");
    } finally {
      setSendingId(null);
    }
  };

  return (
    <div className="flex flex-col h-full min-h-0" dir="rtl">
      {/* Sticky Filter & Toolbar Header */}
      <div className="p-3 sm:p-4 border-b border-border/40 bg-[var(--surface-elevated)] space-y-3 shrink-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 text-xs font-extrabold">
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-destructive/15 text-[var(--coral-ink)] border border-[var(--coral-ink)]/30 tabular-nums">
              <ShieldAlert className="w-3.5 h-3.5" />
              حرج: {fmtNumber(dangerCount)}
            </span>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-primary/15 text-primary-dark border border-primary/30 tabular-nums">
              نشط: {fmtNumber(activeCount)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="min-h-[36px] px-2.5 py-1 rounded-lg text-xs font-bold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              title="إعادة فحص جميع الأقسام"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-primary ${refreshing ? "animate-spin" : ""}`}
              />
              <span>تحديث</span>
            </button>

            <button
              type="button"
              onClick={handleCopyAllWhatsApp}
              disabled={!filteredAnomalies.length}
              className="min-h-[36px] px-2.5 py-1 rounded-lg text-xs font-bold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              title="نسخ ملخص التنبيهات لواتساب"
            >
              <Copy className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span className="hidden sm:inline">واتساب</span>
            </button>

            <button
              type="button"
              onClick={handleExportExcel}
              disabled={!filteredAnomalies.length}
              className="min-h-[36px] px-2.5 py-1 rounded-lg text-xs font-bold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
              title="تصدير التنبيهات Excel"
            >
              <Download className="w-3.5 h-3.5 text-primary" />
              <span className="hidden sm:inline">Excel</span>
            </button>
          </div>
        </div>

        {/* Section Filter Chips */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none]">
          {SECTION_FILTERS.map((f) => {
            const active = sectionFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setSectionFilter(f.id)}
                className={`min-h-[36px] px-3 py-1 rounded-full text-xs font-extrabold whitespace-nowrap border transition-colors cursor-pointer ${
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-xs"
                    : "bg-card text-foreground/85 border-border/40 hover:border-primary/50"
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>

        {/* Severity Filter + Show Acknowledged Toggle */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1 flex-wrap">
            {SEVERITY_FILTERS.map((s) => {
              const active = severityFilter === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSeverityFilter(s.id)}
                  className={`min-h-[32px] px-2.5 py-0.5 rounded-lg text-[11px] font-bold border transition-colors cursor-pointer ${
                    active
                      ? "bg-accent text-accent-foreground border-accent-dark"
                      : "bg-card/80 text-muted-foreground border-border/30 hover:text-foreground"
                  }`}
                >
                  {s.label}
                </button>
              );
            })}
          </div>

          {ackCount > 0 && (
            <button
              type="button"
              onClick={() => setShowAcknowledged((v) => !v)}
              className="min-h-[32px] px-2.5 py-0.5 rounded-lg text-[11px] font-bold bg-card border border-border/40 text-muted-foreground hover:text-foreground inline-flex items-center gap-1 cursor-pointer"
            >
              {showAcknowledged ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
              <span>المؤرشفة ({fmtNumber(ackCount)})</span>
            </button>
          )}
        </div>
      </div>

      {/* Alert Cards List */}
      <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3">
        {loading && (
          <div className="py-12 text-center text-sm font-bold text-muted-foreground">
            جاري فحص بيانات المبيعات والأسعار والكاش فلو والمخزون...
          </div>
        )}

        {!loading && filteredAnomalies.length === 0 && (
          <div className="rounded-2xl border border-dashed border-border/60 bg-card/60 p-8 text-center space-y-2">
            <Check className="w-8 h-8 text-success mx-auto" />
            <p className="text-sm font-extrabold text-foreground">
              لا توجد تنبيهات مطابقة للتصفية الحالية
            </p>
            <p className="text-xs text-muted-foreground">
              جميع المؤشرات ضمن الحدود المضبوطة أو تمت مراجعتها.
            </p>
          </div>
        )}

        {filteredAnomalies.map((anomaly) => {
          const ackEntry = acks[anomaly.id];
          const unitHint =
            anomaly.category === "unit_error" ? extractUnitHint(anomaly) : {};
          const targetRoute = getTargetRoute(anomaly);

          const cardTone =
            anomaly.severity === "danger"
              ? "border-r-4 border-r-[var(--coral-ink)] bg-destructive/8 dark:bg-destructive/15 border-border/40"
              : anomaly.severity === "warning"
                ? "border-r-4 border-r-[var(--warning-ink)] bg-accent/12 dark:bg-accent/10 border-border/40"
                : "border-r-4 border-r-info bg-info/10 border-border/40";

          const SeverityIcon =
            anomaly.severity === "danger"
              ? AlertTriangle
              : anomaly.severity === "warning"
                ? AlertCircle
                : Info;

          const badgeTextClass =
            anomaly.severity === "danger"
              ? "text-[var(--coral-ink)]"
              : anomaly.severity === "warning"
                ? "text-[var(--warning-ink)]"
                : "text-info";

          return (
            <article
              key={anomaly.id}
              className={`rounded-2xl border p-3.5 space-y-2.5 shadow-xs transition-opacity ${cardTone} ${
                ackEntry ? "opacity-75" : ""
              }`}
            >
              {/* Header row */}
              <div className="flex items-start justify-between gap-2">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <SeverityIcon
                      className={`w-4 h-4 shrink-0 ${badgeTextClass}`}
                    />
                    <span
                      className={`text-[11px] font-black px-2 py-0.5 rounded-md bg-card/90 border border-border/30 ${badgeTextClass}`}
                    >
                      {CATEGORY_LABELS[anomaly.category] || anomaly.category}
                    </span>
                    {anomaly.date && (
                      <span className="text-[11px] font-bold text-muted-foreground tabular-nums">
                        {anomaly.date}
                      </span>
                    )}
                    {ackEntry && (
                      <span className="text-[10px] font-black px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                        {ackEntry.status === "snoozed"
                          ? "مؤجل 24س"
                          : ackEntry.status === "resolved"
                            ? "مغلق"
                            : "تمت المراجعة"}
                      </span>
                    )}
                  </div>
                  <h4 className="text-sm font-black text-foreground leading-snug">
                    {anomaly.title}
                  </h4>
                </div>
              </div>

              {/* Body message */}
              <p className="text-xs sm:text-[13px] font-semibold text-foreground/90 leading-relaxed">
                {anomaly.message}
              </p>

              {/* Unit error correction hint */}
              {(unitHint.correctedPrice !== undefined ||
                anomaly.metricValue !== undefined ||
                anomaly.baselineValue !== undefined) && (
                <div className="rounded-xl bg-card/90 border border-border/30 px-3 py-2 text-[11px] font-bold flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                  {unitHint.correctedPrice !== undefined && (
                    <span className="text-emerald-700 dark:text-emerald-300 font-black">
                      تصحيح مقترح للوحدة:{" "}
                      {fmtNumber(unitHint.correctedPrice, 2)} ج.م
                      {unitHint.factor
                        ? ` (معامل ×${fmtNumber(unitHint.factor, 2)})`
                        : ""}
                    </span>
                  )}
                  {anomaly.metricValue !== undefined && (
                    <span className="text-foreground">
                      المسجل: {fmtNumber(anomaly.metricValue, 2)}
                      {anomaly.unit ? ` ${anomaly.unit}` : ""}
                    </span>
                  )}
                  {anomaly.baselineValue !== undefined && (
                    <span className="text-muted-foreground">
                      المرجع: {fmtNumber(anomaly.baselineValue, 2)}
                      {anomaly.unit ? ` ${anomaly.unit}` : ""}
                    </span>
                  )}
                  {typeof anomaly.deviationPct === "number" && (
                    <span className={badgeTextClass} dir="ltr">
                      {anomaly.deviationPct > 0 ? "+" : ""}
                      {anomaly.deviationPct.toFixed(1)}%
                    </span>
                  )}
                </div>
              )}

              {/* Actions Bar */}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    navigate({
                      to: targetRoute.to as never,
                      search: targetRoute.search as never,
                    });
                    onCloseDrawer?.();
                  }}
                  className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
                >
                  <ArrowUpLeft className="w-3.5 h-3.5 text-primary" />
                  <span>انتقال للقسم</span>
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyWhatsAppSummary(
                      formatSingleAnomalyForWhatsApp(anomaly),
                    );
                    if (ok) toast.success("تم نسخ التنبيه لواتساب");
                    else toast.error("تعذر النسخ للحافظة");
                  }}
                  className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold bg-card border border-border/40 hover:border-emerald-500 text-foreground inline-flex items-center gap-1 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>واتساب</span>
                </button>

                {hasTelegram && (
                  <button
                    type="button"
                    disabled={sendingId === anomaly.id}
                    onClick={() => handleSendTelegram(anomaly)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold bg-card border border-border/40 hover:border-sky-500 text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3.5 h-3.5 text-sky-500" />
                    <span>تليجرام</span>
                  </button>
                )}

                {(!readOnlyMode || canUseAi) && (
                  <button
                    type="button"
                    onClick={() => onExplainWithAi(anomaly)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-primary/15 border border-primary/40 hover:bg-primary/25 text-primary-dark inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>شرح AI</span>
                  </button>
                )}

                {!readOnlyMode && !ackEntry && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleAck(anomaly.id, "acknowledged")}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold bg-card border border-border/40 hover:border-emerald-500 text-emerald-700 dark:text-emerald-300 inline-flex items-center gap-1 cursor-pointer mr-auto"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>مراجعة</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAck(anomaly.id, "snoozed")}
                      className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold bg-card border border-border/40 hover:border-amber-500 text-muted-foreground hover:text-foreground inline-flex items-center gap-1 cursor-pointer"
                      title="تأجيل 24 ساعة"
                    >
                      <Clock className="w-3.5 h-3.5" />
                      <span>تأجيل</span>
                    </button>
                  </>
                )}

                {!readOnlyMode && ackEntry && (
                  <button
                    type="button"
                    onClick={() => handleUnack(anomaly.id)}
                    className="min-h-[36px] px-2.5 py-1 rounded-lg text-[11px] font-bold bg-card border border-border/40 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer mr-auto"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>استعادة</span>
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
