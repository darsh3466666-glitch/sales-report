import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import type { ExportTableSpec } from "@/lib/agent/types";
import { resolveTableOrientation } from "@/lib/export-workbook";
import { PrintableSheetBody } from "./PrintReportSheet";

const DYNAMIC_PAGE_STYLE_ID = "dynamic-print-page";
const ISOLATION_STYLE_ID = "agent-print-isolation-style";

export const PORTAL_ROOT_ID = "agent-print-portal-root";
export const IMPERATIVE_ROOT_ID = "agent-print-imperative-root";

let activeRestoreFn: (() => void) | null = null;
let activeImperativeRoot: Root | null = null;

export function resolvePrintPortalRoot(
  id = PORTAL_ROOT_ID,
): HTMLElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  const appRoot = document.getElementById("root");
  let el = document.getElementById(id);
  // Guarantee a dedicated sibling container on document.body (never document.body itself or inside #root)
  if (!el || el === document.body || appRoot?.contains(el)) {
    if (el && el !== document.body && appRoot?.contains(el)) {
      el.remove();
    }
    el = document.createElement("div");
    el.id = id;
    el.className = "print-only";
    el.setAttribute("dir", "rtl");
    document.body.appendChild(el);
  }
  return el;
}

export function executeIsolatedPrint(
  layout: "pc" | "mobile",
  targetRootId: string,
  onAfterRestore?: () => void,
): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  // Ensure any previous print session is restored cleanly first
  if (activeRestoreFn) {
    activeRestoreFn();
  }

  // 1. Apply @page orientation rule matching PrintDialog.tsx
  let pageStyleEl = document.getElementById(
    DYNAMIC_PAGE_STYLE_ID,
  ) as HTMLStyleElement | null;
  if (!pageStyleEl) {
    pageStyleEl = document.createElement("style");
    pageStyleEl.id = DYNAMIC_PAGE_STYLE_ID;
    document.head.appendChild(pageStyleEl);
  }
  const previousPageStyle = pageStyleEl.textContent || "";
  pageStyleEl.textContent =
    layout === "mobile"
      ? "@media print { @page { size: A4 portrait !important; margin: 6mm 7mm !important; } }"
      : "@media print { @page { size: A4 landscape !important; margin: 6mm 8mm !important; } }";

  // 2. Isolate ONLY targetRootId during print so background routes do not leak into PDF
  let isolationStyleEl = document.getElementById(
    ISOLATION_STYLE_ID,
  ) as HTMLStyleElement | null;
  if (!isolationStyleEl) {
    isolationStyleEl = document.createElement("style");
    isolationStyleEl.id = ISOLATION_STYLE_ID;
    document.head.appendChild(isolationStyleEl);
  }
  isolationStyleEl.textContent = `
    @media print {
      body > *:not(#${targetRootId}) { display: none !important; }
      #${targetRootId} {
        display: block !important;
        position: static !important;
        width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        background: #ffffff !important;
      }
    }
  `;

  // 3. Ensure clean body/html styles so nothing freezes
  document.body.style.pointerEvents = "";
  document.body.style.overflow = "";
  document.body.removeAttribute("data-scroll-locked");
  if (document.documentElement) {
    document.documentElement.style.pointerEvents = "";
    document.documentElement.style.overflow = "";
  }

  // 4. Temporarily remove dark mode for crisp white-paper printing
  const wasDark = document.documentElement.classList.contains("dark");
  if (wasDark) {
    document.documentElement.classList.remove("dark");
  }

  let restored = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const restoreStyles = () => {
    if (restored) return;
    restored = true;
    activeRestoreFn = null;

    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }

    if (wasDark) {
      document.documentElement.classList.add("dark");
    }
    document.body.style.pointerEvents = "";
    document.body.style.overflow = "";
    document.body.removeAttribute("data-scroll-locked");

    isolationStyleEl?.remove();
    if (pageStyleEl) {
      if (previousPageStyle) {
        pageStyleEl.textContent = previousPageStyle;
      } else {
        pageStyleEl.remove();
      }
    }

    window.removeEventListener("afterprint", restoreStyles);
    onAfterRestore?.();
  };

  activeRestoreFn = restoreStyles;
  window.addEventListener("afterprint", restoreStyles);
  fallbackTimer = setTimeout(restoreStyles, 1500);

  requestAnimationFrame(() => {
    setTimeout(() => {
      try {
        window.print();
      } catch (err) {
        console.error("Print error:", err);
        toast.error("تعذر فتح نافذة الطباعة تلقائياً");
        restoreStyles();
      }
    }, 120);
  });
}

export function triggerPrintTable(
  table: ExportTableSpec,
  layout?: "pc" | "mobile",
): void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return;
  }

  const resolvedLayout =
    layout ??
    (resolveTableOrientation(table) === "landscape" ? "pc" : "mobile");

  if (activeImperativeRoot) {
    try {
      activeImperativeRoot.unmount();
    } catch {
      // ignore unmount race
    }
    activeImperativeRoot = null;
  }

  const stale = document.getElementById(IMPERATIVE_ROOT_ID);
  if (stale) {
    stale.remove();
  }

  const host = document.createElement("div");
  host.id = IMPERATIVE_ROOT_ID;
  host.className = "print-only";
  host.setAttribute("dir", "rtl");
  document.body.appendChild(host);

  const root = createRoot(host);
  activeImperativeRoot = root;
  root.render(createElement(PrintableSheetBody, { table }));

  executeIsolatedPrint(resolvedLayout, IMPERATIVE_ROOT_ID, () => {
    if (activeImperativeRoot === root) {
      activeImperativeRoot = null;
    }
    try {
      root.unmount();
    } catch {
      // ignore unmount race
    }
    host.remove();
  });
}
