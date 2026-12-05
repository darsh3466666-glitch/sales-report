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

  // Mobile FAB (below `sm`): draggable, persists its corner. The stored
  // value used to be only the side ("left" | "right" = bottom corners);
  // readFabCorner() migrates those to "bottom-left" | "bottom-right".
  const FAB_CORNER_KEY = "gt_agent_dock_fab_side_v1";
  type FabCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
  const FAB_CORNERS: FabCorner[] = [
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
  ];
  function readFabCorner(): FabCorner {
    if (typeof window === "undefined") return "bottom-left";
    try {
      const v = window.localStorage.getItem(FAB_CORNER_KEY);
      if (v && (FAB_CORNERS as string[]).includes(v)) return v as FabCorner;
      // Backward compat: old values stored only the side (bottom corners).
      if (v === "left") return "bottom-left";
      if (v === "right") return "bottom-right";
    } catch {
      // ignore storage errors
    }
    return "bottom-left";
  }
  const [fabCorner, setFabCorner] = useState<FabCorner>(readFabCorner);
  const [fabDragPos, setFabDragPos] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const fabRef = useRef<HTMLButtonElement | null>(null);
  const fabDragRef = useRef<{
    startX: number;
    startY: number;
    moved: boolean;
    pointerId: number;
  } | null>(null);

  const persistFabCorner = useCallback((corner: FabCorner) => {
    setFabCorner(corner);
    try {
      window.localStorage.setItem(FAB_CORNER_KEY, corner);
    } catch {
      // ignore storage errors
    }
  }, []);

  // Nearest of the four corners by release point (quadrant split: the
  // corners are symmetric, so the quadrant boundary is the equidistant
  // line; safe-area insets shift it by only a few px).
  const snapCorner = useCallback((x: number, y: number): FabCorner => {
    const vertical = y < window.innerHeight / 2 ? "top" : "bottom";
    const horizontal = x < window.innerWidth / 2 ? "left" : "right";
    return `${vertical}-${horizontal}` as FabCorner;
  }, []);

  const onFabPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    fabDragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      pointerId: e.pointerId,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore capture errors
    }
  };

  const onFabPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 8) return; // still a tap so far
    d.moved = true;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    setFabDragPos({
      x: Math.min(Math.max(e.clientX, 28), vw - 28),
      y: Math.min(Math.max(e.clientY, 28), vh - 28),
    });
  };

  const endFabDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDragRef.current;
    fabDragRef.current = null;
    setFabDragPos(null);
    if (!d) return;
    if (!d.moved) {
      // Real tap: open the drawer on the chat tab (alerts stay reachable
      // via the drawer's own tabs).
      if (fabRef.current) triggerRef.current = fabRef.current;
      setActiveTab("chat");
      setOpen(true);
      return;
    }
    // Dragged: snap to the nearest of the four corners and remember it.
    persistFabCorner(snapCorner(e.clientX, e.clientY));
  };

  const cancelFabDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = fabDragRef.current;
    fabDragRef.current = null;
    setFabDragPos(null);
    if (d?.moved) {
      persistFabCorner(snapCorner(e.clientX, e.clientY));
    }
  };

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
      {/* Desktop pill (sm and up) — unchanged. Hidden on mobile, where
          the compact draggable FAB below takes over. */}
      <div
        className="fixed bottom-4 left-4 z-30 no-print pb-[env(safe-area-inset-bottom)] hidden sm:flex items-center gap-1.5"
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

      {/* Mobile FAB (below `sm` only): one compact 48x48 circular button,
          icon-only, with the active-alert count as a corner badge. Drag it
          to any of the four corners; a tap opens the drawer on the chat tab.
          `touch-none` applies only to this button, so page scrolling and
          pinch-zoom elsewhere are untouched. */}
      <div
        className="fixed z-30 no-print sm:hidden"
        style={
          fabDragPos
            ? {
                left: fabDragPos.x,
                top: fabDragPos.y,
                transform: "translate(-50%, -50%)",
              }
            : {
                ...(fabCorner.startsWith("top")
                  ? { top: "calc(1rem + env(safe-area-inset-top))" }
                  : {
                      bottom: "calc(1rem + env(safe-area-inset-bottom))",
                    }),
                ...(fabCorner.endsWith("left")
                  ? { left: "1rem" }
                  : { right: "1rem" }),
              }
        }
      >
        <button
          ref={fabRef}
          type="button"
          onPointerDown={onFabPointerDown}
          onPointerMove={onFabPointerMove}
          onPointerUp={endFabDrag}
          onPointerCancel={cancelFabDrag}
          aria-label="فتح المساعد المالي الذكي (Ctrl+K)"
          title="المساعد المالي الذكي (Ctrl+K / Alt+A)"
          className="relative w-12 h-12 rounded-full inline-flex items-center justify-center bg-[var(--dock-bg)] text-[var(--dock-fg)] border-2 border-[var(--dock-border)] shadow-[var(--dock-shadow)] backdrop-blur-md touch-none select-none cursor-grab active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Bot className="w-6 h-6 text-primary shrink-0" />
          <span role="status" aria-atomic="true" className="sr-only">
            {activeCount} تنبيهات نشطة
          </span>
          {activeCount > 0 && (
            <span
              className={`absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full text-[11px] font-black tabular-nums inline-flex items-center justify-center ${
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
