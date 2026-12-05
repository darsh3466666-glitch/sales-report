import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, useMemo, useCallback, useRef } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { setActiveViewContext } from "@/lib/agent/data-hub";
import {
  getLiveCashFlowData,
  recalculateCashFlowSummary,
  saveCustomerOverride,
  archiveCurrentWeekAndStartNew,
  deleteCustomerFromSummary,
  deleteMultipleCustomersFromSummary,
  addCustomerToSummary,
  subscribeCloudSyncStatus,
  isForeignEditMeta,
  getDismissedRemoteEditAt,
  dismissRemoteEditAlert,
  FIRESTORE_CF_COLLECTION,
  FIRESTORE_CF_CYCLE_DOC,
  FIRESTORE_CF_OVERRIDES_DOC,
  FIRESTORE_CF_PREV_WEEK_DOC,
  type CloudSyncStatus,
  type CashFlowSummary,
  type CashFlowEditMeta,
} from "@/lib/cashflow.functions";
import { CashFlowHeader } from "@/components/cashflow/CashFlowHeader";
import { CashFlowTable } from "@/components/cashflow/CashFlowTable";
import { EndCycleModal } from "@/components/cashflow/EndCycleModal";
import { AppHeader } from "@/components/layout/AppHeader";
import { BellRing, Monitor, Smartphone, X } from "lucide-react";
import { toast } from "sonner";

export const Route = createFileRoute("/cashflow")({
  ssr: false,
  component: CashFlowPage,
});

