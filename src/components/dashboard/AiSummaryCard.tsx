import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import {
  AlertTriangle,
  BarChart3,
  Lightbulb,
  Loader2,
  Sparkles,
  TrendingUp,
  Wallet,
  Zap,
} from "lucide-react";
import { useState, useRef, useEffect } from "react";
import { useServerFn } from "@tanstack/react-start";
import { generateAiSummary } from "@/lib/ai-summary.functions";
import { getLatestReportFull } from "@/lib/reports.functions";
import { saveAiSummaryLocally } from "@/lib/local-db";
import { toast } from "sonner";

interface Summary {
  executiveSummary?: string;
  risks?: string[];
  opportunities?: string[];
  recommendations?: string[];
  collectionInsights?: string;
  salesInsights?: string;
}

export function AiSummaryCard({
  reportId,
  summary: propSummary,
  onUpdate,
}: {
  reportId: string;
  summary: Summary | null;
  onUpdate: (s: Summary) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [localSummary, setLocalSummary] = useState<Summary | null>(propSummary);
  const genFn = useServerFn(generateAiSummary);
  const isMounted = useRef(false);

  useEffect(() => {
    setLocalSummary(propSummary);
  }, [reportId]);

  useEffect(() => {
    if (propSummary) {
      setLocalSummary(propSummary);
    }
  }, [propSummary]);

  const summary = propSummary || localSummary;

  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  async function generate() {
    setLoading(true);
    try {
      const full = await getLatestReportFull({ data: { reportId } });
      if (!full?.report) throw new Error("No report to summarize");
      const res = await genFn({
        data: {
          reportId: full.report.id,
          stats: full.report,
          yesterday: full.comparisons?.yesterday,
          lastWeek: full.comparisons?.lastWeek,
          lastMonth: full.comparisons?.lastMonth,
          customers: full.customers,
        },
      });
      await saveAiSummaryLocally(reportId, res);
      if (isMounted.current) {
        setLocalSummary(res);
        onUpdate(res);
        toast.success("تم توليد التحليل");
      }
    } catch (e) {
      if (isMounted.current) {
        toast.error(e instanceof Error ? e.message : "فشل التوليد");
      }
    } finally {
      if (isMounted.current) {
        setLoading(false);
      }
    }
  }

  return (
    <Card className="shadow-card border border-border/50 rounded-[32px] bg-[var(--surface-elevated)] overflow-hidden relative">
      <CardHeader className="flex-row items-center justify-between border-b-[3px] border-dashed border-primary/25 pb-4 mb-4">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-primary/15 text-primary flex items-center justify-center">
            <Sparkles className="h-5 w-5" />
          </div>
          <CardTitle className="text-xl sm:text-2xl font-extrabold tracking-wide text-primary-dark">
            الملخص التنفيذي بالذكاء الاصطناعي
          </CardTitle>
        </div>
        <Button
          size="sm"
          onClick={generate}
          disabled={loading}
          className="rounded-full font-bold px-6"
        >
          {loading ? (
            <Loader2 className="h-4 w-4 animate-spin ml-1" />
          ) : (
            <Sparkles className="h-4 w-4 ml-1" />
          )}
          {summary ? "تحديث" : "توليد"}
        </Button>
      </CardHeader>
      <CardContent className="space-y-4 text-sm font-medium">
        {!summary && !loading && (
          <p className="text-muted-foreground text-center py-6 text-base font-bold">
            اضغط "توليد" لإنشاء تحليل تنفيذي شامل بناءً على بيانات اليوم.
          </p>
        )}
        {summary?.executiveSummary && (
          <div className="bg-card p-5 rounded-2xl shadow-sm border-[3px] border-primary-light">
            <h4 className="font-extrabold text-lg mb-2 flex items-center gap-2 text-primary-dark">
              <BarChart3 className="h-5 w-5 text-primary shrink-0" />
              <span>الخلاصة التنفيذية</span>
            </h4>
            <p className="leading-relaxed text-base text-foreground font-bold">
              {summary.executiveSummary}
            </p>
          </div>
        )}
        <div className="grid md:grid-cols-2 gap-4">
          {summary?.salesInsights && (
            <div className="rounded-2xl border-[3px] border-info bg-card p-4 shadow-sm">
              <h5 className="font-extrabold text-info mb-2 flex items-center gap-2">
                <TrendingUp className="h-5 w-5 shrink-0" />
                <span>تحليل المبيعات</span>
              </h5>
              <p className="leading-relaxed text-base text-foreground/90 font-bold">
                {summary.salesInsights}
              </p>
            </div>
          )}
          {summary?.collectionInsights && (
            <div className="rounded-2xl border-[3px] border-success bg-card p-4 shadow-sm">
              <h5 className="font-extrabold text-success mb-2 flex items-center gap-2">
                <Wallet className="h-5 w-5 shrink-0" />
                <span>تحليل التحصيل</span>
              </h5>
              <p className="leading-relaxed text-base text-foreground/90 font-bold">
                {summary.collectionInsights}
              </p>
            </div>
          )}
        </div>
        <div className="grid md:grid-cols-3 gap-3">
          {!!summary?.risks?.length && (
            <div className="rounded-2xl border-[3px] border-[var(--coral-ink)]/50 bg-destructive/8 p-4 shadow-sm">
              <h5 className="font-extrabold text-[var(--coral-ink)] mb-3 flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                <span>المخاطر</span>
              </h5>
              <ul className="space-y-2 list-disc pr-5 font-bold text-foreground">
                {summary.risks.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {!!summary?.opportunities?.length && (
            <div className="rounded-2xl border-[3px] border-success/60 bg-success/8 p-4 shadow-sm">
              <h5 className="font-extrabold text-success mb-3 flex items-center gap-2">
                <Zap className="h-5 w-5 shrink-0" />
                <span>الفرص</span>
              </h5>
              <ul className="space-y-2 list-disc pr-5 font-bold text-foreground">
                {summary.opportunities.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}
          {!!summary?.recommendations?.length && (
            <div className="rounded-2xl border-[3px] border-info/60 bg-info/8 p-4 shadow-sm">
              <h5 className="font-extrabold text-info mb-3 flex items-center gap-2">
                <Lightbulb className="h-5 w-5 shrink-0" />
                <span>التوصيات</span>
              </h5>
              <ul className="space-y-2 list-disc pr-5 font-bold text-foreground">
                {summary.recommendations.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
