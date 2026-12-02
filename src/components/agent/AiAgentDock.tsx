import { useCallback, useEffect, useRef, useState } from "react";
import { useRouterState } from "@tanstack/react-router";
import { Bell, Bot } from "lucide-react";
import type { AgentAnomaly, AlertAcksMap } from "@/lib/agent/types";
import { getAgentAnomalies, subscribeAgentHub } from "@/lib/agent/data-hub";
import {
  fetchAlertAcks,
  getLocalAlertAcks,
  subscribeAlertAcks,
} from "@/lib/agent/settings-sync";
import { fmtNumber } from "@/lib/formatters";
import { AiAgentDrawer, type AgentDrawerTab } from "./AiAgentDrawer";

export function AiAgentDock() {
  const pathname = useRouterState({
    select: (s) => s.location.pathname || "",
  });
  const isReadOnlyView =
    pathname.includes("/view") ||
    (typeof window !== "undefined" &&
      window.location.pathname.includes("/view"));

  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<AgentDrawerTab>("chat");
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [anomalies, setAnomalies] = useState<AgentAnomaly[]>([]);
  const [acks, setAcks] = useState<AlertAcksMap>(() => getLocalAlertAcks());

  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const syncAnomalies = useCallback(async () => {
    try {
      const list = await getAgentAnomalies();
      setAnomalies(Array.isArray(list) ? list : []);
    } catch {
      // Ignore transient worker init errors
    }
  }, []);

  useEffect(() => {
    void syncAnomalies();
    void fetchAlertAcks().then(setAcks).catch(() => {});

    const unsubHub = subscribeAgentHub(() => {
      void syncAnomalies();
    });
    const unsubAcks = subscribeAlertAcks((next) => {
      setAcks(next);
    });
    const onLocalAcksChanged = (e: Event) => {
      const detail = (e as CustomEvent<AlertAcksMap>)?.detail;
      if (detail) setAcks(detail);
      else setAcks(getLocalAlertAcks());
    };
    window.addEventListener("agent:acks-changed", onLocalAcksChanged);

    return () => {
      unsubHub();
      unsubAcks();
      window.removeEventListener("agent:acks-changed", onLocalAcksChanged);
    };
  }, [syncAnomalies]);

  // Global keyboard shortcut: Ctrl+K / Cmd+K or Alt+A
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const isCtrlK =
        (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k";
      const isAltA = e.altKey && e.key.toLowerCase() === "a";
      if (isCtrlK || isAltA) {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Global event listener: window.dispatchEvent(new CustomEvent("agent:open-drawer", { detail: { tab: "alerts" } }))
  useEffect(() => {
    const onOpenDrawer = (e: Event) => {
      const detail = (
        e as CustomEvent<{ tab?: AgentDrawerTab; prompt?: string }>
      )?.detail;
      const requestedTab = detail?.tab ?? "chat";
      const safeTab: AgentDrawerTab =
        isReadOnlyView && requestedTab === "settings" ? "chat" : requestedTab;
      setActiveTab(safeTab);
      if (detail?.prompt) {
        setPendingPrompt(detail.prompt);
      }
      setOpen(true);
    };
    window.addEventListener("agent:open-drawer", onOpenDrawer);
    return () => window.removeEventListener("agent:open-drawer", onOpenDrawer);
  }, [isReadOnlyView]);

  let activeCount = 0;
  let dangerCount = 0;
  for (const item of anomalies) {
    if (acks[item.id]) continue;
    activeCount++;
    if (item.severity === "danger") dangerCount++;
  }

  return (
    <>
      <div
        className="fixed bottom-4 left-4 z-30 no-print pb-[env(safe-area-inset-bottom)] flex items-center gap-1.5"
        dir="rtl"
      >
        <div className="inline-flex items-center rounded-full bg-[var(--dock-bg)] text-[var(--dock-fg)] border-2 border-[var(--dock-border)] shadow-[var(--dock-shadow)] backdrop-blur-md p-1 gap-1">
          <button
            ref={triggerRef}
            type="button"
            onClick={() => {
              setActiveTab("chat");
              setOpen(true);
            }}
            aria-label="فتح المساعد المالي الذكي (Ctrl+K)"
            title="المساعد المالي الذكي (Ctrl+K / Alt+A)"
            className="min-h-[44px] px-3.5 py-1.5 rounded-full inline-flex items-center gap-2 text-xs sm:text-sm font-black hover:bg-primary/15 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Bot className="w-5 h-5 text-primary shrink-0" />
            <span>المساعد المالي</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActiveTab("alerts");
              setOpen(true);
            }}
            aria-label={`عرض التنبيهات (${activeCount} تنبيهات نشطة)`}
            title="عرض التنبيهات النشطة"
            className="min-h-[44px] min-w-[44px] px-2.5 py-1.5 rounded-full inline-flex items-center justify-center gap-1.5 hover:bg-primary/15 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Bell
              className={`w-4 h-4 shrink-0 ${
                dangerCount > 0
                  ? "text-[var(--coral-ink)]"
                  : "text-[var(--warning-ink)]"
              }`}
            />
            <span role="status" aria-atomic="true" className="sr-only">
              {activeCount} تنبيهات نشطة
            </span>
            {activeCount > 0 && (
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-black tabular-nums ${
                  dangerCount > 0
                    ? "bg-[var(--dock-badge-bg)] text-[var(--dock-badge-fg)]"
                    : "bg-accent text-accent-foreground"
                }`}
              >
                {fmtNumber(activeCount)}
              </span>
            )}
          </button>
        </div>
      </div>

      <AiAgentDrawer
        open={open}
        activeTab={activeTab}
        onTabChange={(t) =>
          setActiveTab(isReadOnlyView && t === "settings" ? "chat" : t)
        }
        onClose={() => setOpen(false)}
        returnFocusRef={triggerRef}
        activeAlertCount={activeCount}
        dangerAlertCount={dangerCount}
        pendingPrompt={pendingPrompt}
        onPendingPromptConsumed={() => setPendingPrompt(null)}
      />
    </>
  );
}
