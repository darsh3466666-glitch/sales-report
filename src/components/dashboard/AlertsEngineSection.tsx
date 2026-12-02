import { Link } from "@tanstack/react-router";
import { ArrowUpLeft, Bell, Bot } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export interface AlertItem {
  id?: string;
  title: string;
  msg: string;
  type: "danger" | "warning" | "info";
  meta?: string;
  linkTo?: "/inventory" | "/cashflow" | "/dashboard";
  badge?: string;
}

interface Props {
  alerts: AlertItem[];
  extraAlertsCount?: number;
}

export function AlertsEngineSection({ alerts, extraAlertsCount = 0 }: Props) {
  const hasInventoryAlert = alerts.some((a) => a.linkTo === "/inventory");

  const openAgentAlerts = () => {
    window.dispatchEvent(
      new CustomEvent("agent:open-drawer", { detail: { tab: "alerts" } }),
    );
  };

  return (
    <Card className="shadow-card border-0 rounded-[24px] bg-card overflow-hidden">
      <CardHeader className="pb-4 border-b-[3px] border-dashed border-primary/20 mb-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <CardTitle className="text-xl font-extrabold flex items-center gap-2 text-primary-dark">
            <span className="p-1.5 rounded-xl bg-primary/15 text-primary inline-flex items-center justify-center">
              <Bell className="w-5 h-5" />
            </span>
            <span>محرك التنبيهات</span>
          </CardTitle>

          <div className="flex items-center gap-2 flex-wrap print:hidden">
            {hasInventoryAlert && (
              <Link
                to="/inventory"
                className="inline-flex items-center gap-1.5 text-xs font-extrabold px-3 py-2 min-h-[38px] rounded-full bg-primary/10 text-primary-dark hover:bg-primary/20 transition-colors"
              >
                <span>إدارة المخزون والتغطية</span>
                <ArrowUpLeft className="w-3.5 h-3.5" />
              </Link>
            )}

            <button
              type="button"
              onClick={openAgentAlerts}
              className="inline-flex items-center gap-1.5 text-xs font-extrabold px-3.5 py-2 min-h-[38px] rounded-full bg-primary text-primary-foreground hover:opacity-95 transition-opacity cursor-pointer shadow-xs"
            >
              <Bot className="w-4 h-4" />
              <span>مركز التنبيهات الذكي</span>
            </button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {!alerts.length && (
          <p className="text-muted-foreground text-sm font-semibold">
            لا توجد تنبيهات حرجة. الأمور تسير بشكل طبيعي.
          </p>
        )}
        <div className="grid md:grid-cols-2 gap-3 print:grid-cols-2">
          {alerts.map((a, idx) => (
            <div
              key={a.id || `${a.title}-${idx}`}
              className={`p-3 rounded-xl border border-border/30 border-r-[6px] flex gap-3 shadow-sm ${
                a.type === "danger"
                  ? "border-r-[var(--coral-ink)] bg-destructive/10 text-foreground"
                  : a.type === "warning"
                    ? "border-r-[var(--warning-ink)] bg-accent/12 text-foreground"
                    : "border-r-info bg-info/10 text-foreground"
              }`}
            >
              <div className="text-sm w-full">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <p
                      className={`font-extrabold text-base ${
                        a.type === "danger"
                          ? "text-[var(--coral-ink)]"
                          : a.type === "warning"
                            ? "text-[var(--warning-ink)]"
                            : "text-info"
                      }`}
                    >
                      {a.title}
                    </p>
                    {a.badge && (
                      <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-card border border-border/40 text-muted-foreground">
                        {a.badge}
                      </span>
                    )}
                  </div>
                  {a.linkTo && (
                    <Link
                      to={a.linkTo}
                      className="text-[11px] font-bold underline underline-offset-2 text-primary-dark hover:opacity-80 shrink-0 print:hidden"
                    >
                      {a.linkTo === "/inventory"
                        ? "عرض المخزون"
                        : a.linkTo === "/cashflow"
                          ? "عرض الكاش فلو"
                          : "عرض التفاصيل"}
                    </Link>
                  )}
                </div>
                <p className="font-medium mt-1 text-foreground/90">{a.msg}</p>
                {a.meta && (
                  <p className="text-xs font-bold text-muted-foreground mt-1.5 pt-1.5 border-t border-border/30 tabular-nums">
                    {a.meta}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>

        {extraAlertsCount > 0 && (
          <div className="pt-1 flex items-center justify-between gap-2 flex-wrap rounded-xl bg-[var(--surface-elevated)] px-3.5 py-2.5 border border-border/40 print:hidden">
            <span className="text-xs font-bold text-foreground">
              يوجد {extraAlertsCount} تنبيهات أسعار/وحدات/ائتمان إضافية متاحة
              للمراجعة والتصدير.
            </span>
            <button
              type="button"
              onClick={openAgentAlerts}
              className="text-xs font-black text-primary-dark hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <span>عرض الكل في المساعد الذكي</span>
              <ArrowUpLeft className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
