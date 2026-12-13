import React, { useState, useMemo } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import {
  getArchivedCashFlowWeeks,
  ArchivedCashFlowWeek,
  CashFlowCustomer,
} from "@/lib/cashflow.functions";
import { fmtMoney, fmtPct } from "@/lib/formatters";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { ZoomableTableFrame } from "@/components/ui/zoomable-table-frame";
import {
  Archive,
  ArrowRight,
  Calendar,
  CheckCircle2,
  Clock,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Search,
  Target,
  TrendingUp,
  Zap,
} from "lucide-react";
import { AppHeader } from "@/components/layout/AppHeader";
import { toast } from "sonner";

export const Route = createFileRoute("/cashflow_/history")({
  ssr: false,
  component: CashFlowHistoryPage,
});

function CashFlowHistoryPage() {
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedWeek, setSelectedWeek] = useState<ArchivedCashFlowWeek | null>(null);
  const [printWeek, setPrintWeek] = useState<ArchivedCashFlowWeek | null>(null);
  const [modalSearch, setModalSearch] = useState("");
  const activePrintWeek = printWeek || selectedWeek;

  const { data: archivedWeeks, isLoading, refetch } = useQuery({
    queryKey: ["archivedCashFlowWeeks"],
    queryFn: () => getArchivedCashFlowWeeks(),
  });

  // Filter archived weeks by label or date
  const filteredWeeks = useMemo(() => {
    if (!archivedWeeks) return [];
    if (!searchQuery.trim()) return archivedWeeks;
    const q = searchQuery.toLowerCase();
    return archivedWeeks.filter(
      (w) =>
        w.weekLabel.toLowerCase().includes(q) ||
        w.startDate.includes(q) ||
        w.endDate.includes(q) ||
        w.id.toLowerCase().includes(q)
    );
  }, [archivedWeeks, searchQuery]);

  // Total metrics across all archived weeks
  const aggregateMetrics = useMemo(() => {
    if (!archivedWeeks || archivedWeeks.length === 0) {
      return { totalWeeks: 0, totalCollected: 0, avgRate: 0 };
    }
    const totalCollected = archivedWeeks.reduce(
      (sum, w) => sum + (w.totalCollected || 0),
      0
    );
    const avgRate =
      archivedWeeks.reduce((sum, w) => sum + (w.collectionRate || 0), 0) /
      archivedWeeks.length;
    return {
      totalWeeks: archivedWeeks.length,
      totalCollected,
      avgRate,
    };
  }, [archivedWeeks]);

  // Export week to Excel
  const handleExportWeek = async (week: ArchivedCashFlowWeek) => {
    try {
      const XLSX = await import("xlsx");
      const rows = (week.customers || []).map((c, i) => ({
        "م": i + 1,
        "اسم العميل": c.customerName,
        "الرصيد الحالي": c.currentBalance,
        "المبلغ المتوقع": c.expectedAmount,
        "المحصل الفعلي": c.totalCollected,
        "من الخزينة": c.collectedFromTreasury,
        "من الشيت": c.collectedFromSheet,
        "المتبقي": c.remaining,
        "موعد الاستحقاق": c.dueDate || "-",
        "الحالة": c.status,
        "نسبة السداد": `${(c.rate * 100).toFixed(1)}%`,
        "ملاحظات": c.notes || "",
      }));

      const worksheet = XLSX.utils.json_to_sheet(rows);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "الكاش فلو");
      const filename = `CashFlow_${week.startDate}_to_${week.endDate}.xlsx`;
      XLSX.writeFile(workbook, filename);
      toast.success(`تم تصدير ملف الإكسيل بنجاح: ${filename}`);
    } catch (err) {
      console.error("Export error:", err);
      toast.error("حدث خطأ أثناء تصدير ملف الإكسيل");
    }
  };

  // Export detailed week report as PDF via native browser print
  const handleExportWeekPdf = (week: ArchivedCashFlowWeek) => {
    setPrintWeek(week);
    const prevTitle = document.title;
    document.title = `CashFlow_${week.startDate}_to_${week.endDate}`;

    let styleEl = document.getElementById("dynamic-print-page") as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = "dynamic-print-page";
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = "@media print { @page { size: A4 landscape !important; margin: 8mm 10mm !important; } }";

    const wasDark = document.documentElement.classList.contains("dark");
    if (wasDark) document.documentElement.classList.remove("dark");

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.title = prevTitle;
      if (wasDark) document.documentElement.classList.add("dark");
      setPrintWeek(null);
      window.removeEventListener("afterprint", cleanup);
    };

    window.addEventListener("afterprint", cleanup);
    setTimeout(cleanup, 2000);

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        try {
          window.print();
        } catch (err) {
          console.error("PDF export error:", err);
          toast.error("تعذر فتح نافذة حفظ PDF");
          cleanup();
        }
      });
    });
  };

  // Filter modal customers
  const filteredModalCustomers = useMemo(() => {
    if (!selectedWeek || !selectedWeek.customers) return [];
    if (!modalSearch.trim()) return selectedWeek.customers;
    const q = modalSearch.toLowerCase();
    return selectedWeek.customers.filter(
      (c) =>
        c.customerName.toLowerCase().includes(q) ||
        (c.notes && c.notes.toLowerCase().includes(q)) ||
        c.status.toLowerCase().includes(q)
    );
  }, [selectedWeek, modalSearch]);

  return (
    <div className="min-h-screen bg-background" dir="rtl">
      <div className={activePrintWeek ? "no-print" : undefined}>
      <AppHeader
        title="أرشيف وسجل الكاش فلو"
        titleIcon={<Archive className="h-4 w-4 sm:h-5 sm:w-5 text-primary shrink-0" />}
        activeSection="cashflow"
        actions={
          <Link to="/cashflow">
            <Button
              variant="outline"
              size="sm"
              className="h-8 sm:h-9 px-3 rounded-full font-bold border border-primary/30 hover:bg-primary/10 gap-1.5 text-xs sm:text-sm"
            >
              <ArrowRight className="h-3.5 w-3.5" />
              <span>العودة للكاش فلو</span>
            </Button>
          </Link>
        }
      />

      {/* Main Content */}
      <main className="container mx-auto px-3 sm:px-4 py-6 space-y-6">
        {/* Aggregate Stats Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <Card className="rounded-lg border-0 border-l-[6px] border-l-primary shadow-card bg-cream/30 dark:bg-card">
            <CardContent className="p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-foreground/75">
                <span>إجمالي الأسابيع المؤرشفة</span>
                <Archive className="h-4 w-4 text-primary" />
              </div>
              <div className="text-3xl font-black text-foreground font-sans tabular-nums">
                {aggregateMetrics.totalWeeks}
              </div>
              <div className="text-xs text-muted-foreground font-semibold">
                دورة أسبوعية مسجلة وموثقة
              </div>
            </CardContent>
          </Card>

          <Card className="rounded-lg border-0 border-l-[6px] border-l-emerald-600 shadow-card bg-cream/30 dark:bg-card">
            <CardContent className="p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-foreground/75">
                <span>إجمالي المحصل التاريخي</span>
                <TrendingUp className="h-4 w-4 text-emerald-600" />
              </div>
              <div className="text-3xl font-black text-emerald-700 dark:text-emerald-400 font-sans tabular-nums">
                {fmtMoney(aggregateMetrics.totalCollected)}
              </div>
              <div className="text-xs text-emerald-700/80 font-bold">
                تحصيلات فعلية محفوظة
              </div>
            </CardContent>
          </Card>

          <Card className="rounded-lg border-0 border-l-[6px] border-l-amber-500 shadow-card bg-cream/30 dark:bg-card">
            <CardContent className="p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold text-foreground/75">
                <span>متوسط نسبة التحصيل</span>
                <Target className="h-4 w-4 text-amber-500" />
              </div>
              <div className="text-3xl font-black text-amber-700 dark:text-amber-400 font-sans tabular-nums">
                {fmtPct(aggregateMetrics.avgRate)}
              </div>
              <div className="text-xs text-muted-foreground font-semibold">
                معدل التحصيل عبر الدورات
              </div>
            </CardContent>
          </Card>
        </div>

        {/* Search & Actions Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 bg-card p-4 rounded-2xl border-2 border-primary/20 shadow-sm">
          <div className="relative w-full sm:w-80">
            <Search className="absolute right-3 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              type="text"
              placeholder="البحث في الأسابيع السابقة..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pr-9 rounded-xl border-2 border-border focus-visible:border-primary text-xs sm:text-sm font-semibold"
            />
          </div>
          <div className="text-xs font-bold text-muted-foreground">
            عرض {filteredWeeks.length} من أصل {archivedWeeks?.length || 0} أسبوع
          </div>
        </div>

        {/* Archived Weeks Grid */}
        {isLoading ? (
          <div className="p-16 text-center space-y-3">
            <div className="h-8 w-8 border-3 border-primary border-t-transparent rounded-full animate-spin mx-auto" />
            <div className="text-sm font-semibold text-muted-foreground">
              جاري تحميل سجل وأرشيف الكاش فلو...
            </div>
          </div>
        ) : filteredWeeks.length === 0 ? (
          <div className="p-16 text-center space-y-4 bg-card rounded-2xl border-2 border-dashed border-border">
            <Archive className="h-12 w-12 text-muted-foreground mx-auto stroke-1" />
            <h3 className="text-base font-bold text-foreground">
              لا توجد أسابيع مؤرشفة بعد
            </h3>
            <p className="text-xs text-muted-foreground max-w-sm mx-auto">
              عندما تنهي أسبوع كاش فلو من الصفحة الرئيسية عبر زر "إنهاء الأسبوع وبدء دورة جديدة"، ستظهر النسخ المحفوظة هنا مباشرة.
            </p>
            <Link to="/cashflow">
              <Button className="rounded-xl font-bold bg-primary hover:bg-primary-dark">
                الانتقال للكاش فلو الحالي
              </Button>
            </Link>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {filteredWeeks.map((week) => {
              const achievePct =
                week.weeklyGoal > 0
                  ? (week.totalCollected / week.weeklyGoal) * 100
                  : 0;

              return (
                <Card
                  key={week.id}
                  className="rounded-xl border-0 border-l-[6px] border-l-emerald-600 shadow-card hover:shadow-teal-glow transition-all duration-200 bg-card overflow-hidden flex flex-col justify-between"
                >
                  <CardContent className="p-5 space-y-4">
                    {/* Header */}
                    <div className="flex items-start justify-between gap-2 border-b pb-3">
                      <div>
                        <h3 className="text-base font-black text-foreground flex items-center gap-1.5">
                          <Calendar className="h-4 w-4 text-primary shrink-0" />
                          {week.weekLabel}
                        </h3>
                        <div className="text-[11px] text-muted-foreground font-semibold mt-0.5">
                          تاريخ الأرشفة: {new Date(week.archivedAt).toLocaleDateString("ar-EG-u-nu-latn")}
                        </div>
                      </div>
                      <Badge
                        variant="secondary"
                        className="bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 font-sans font-bold text-xs"
                      >
                        {achievePct.toFixed(1)}% من الهدف
                      </Badge>
                    </div>

                    {/* Metrics Grid */}
                    <div className="grid grid-cols-2 gap-3 text-right">
                      <div className="bg-emerald-50/50 dark:bg-emerald-950/20 p-2.5 rounded-lg border border-emerald-500/20">
                        <div className="text-[11px] font-bold text-muted-foreground">
                          المحصل الفعلي
                        </div>
                        <div className="text-lg font-black text-emerald-700 dark:text-emerald-400 font-sans tabular-nums">
                          {fmtMoney(week.totalCollected)}
                        </div>
                      </div>

                      <div className="bg-primary/5 p-2.5 rounded-lg border border-primary/20">
                        <div className="text-[11px] font-bold text-muted-foreground">
                          المستهدف
                        </div>
                        <div className="text-lg font-black text-primary font-sans tabular-nums">
                          {fmtMoney(week.weeklyGoal)}
                        </div>
                      </div>

                      <div className="bg-muted/40 p-2.5 rounded-lg">
                        <div className="text-[11px] font-bold text-muted-foreground">
                          إجمالي المتوقع
                        </div>
                        <div className="text-base font-extrabold text-foreground font-sans tabular-nums">
                          {fmtMoney(week.totalExpected)}
                        </div>
                      </div>

                      <div className="bg-muted/40 p-2.5 rounded-lg">
                        <div className="text-[11px] font-bold text-muted-foreground">
                          نسبة التحصيل
                        </div>
                        <div className="text-base font-extrabold text-foreground font-sans tabular-nums">
                          {fmtPct(week.collectionRate)}
                        </div>
                      </div>
                    </div>

                    {/* Footer Stats */}
                    <div className="flex items-center justify-between text-xs text-muted-foreground font-semibold pt-1 border-t">
                      <span>العملاء: <strong className="font-sans text-foreground">{week.customerCount}</strong></span>
                      <span>متأخرون: <strong className="font-sans text-amber-600">{week.overdueCount}</strong></span>
                      {week.collectedFromTreasury > 0 && (
                        <span className="text-emerald-600 flex items-center gap-0.5">
                          <Zap className="h-3 w-3" />
                          خزينة: {fmtMoney(week.collectedFromTreasury)}
                        </span>
                      )}
                    </div>

                    {/* Action Buttons */}
                    <div className="grid grid-cols-2 gap-2 pt-2">
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => {
                          setSelectedWeek(week);
                          setModalSearch("");
                        }}
                        className="col-span-2 bg-primary hover:bg-primary-dark font-bold text-xs rounded-lg gap-1.5 shadow-sm"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>استعراض الجدول</span>
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleExportWeekPdf(week)}
                        className="border-rose-500/30 text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/30 font-bold text-xs rounded-lg gap-1.5"
                      >
                        <FileText className="h-3.5 w-3.5 text-rose-600" />
                        <span>تصدير PDF</span>
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => handleExportWeek(week)}
                        className="border-primary/30 hover:bg-primary/10 font-bold text-xs rounded-lg gap-1.5"
                      >
                        <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" />
                        <span>تصدير Excel</span>
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </main>

      {/* Week Customers Modal Inspector */}
      <Dialog
        open={!!selectedWeek}
        onOpenChange={(open) => !open && setSelectedWeek(null)}
      >
        <DialogContent
          className="w-[95vw] max-w-5xl max-h-[90vh] overflow-hidden flex flex-col p-4 sm:p-6 rounded-2xl border-2 border-primary/30 shadow-2xl"
          dir="rtl"
        >
          <DialogHeader className="space-y-1.5 text-right pb-3 border-b">
            <div className="flex items-center justify-between gap-3 pe-8">
              <div className="flex items-center gap-2">
                <Archive className="h-5 w-5 text-primary" />
                <DialogTitle className="text-lg font-black text-foreground">
                  تفاصيل عملاء: {selectedWeek?.weekLabel}
                </DialogTitle>
              </div>
              {selectedWeek && (
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleExportWeekPdf(selectedWeek)}
                    className="font-bold text-xs rounded-lg gap-1.5 border-rose-500/30 text-rose-700 hover:bg-rose-50"
                  >
                    <FileText className="h-3.5 w-3.5" />
                    <span>تصدير PDF</span>
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handleExportWeek(selectedWeek)}
                    className="font-bold text-xs rounded-lg gap-1.5 border-emerald-500/30 text-emerald-700 hover:bg-emerald-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>تصدير Excel</span>
                  </Button>
                </div>
              )}
            </div>
            <DialogDescription className="text-xs text-muted-foreground font-semibold">
              إجمالي المحصل: {selectedWeek ? fmtMoney(selectedWeek.totalCollected) : 0} | عدد العملاء: {selectedWeek?.customerCount || 0}
            </DialogDescription>
          </DialogHeader>

          {/* Search bar inside modal */}
          <div className="my-3">
            <div className="relative">
              <Search className="absolute right-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                type="text"
                placeholder="بحث عن عميل داخل هذا الأسبوع..."
                value={modalSearch}
                onChange={(e) => setModalSearch(e.target.value)}
                className="pr-9 rounded-xl border-2 border-border text-xs font-semibold"
              />
            </div>
          </div>

          {/* Customers Table */}
          <div className="flex-1 overflow-y-auto rounded-xl border border-border">
            <ZoomableTableFrame desktopMinWidth={960} label="عرض أرشيف الأسبوع كامل">
            <Table disableOverflowWrapper className="min-w-[960px]">
              <TableHeader className="bg-muted/60 sticky top-0 z-10">
                <TableRow>
                  <TableHead className="w-12 text-center font-bold">م</TableHead>
                  <TableHead className="text-right font-bold">اسم العميل</TableHead>
                  <TableHead className="text-right font-bold">المتوقع</TableHead>
                  <TableHead className="text-right font-bold">المحصل</TableHead>
                  <TableHead className="text-right font-bold">المتبقي</TableHead>
                  <TableHead className="text-center font-bold">موعد الاستحقاق</TableHead>
                  <TableHead className="text-center font-bold">الحالة</TableHead>
                  <TableHead className="text-right font-bold">ملاحظات</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredModalCustomers.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="text-center py-8 text-xs text-muted-foreground">
                      لا يوجد عملاء مطابقون للبحث
                    </TableCell>
                  </TableRow>
                ) : (
                  filteredModalCustomers.map((c, idx) => (
                    <TableRow key={c.customerName || idx} className="hover:bg-muted/30">
                      <TableCell className="text-center font-sans font-semibold text-xs">
                        {idx + 1}
                      </TableCell>
                      <TableCell className="font-bold text-xs text-foreground">
                        {c.customerName}
                        {c.isPinned && (
                          <span className="mr-1.5 px-1.5 py-0.5 rounded text-[10px] bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 font-bold">
                            مثبت
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="text-right font-sans font-bold text-xs tabular-nums">
                        {fmtMoney(c.expectedAmount)}
                      </TableCell>
                      <TableCell className="text-right font-sans font-bold text-xs text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {fmtMoney(c.totalCollected)}
                      </TableCell>
                      <TableCell className="text-right font-sans font-bold text-xs text-rose-600 dark:text-rose-400 tabular-nums">
                        {fmtMoney(c.remaining)}
                      </TableCell>
                      <TableCell className="text-center font-sans text-xs text-muted-foreground">
                        {c.dueDate || "-"}
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge
                          variant="secondary"
                          className={`text-[10px] font-bold ${
                            c.status === "مكتمل"
                              ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                              : c.status === "جزئي"
                              ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                              : "bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300"
                          }`}
                        >
                          {c.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground max-w-xs truncate">
                        {c.notes || "-"}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            </ZoomableTableFrame>
          </div>
        </DialogContent>
      </Dialog>
      </div>

      {/* Dedicated Printable Detailed PDF Layout for Selected/Exported Week */}
      {activePrintWeek && (
        <section className="hidden print:block bg-white text-slate-900 p-2 space-y-4" dir="rtl">
          <div className="flex items-start justify-between border-b-2 border-teal-700 pb-3">
            <div className="space-y-1">
              <h1 className="text-lg font-black text-teal-900">
                تقرير أرشيف الكاش فلو الأسبوعي — التفاصيل الكاملة
              </h1>
              <p className="text-xs font-bold text-slate-700">{activePrintWeek.weekLabel}</p>
            </div>
            <div className="text-left text-[11px] font-semibold text-slate-600 space-y-0.5">
              <div>الفترة: {activePrintWeek.startDate} إلى {activePrintWeek.endDate}</div>
              <div>
                تاريخ الأرشفة:{" "}
                {new Date(activePrintWeek.archivedAt).toLocaleDateString("ar-EG-u-nu-latn")}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-5 gap-2 text-right">
            <div className="border border-slate-300 rounded-md p-2">
              <div className="text-[10px] font-bold text-slate-500">المستهدف الأسبوعي</div>
              <div className="text-sm font-black text-slate-900 tabular-nums">
                {fmtMoney(activePrintWeek.weeklyGoal)}
              </div>
            </div>
            <div className="border border-slate-300 rounded-md p-2">
              <div className="text-[10px] font-bold text-slate-500">إجمالي المتوقع</div>
              <div className="text-sm font-black text-slate-900 tabular-nums">
                {fmtMoney(activePrintWeek.totalExpected)}
              </div>
            </div>
            <div className="border border-emerald-400 bg-emerald-50/40 rounded-md p-2">
              <div className="text-[10px] font-bold text-emerald-800">المحصل الفعلي</div>
              <div className="text-sm font-black text-emerald-800 tabular-nums">
                {fmtMoney(activePrintWeek.totalCollected)}
              </div>
              <div className="text-[9px] font-semibold text-slate-600 tabular-nums">
                خزينة: {fmtMoney(activePrintWeek.collectedFromTreasury)} | شيت:{" "}
                {fmtMoney(activePrintWeek.collectedFromSheet)}
              </div>
            </div>
            <div className="border border-slate-300 rounded-md p-2">
              <div className="text-[10px] font-bold text-slate-500">نسبة التحصيل / الهدف</div>
              <div className="text-sm font-black text-slate-900 tabular-nums">
                {fmtPct(activePrintWeek.collectionRate)} |{" "}
                {activePrintWeek.weeklyGoal > 0
                  ? `${((activePrintWeek.totalCollected / activePrintWeek.weeklyGoal) * 100).toFixed(1)}%`
                  : "0.0%"}
              </div>
            </div>
            <div className="border border-slate-300 rounded-md p-2">
              <div className="text-[10px] font-bold text-slate-500">العملاء / المتأخرون</div>
              <div className="text-sm font-black text-slate-900 tabular-nums">
                {activePrintWeek.customerCount} عميل | {activePrintWeek.overdueCount} متأخر
              </div>
            </div>
          </div>

          <table className="w-full border-collapse text-[10px]">
            <thead className="bg-slate-100">
              <tr>
                <th className="border border-slate-300 px-1.5 py-1.5 text-center font-bold">م</th>
                <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">اسم العميل</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-right font-bold">الرصيد الحالي</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-right font-bold">المتوقع</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-right font-bold">المحصل</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-right font-bold">خزينة / شيت</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-right font-bold">المتبقي</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-center font-bold">الاستحقاق</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-center font-bold">النسبة</th>
                <th className="border border-slate-300 px-1.5 py-1.5 text-center font-bold">الحالة</th>
                <th className="border border-slate-300 px-2 py-1.5 text-right font-bold">ملاحظات</th>
              </tr>
            </thead>
            <tbody>
              {(activePrintWeek.customers || []).length === 0 ? (
                <tr>
                  <td colSpan={11} className="border border-slate-300 py-4 text-center text-slate-500">
                    لا توجد بيانات عملاء مسجلة لهذا الأسبوع
                  </td>
                </tr>
              ) : (
                (activePrintWeek.customers || []).map((c, idx) => (
                  <tr key={c.customerName || idx}>
                    <td className="border border-slate-300 px-1.5 py-1 text-center tabular-nums">
                      {idx + 1}
                    </td>
                    <td className="border border-slate-300 px-2 py-1 font-bold">
                      {c.customerName}
                      {c.isPinned ? " (مثبت)" : ""}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-right tabular-nums">
                      {fmtMoney(c.currentBalance)}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-right font-bold tabular-nums">
                      {fmtMoney(c.expectedAmount)}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-right font-bold text-emerald-800 tabular-nums">
                      {fmtMoney(c.totalCollected)}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-right text-[9px] tabular-nums">
                      {fmtMoney(c.collectedFromTreasury)} / {fmtMoney(c.collectedFromSheet)}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-right font-bold text-rose-700 tabular-nums">
                      {fmtMoney(c.remaining)}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-center tabular-nums">
                      {c.dueDate || "-"}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-center tabular-nums">
                      {`${((c.rate || 0) * 100).toFixed(1)}%`}
                    </td>
                    <td className="border border-slate-300 px-1.5 py-1 text-center font-bold">
                      {c.status}
                    </td>
                    <td className="border border-slate-300 px-2 py-1 text-right">
                      {c.notes || "-"}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {(activePrintWeek.customers || []).length > 0 && (
              <tfoot className="bg-slate-100 font-black">
                <tr>
                  <td colSpan={2} className="border border-slate-300 px-2 py-1.5 text-right">
                    الإجمالي ({(activePrintWeek.customers || []).length} عميل)
                  </td>
                  <td className="border border-slate-300 px-1.5 py-1.5 text-right tabular-nums">
                    {fmtMoney(
                      (activePrintWeek.customers || []).reduce(
                        (s, c) => s + (c.currentBalance || 0),
                        0
                      )
                    )}
                  </td>
                  <td className="border border-slate-300 px-1.5 py-1.5 text-right tabular-nums">
                    {fmtMoney(activePrintWeek.totalExpected)}
                  </td>
                  <td className="border border-slate-300 px-1.5 py-1.5 text-right text-emerald-800 tabular-nums">
                    {fmtMoney(activePrintWeek.totalCollected)}
                  </td>
                  <td className="border border-slate-300 px-1.5 py-1.5 text-right text-[9px] tabular-nums">
                    {fmtMoney(activePrintWeek.collectedFromTreasury)} /{" "}
                    {fmtMoney(activePrintWeek.collectedFromSheet)}
                  </td>
                  <td className="border border-slate-300 px-1.5 py-1.5 text-right text-rose-700 tabular-nums">
                    {fmtMoney(
                      (activePrintWeek.customers || []).reduce(
                        (s, c) => s + (c.remaining || 0),
                        0
                      )
                    )}
                  </td>
                  <td colSpan={4} className="border border-slate-300 px-2 py-1.5" />
                </tr>
              </tfoot>
            )}
          </table>
        </section>
      )}
    </div>
  );
}
