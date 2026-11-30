import { Link } from "@tanstack/react-router";
import { ArrowUpLeft } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export interface AlertItem {
  title: string;
  msg: string;
  type: "danger" | "warning" | "info";
  meta?: string;
  linkTo?: "/inventory";
}

interface Props {
  alerts: AlertItem[];
}

export function AlertsEngineSection({ alerts }: Props) {
  const hasInventoryAlert = alerts.some((a) => a.linkTo === "/inventory");
  return (
    <Card className="shadow-card border-0 rounded-[24px] bg-card overflow-hidden">
      <CardHeader className="pb-4 border-b-[3px] border-dashed border-primary/20 mb-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <CardTitle className="text-xl font-extrabold flex items-center gap-2 text-primary-dark">
            <div className="text-2xl flex items-center justify-center">🔔</div>
            <span>محرك التنبيهات</span>
          </CardTitle>
          {hasInventoryAlert && (
            <Link
              to="/inventory"
              className="inline-flex items-center gap-1.5 text-xs font-extrabold px-3 py-1.5 rounded-full bg-primary/10 text-primary hover:bg-primary/20 transition-colors print:hidden"
            >
              <span>إدارة المخزون والتغطية</span>
              <ArrowUpLeft className="w-3.5 h-3.5" />
            </Link>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {!alerts.length && (
          <p className="text-muted-foreground text-sm font-semibold">
            لا توجد تنبيهات حرجة. الأمور تسير بشكل طبيعي.
          </p>
        )}
        <div className="grid md:grid-cols-2 gap-3 print:grid-cols-2">
          {alerts.map((a) => (
            <div
              key={a.title}
              className={`p-3 rounded-xl border-0 border-r-[6px] flex gap-3 shadow-sm ${
                a.type === "danger"
                  ? "border-r-coral bg-coral/10 text-coral-dark shadow-coral-glow"
                  : a.type === "warning"
                    ? "border-r-accent bg-accent/10 text-accent-dark shadow-accent-glow"
                    : "border-r-info bg-info/10 text-info"
              }`}
            >
              <div className="text-sm w-full">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-extrabold text-base">{a.title}</p>
                  {a.linkTo && (
                    <Link
                      to={a.linkTo}
                      className="text-[11px] font-bold underline underline-offset-2 opacity-80 hover:opacity-100 shrink-0 print:hidden"
                    >
                      عرض المخزون
                    </Link>
                  )}
                </div>
                <p className="opacity-90 font-medium mt-1">{a.msg}</p>
                {a.meta && (
                  <p className="text-xs font-bold opacity-85 mt-1.5 pt-1.5 border-t border-current/15 tabular-nums">
                    {a.meta}
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
