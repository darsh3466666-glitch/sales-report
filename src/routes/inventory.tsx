import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppHeader, type LiveStatusState } from "@/components/layout/AppHeader";
import { setActiveViewContext } from "@/lib/agent/data-hub";
import { toast } from "sonner";

export const Route = createFileRoute("/inventory")({
  ssr: false,
  component: InventoryPage,
});

function InventoryPage() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const manualRefreshPendingRef = useRef(false);
  const [liveStatus, setLiveStatus] = useState<LiveStatusState>("syncing");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [printDate, setPrintDate] = useState<string>("");
  const [printLayout, setPrintLayout] = useState<"pc" | "mobile">("mobile");
  const [iframePrintHeight, setIframePrintHeight] = useState<number>(3000);

  const basePath =
    typeof window !== "undefined" &&
    window.location.pathname.startsWith("/sales-report")
      ? "/sales-report/"
      : "/";

  const iframeSrc = `${basePath}inventory-app/index.html?embedded=1`;

  const syncThemeToIframe = useCallback((themeValue?: string) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const isDark = themeValue
      ? themeValue === "dark"
      : document.documentElement.classList.contains("dark");
    win.postMessage(
      { type: "THEME_SYNC", theme: isDark ? "dark" : "light" },
      window.location.origin,
    );
  }, []);

  useEffect(() => {
    document.title = "إدارة المخزون - شركة النور";
    setActiveViewContext({
      activeSection: "inventory",
      selectedReportDate: printDate || undefined,
    });
  }, [printDate]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      if (data.type === "INVENTORY_STATUS") {
        if (data.status === "live") {
          setLiveStatus("live");
          setIsRefreshing(false);
          if (manualRefreshPendingRef.current) {
            manualRefreshPendingRef.current = false;
            toast.success("تم تحديث بيانات المخزون لحظياً بنجاح");
          }
        } else if (data.status === "syncing") {
          setLiveStatus("syncing");
        } else if (data.status === "stale" || data.status === "error") {
          setLiveStatus("error");
          setIsRefreshing(false);
          if (manualRefreshPendingRef.current) {
            manualRefreshPendingRef.current = false;
            toast.error("فشل تحديث بيانات المخزون");
          }
        }
        if (data.printDate) {
          setPrintDate(String(data.printDate));
        }
      } else if (data.type === "INVENTORY_HEIGHT" && typeof data.height === "number") {
        setIframePrintHeight(Math.max(800, Math.ceil(data.height) + 40));
      } else if (data.type === "INVENTORY_DATA_UPDATED") {
        window.dispatchEvent(
          new CustomEvent("agent:invalidate-section", {
            detail: { section: "inventory", generated_at: data.generated_at },
          }),
        );
      }
    };

    const handleThemeEvent = (event: Event) => {
      const custom = event as CustomEvent<string>;
      syncThemeToIframe(custom.detail);
    };

    const handleStorage = (event: StorageEvent) => {
      if (event.key === "theme" && event.newValue) {
        syncThemeToIframe(event.newValue);
      }
    };

    window.addEventListener("message", handleMessage);
    window.addEventListener("app-theme-change", handleThemeEvent);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("message", handleMessage);
      window.removeEventListener("app-theme-change", handleThemeEvent);
      window.removeEventListener("storage", handleStorage);
    };
  }, [syncThemeToIframe]);

  const handleRefresh = () => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    manualRefreshPendingRef.current = true;
    setIsRefreshing(true);
    setLiveStatus("syncing");
    win.postMessage({ type: "REFRESH_DATA" }, window.location.origin);
  };

  const handlePrint = (layout: "pc" | "mobile") => {
    const win = iframeRef.current?.contentWindow;
    if (!win) {
      toast.error("تعذر الوصول لصفحة المخزون للطباعة");
      return;
    }
    win.postMessage({ type: "PRINT_VIEW", layout }, window.location.origin);
  };

  return (
    <div
      className="h-dvh flex flex-col overflow-hidden bg-background print:block print:h-auto print:overflow-visible"
      dir="rtl"
    >
      <style
        dangerouslySetInnerHTML={{
          __html: `@media print { #inventory-iframe { height: ${iframePrintHeight}px !important; min-height: ${iframePrintHeight}px !important; } }`,
        }}
      />

      <AppHeader
        title="إدارة المخزون"
        activeSection="inventory"
        decorativeBg
        liveStatus={liveStatus}
        liveStatusTitle={
          printDate
            ? `بث مباشر للمخزون — تاريخ التقرير: ${printDate}`
            : "بث مباشر لتقرير المخزون والتسويات"
        }
        onRefresh={handleRefresh}
        isRefreshing={isRefreshing}
        printLayout={printLayout}
        setPrintLayout={setPrintLayout}
        onPrint={handlePrint}
      />

      <main className="flex-1 min-h-0 w-full relative print:block print:h-auto print:overflow-visible">
        <iframe
          id="inventory-iframe"
          ref={iframeRef}
          src={iframeSrc}
          title="تطبيق إدارة المخزون - شركة النور"
          className="w-full h-full border-0 block bg-background print:overflow-visible"
          onLoad={() => syncThemeToIframe()}
        />
      </main>
    </div>
  );
}