function CashFlowPage() {
  const queryClient = useQueryClient();
  const [cloudSyncStatus, setCloudSyncStatus] = useState<CloudSyncStatus>("idle");
  const [remoteEditAlert, setRemoteEditAlert] = useState<CashFlowEditMeta | null>(null);
  const lastToastedEditAtRef = useRef<string>("");

  const {
    data: fetchedSummary,
    isLoading,
    isFetching,
    refetch,
    dataUpdatedAt,
  } = useQuery({
    queryKey: ["liveCashFlow"],
    queryFn: () => getLiveCashFlowData(),
    refetchInterval: 30000, // Live poll every 30 seconds for JSON/treasury changes
    refetchOnWindowFocus: true, // Auto-refetch when user switches back to tab
    refetchOnReconnect: true,
    staleTime: 0,
  });

  // Real-time Firestore cloud subscription: any edit on PC or Mobile reflects instantly on all other devices!
  useEffect(() => {
    const unsubscribeStatus = subscribeCloudSyncStatus((nextStatus) => {
      setCloudSyncStatus(nextStatus);
      if (nextStatus === "error") {
        toast.error("تعذر حفظ التعديل على السحابة — تأكد من اتصال الإنترنت");
      }
    });

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerRealtimeRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        queryClient.invalidateQueries({ queryKey: ["liveCashFlow"] });
      }, 150);
    };

    const handleRemoteEditMeta = (meta: CashFlowEditMeta | undefined, isLiveUpdate: boolean) => {
      if (!isForeignEditMeta(meta)) return;
      if (meta.at <= getDismissedRemoteEditAt()) return;

      setRemoteEditAlert((prev) => (!prev || meta.at > prev.at ? meta : prev));

      if (isLiveUpdate && lastToastedEditAtRef.current !== meta.at) {
        lastToastedEditAtRef.current = meta.at;
        const detailText = meta.detail ? ` (${meta.detail})` : "";
        toast.warning(`تم ${meta.action}${detailText} من ${meta.deviceLabel}`, {
          duration: 6000,
        });
      }
    };

    const watchDoc = (docId: string) => {
      let isInitial = true;
      return onSnapshot(
        doc(db, FIRESTORE_CF_COLLECTION, docId),
        (snap) => {
          const meta = snap.exists() ? (snap.data()?.lastEdit as CashFlowEditMeta | undefined) : undefined;
          if (isInitial) {
            isInitial = false;
            if (!snap.metadata.hasPendingWrites) {
              handleRemoteEditMeta(meta, false);
            }
            return;
          }
          if (snap.metadata.hasPendingWrites) return;
          handleRemoteEditMeta(meta, true);
          triggerRealtimeRefresh();
        },
        (err) => {
          console.warn(`Realtime listener warning (${docId}):`, err);
        }
      );
    };

    const unsubCycle = watchDoc(FIRESTORE_CF_CYCLE_DOC);
    const unsubOverrides = watchDoc(FIRESTORE_CF_OVERRIDES_DOC);
    const unsubPrevWeek = watchDoc(FIRESTORE_CF_PREV_WEEK_DOC);

    return () => {
      unsubscribeStatus();
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubCycle();
      unsubOverrides();
      unsubPrevWeek();
    };
  }, [queryClient]);

  // Local optimistic summary state (for 0ms instant UI responses without freeze)
  const [activeSummary, setActiveSummary] = useState<CashFlowSummary | null>(null);
  const [isEndCycleModalOpen, setIsEndCycleModalOpen] = useState(false);

  // Sync with fetched data whenever network query returns
  useEffect(() => {
    if (fetchedSummary) {
      setActiveSummary(fetchedSummary);
    } else {
      setActiveViewContext({ activeSection: "cashflow" });
    }
  }, [fetchedSummary]);

  // Keep Agent Data Hub synced immediately whenever activeSummary changes (fetch, Firestore, or local edit)
  useEffect(() => {
    if (!activeSummary) return;
    setActiveViewContext({
      activeSection: "cashflow",
      selectedReportDate: activeSummary.weekStart || undefined,
    });
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("agent:invalidate-section", {
          detail: { section: "cashflow", liveCashflow: activeSummary },
        }),
      );
    }
  }, [activeSummary]);

  const lastUpdatedTime = useMemo(() => {
    if (!dataUpdatedAt) return "الآن";
    return new Date(dataUpdatedAt).toLocaleTimeString("ar-EG-u-nu-latn");
  }, [dataUpdatedAt]);

  const handleEndCycleConfirm = async () => {
    if (!activeSummary) return;
    try {
      const result = await archiveCurrentWeekAndStartNew(activeSummary);
      setActiveSummary(result.newSummary);
      toast.success("تم أرشفة الأسبوع بنجاح وتجميد خط الأساس للأسبوع الجديد!");
      await refetch();
    } catch (err) {
      console.error("End cycle error:", err);
      toast.error("حدث خطأ أثناء أرشفة الأسبوع");
    }
  };

  // Handle instant customer updates: updates memory immediately, writes localStorage safely, zero freeze!
  const handleCustomerSave = useCallback(
    (
      customerName: string,
      updates: { expectedAmount: number; isPinned: boolean; notes?: string }
    ) => {
      saveCustomerOverride(customerName, updates);

      setActiveSummary((prev) => {
        if (!prev) return prev;
        return recalculateCashFlowSummary(prev, customerName, updates, {
          skipSaveCycle: true,
        });
      });

      toast.success(`تم حفظ بيانات العميل: ${customerName}`);
    },
    []
  );

  const handleCustomerDelete = useCallback((customerName: string) => {
    setActiveSummary((prev) => {
      if (!prev) return prev;
      return deleteCustomerFromSummary(prev, customerName);
    });
  }, []);

  const handleCustomersBulkDelete = useCallback((customerNames: string[]) => {
    setActiveSummary((prev) => {
      if (!prev) return prev;
      return deleteMultipleCustomersFromSummary(prev, customerNames);
    });
  }, []);

  const handleCustomerAdd = useCallback(
    (newCust: {
      customerName: string;
      expectedAmount: number;
      currentBalance?: number;
      dueDate?: string;
      notes?: string;
      isPinned?: boolean;
    }) => {
      setActiveSummary((prev) => {
        if (!prev) return prev;
        return addCustomerToSummary(prev, newCust);
      });
    },
    []
  );

  useEffect(() => {
    document.title = "تقرير التدفقات النقدية (Cash Flow)";
  }, []);

  const [printLayout, setPrintLayout] = useState<"pc" | "mobile">("mobile");

  return (
    <div
      className={`min-h-screen bg-background print-layout-container print-layout-${printLayout}`}
      dir="rtl"
    >
      {/* Dynamic Print Orientation Tag */}
      {printLayout === "pc" ? (
        <style
          dangerouslySetInnerHTML={{
            __html:
              "@media print { @page { size: A4 landscape !important; margin: 5mm 6mm !important; } }",
          }}
        />
      ) : (
        <style
          dangerouslySetInnerHTML={{
            __html:
              "@media print { @page { size: A4 portrait !important; margin: 4mm 5mm !important; } }",
          }}
        />
      )}

      <AppHeader
        title="التدفقات النقدية (Cash Flow)"
        activeSection="cashflow"
        decorativeBg
        liveStatus={
          cloudSyncStatus === "syncing"
            ? "syncing"
            : cloudSyncStatus === "error"
            ? "error"
            : "live"
        }
        liveStatusTitle="بث مباشر ومزامنة لحظية بين الكمبيوتر والموبايل"
        onRefresh={async () => {
          try {
            await refetch();
            toast.success("تم تحديث بيانات الكاش فلو لحظياً بنجاح");
          } catch {
            toast.error("فشل تحديث البيانات");
          }
        }}
        isRefreshing={isFetching}
        historyTo="/cashflow/history"
        historyTitle="سجل وأرشيف الأسابيع السابقة"
        printLayout={printLayout}
        setPrintLayout={setPrintLayout}
      />

      {/* Main Content Area */}
      <main className="container mx-auto px-3 sm:px-4 py-6 space-y-6">
        {isLoading && !activeSummary ? (
          <div className="p-16 text-center space-y-3" dir="rtl">
            <div className="h-8 w-8 border-3 border-primary border-t-transparent rounded-full animate-spin mx-auto" />
            <div className="text-sm font-semibold text-muted-foreground">
              جاري تحميل بيانات التدفقات النقدية والاتصال بالخزينة...
            </div>
          </div>
        ) : activeSummary ? (
          <>
            {remoteEditAlert && (
              <div
                role="alert"
                className="print:hidden flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-foreground shadow-sm"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <div className="shrink-0 rounded-xl bg-amber-500/20 p-2 text-amber-700 dark:text-amber-300">
                    {remoteEditAlert.deviceLabel.includes("موبايل") ? (
                      <Smartphone className="h-5 w-5" />
                    ) : (
                      <Monitor className="h-5 w-5" />
                    )}
                  </div>
                  <div className="min-w-0 space-y-0.5 text-sm">
                    <div className="flex items-center gap-1.5 font-bold text-amber-900 dark:text-amber-200">
                      <BellRing className="h-4 w-4 shrink-0" />
                      <span>تنبيه: تم تعديل الكاش فلو من جهاز آخر ({remoteEditAlert.deviceLabel})</span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      الإجراء: <span className="font-semibold text-foreground">{remoteEditAlert.action}</span>
                      {remoteEditAlert.detail ? (
                        <>
                          {" — "}
                          <span className="font-semibold text-foreground">{remoteEditAlert.detail}</span>
                        </>
                      ) : null}
                      {" • "}
                      <span>
                        الساعة{" "}
                        {new Date(remoteEditAlert.at).toLocaleTimeString("ar-EG-u-nu-latn", {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    dismissRemoteEditAlert(remoteEditAlert.at);
                    setRemoteEditAlert(null);
                  }}
                  className="inline-flex min-h-11 items-center justify-center gap-1.5 self-end sm:self-center shrink-0 rounded-xl border border-amber-500/30 bg-background/80 px-3.5 py-2 text-xs font-semibold text-foreground hover:bg-amber-500/15 transition-colors cursor-pointer"
                >
                  <X className="h-4 w-4" />
                  <span>تم الاطلاع</span>
                </button>
              </div>
            )}
            <CashFlowHeader
              summary={activeSummary}
              lastUpdatedTime={lastUpdatedTime || "الآن"}
              onEndCycle={() => setIsEndCycleModalOpen(true)}
            />
            <CashFlowTable
              summary={activeSummary}
              onCustomerSave={handleCustomerSave}
              onCustomerDelete={handleCustomerDelete}
              onCustomersBulkDelete={handleCustomersBulkDelete}
              onCustomerAdd={handleCustomerAdd}
              onRefresh={() => refetch()}
            />
            <EndCycleModal
              isOpen={isEndCycleModalOpen}
              onClose={() => setIsEndCycleModalOpen(false)}
              summary={activeSummary}
              onConfirm={handleEndCycleConfirm}
            />
          </>
        ) : (
          <div className="p-12 text-center text-muted-foreground bg-card rounded-2xl border border-destructive/20">
            فشل تحميل بيانات الكاش فلو. يرجى إعادة المحاولة.
          </div>
        )}
      </main>
    </div>
  );
}
