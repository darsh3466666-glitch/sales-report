import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { FileText, Monitor, Printer, Smartphone, X } from "lucide-react";
import { toast } from "sonner";
import type { ExportColumnSpec, ExportTableSpec } from "@/lib/agent/types";
import {
  formatExportCellDisplay,
  getExportTonePalette,
  resolveTableOrientation,
} from "@/lib/export-workbook";

const SHEET_FONT_FAMILY = "'Cairo', 'IBM Plex Sans Arabic', sans-serif";
const DYNAMIC_PAGE_STYLE_ID = "dynamic-print-page";
const ISOLATION_STYLE_ID = "agent-print-isolation-style";
const PORTAL_ROOT_ID = "agent-print-report-portal";
const IMPERATIVE_ROOT_ID = "agent-print-imperative-root";

let activeRestoreFn: (() => void) | null = null;

function resolveColumnAlign(
  col: ExportColumnSpec,
): "right" | "center" | "left" {
  if (col.align) return col.align;
  if (
    col.type === "number" ||
    col.type === "currency" ||
    col.type === "percent" ||
    col.type === "date"
  ) {
    return "center";
  }
  return "right";
}

function isNumericCol(col: ExportColumnSpec): boolean {
  return (
    col.type === "number" ||
    col.type === "currency" ||
    col.type === "percent" ||
    col.type === "date"
  );
}

interface PrintableSheetBodyProps {
  table: ExportTableSpec;
}

function PrintableSheetBody({ table }: PrintableSheetBodyProps) {
  const columns =
    table.columns.length > 0
      ? table.columns
      : [{ key: "value", header: "البيان", type: "string" as const }];
  const generatedLabel =
    table.generatedAt || new Date().toISOString().slice(0, 10);
  const compactCells = columns.length >= 7;

  return (
    <div
      dir="rtl"
      style={{
        fontFamily: SHEET_FONT_FAMILY,
        backgroundColor: "#ffffff",
        color: "#145b57",
        direction: "rtl",
        width: "100%",
        boxSizing: "border-box",
        WebkitPrintColorAdjust: "exact",
        printColorAdjust: "exact",
      }}
    >
      <style>{`
        .agent-print-sheet-table { page-break-inside: auto; break-inside: auto; }
        .agent-print-sheet-table thead { display: table-header-group; break-inside: avoid; page-break-inside: avoid; }
        .agent-print-sheet-table tr { break-inside: avoid; page-break-inside: avoid; }
        .agent-print-sheet-root * {
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
        }
      `}</style>

      <div className="agent-print-sheet-root">
        {/* Top Report Banner */}
        <div
          style={{
            backgroundColor: "#145b57",
            color: "#ffffff",
            border: "1px solid #145b57",
            borderBottom: "3px solid #2ba8a2",
            borderRadius: "8px",
            padding: "12px 16px",
            marginBottom: "10px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            <h1
              style={{
                margin: 0,
                fontSize: "17px",
                fontWeight: 800,
                lineHeight: 1.35,
                color: "#ffffff",
              }}
            >
              {table.title || "تقرير"}
            </h1>
            {table.subtitle && (
              <div
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "#eff8f7",
                  lineHeight: 1.35,
                }}
              >
                {table.subtitle}
              </div>
            )}
          </div>
          <div
            style={{
              backgroundColor: "#ffd23f",
              color: "#145b57",
              padding: "4px 10px",
              borderRadius: "999px",
              fontSize: "11px",
              fontWeight: 800,
              whiteSpace: "nowrap",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {generatedLabel}
          </div>
        </div>

        {/* KPI Strip */}
        {table.kpis && table.kpis.length > 0 && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: `repeat(${Math.min(table.kpis.length, 4)}, minmax(0, 1fr))`,
              gap: "8px",
              marginBottom: "10px",
            }}
          >
            {table.kpis.map((kpi, idx) => {
              const hasCustomTone = Boolean(kpi.tone && kpi.tone !== "default");
              const palette = getExportTonePalette(kpi.tone);
              return (
                <div
                  key={`${kpi.label}-${idx}`}
                  style={{
                    backgroundColor: hasCustomTone ? palette.bgHex : "#eff8f7",
                    border: `1px solid ${hasCustomTone ? palette.borderHex : "#9ed7d2"}`,
                    borderRadius: "8px",
                    padding: "7px 10px",
                    breakInside: "avoid",
                    pageBreakInside: "avoid",
                  }}
                >
                  <div
                    style={{
                      fontSize: "10px",
                      fontWeight: 700,
                      color: hasCustomTone ? palette.fgHex : "#1e8c86",
                      marginBottom: "2px",
                    }}
                  >
                    {kpi.label}
                  </div>
                  <div
                    style={{
                      fontSize: "13px",
                      fontWeight: 800,
                      color: hasCustomTone ? palette.fgHex : "#145b57",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {formatExportCellDisplay(kpi.value)}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Data Table */}
        <table
          className="agent-print-sheet-table"
          style={{
            width: "100%",
            borderCollapse: "collapse",
            tableLayout: "auto",
            direction: "rtl",
            backgroundColor: "#ffffff",
            fontSize: compactCells ? "10px" : "11px",
          }}
        >
          <thead>
            <tr style={{ backgroundColor: "#145b57" }}>
              {columns.map((col) => (
                <th
                  key={col.key}
                  style={{
                    backgroundColor: "#145b57",
                    color: "#ffffff",
                    fontWeight: 700,
                    fontSize: compactCells ? "10px" : "11px",
                    textAlign: resolveColumnAlign(col),
                    padding: compactCells ? "6px 5px" : "7px 8px",
                    border: "1px solid #1e8c86",
                    borderBottom: "2px solid #2ba8a2",
                    lineHeight: 1.3,
                  }}
                >
                  {col.header}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {table.rows.length === 0 ? (
              <tr>
                <td
                  colSpan={columns.length}
                  style={{
                    padding: "18px",
                    textAlign: "center",
                    backgroundColor: "#eff8f7",
                    color: "#145b57",
                    border: "1px solid #9ed7d2",
                    fontWeight: 700,
                  }}
                >
                  لا توجد بيانات لعرضها
                </td>
              </tr>
            ) : (
              table.rows.map((row, rIdx) => {
                const tone = table.rowTones?.[rIdx];
                const hasCustomTone = Boolean(tone && tone !== "default");
                const palette = getExportTonePalette(tone);
                const bgHex = hasCustomTone
                  ? palette.bgHex
                  : rIdx % 2 === 1
                    ? "#eff8f7"
                    : "#ffffff";
                const fgHex = hasCustomTone ? palette.fgHex : "#145b57";

                return (
                  <tr
                    key={rIdx}
                    style={{
                      backgroundColor: bgHex,
                      color: fgHex,
                    }}
                  >
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        style={{
                          backgroundColor: bgHex,
                          color: fgHex,
                          fontWeight:
                            hasCustomTone && tone === "danger" ? 700 : 600,
                          fontSize: compactCells ? "9.5px" : "10.5px",
                          textAlign: resolveColumnAlign(col),
                          padding: compactCells ? "5px 5px" : "6px 8px",
                          border: "1px solid #9ed7d2",
                          lineHeight: 1.35,
                          fontVariantNumeric: isNumericCol(col)
                            ? "tabular-nums"
                            : "normal",
                          whiteSpace:
                            col.type === "string" ? "normal" : "nowrap",
                        }}
                      >
                        {formatExportCellDisplay(row[col.key], col.type, "—")}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}

            {table.totalsRow && (
              <tr
                style={{
                  backgroundColor: "#e8f6f5",
                  color: "#145b57",
                }}
              >
                {columns.map((col) => {
                  const val = table.totalsRow?.[col.key];
                  const text =
                    val === "" || val === undefined || val === null
                      ? ""
                      : formatExportCellDisplay(val, col.type, "");
                  return (
                    <td
                      key={col.key}
                      style={{
                        backgroundColor: "#e8f6f5",
                        color: "#145b57",
                        fontWeight: 800,
                        fontSize: compactCells ? "10px" : "11px",
                        textAlign: resolveColumnAlign(col),
                        padding: compactCells ? "6px 5px" : "7px 8px",
                        border: "1px solid #2ba8a2",
                        borderTop: "2px solid #145b57",
                        fontVariantNumeric: isNumericCol(col)
                          ? "tabular-nums"
                          : "normal",
                        whiteSpace: col.type === "string" ? "normal" : "nowrap",
                      }}
                    >
                      {text}
                    </td>
                  );
                })}
              </tr>
            )}
          </tbody>
        </table>

        {/* Footer */}
        <div
          style={{
            marginTop: "10px",
            paddingTop: "6px",
            borderTop: "1px solid #9ed7d2",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            fontSize: "9.5px",
            fontWeight: 600,
            color: "#1e8c86",
          }}
        >
          <span>نظام تقارير المبيعات والتحصيل</span>
          <span
            style={{ color: "#145b57", fontVariantNumeric: "tabular-nums" }}
          >
            إجمالي الصفوف: {table.rows.length} • {generatedLabel}
          </span>
        </div>
      </div>
    </div>
  );
}

function executeIsolatedPrint(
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
  root.render(<PrintableSheetBody table={table} />);

  executeIsolatedPrint(resolvedLayout, IMPERATIVE_ROOT_ID, () => {
    try {
      root.unmount();
    } catch {
      // ignore unmount race
    }
    host.remove();
  });
}

export interface PrintReportSheetProps {
  table: ExportTableSpec | null;
  onClose: () => void;
}

export function PrintReportSheet({ table, onClose }: PrintReportSheetProps) {
  const [layout, setLayout] = useState<"pc" | "mobile">(() =>
    table && resolveTableOrientation(table) === "landscape" ? "pc" : "mobile",
  );
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!table) return;
    setLayout(resolveTableOrientation(table) === "landscape" ? "pc" : "mobile");
  }, [table]);

  useEffect(() => {
    if (!table || typeof document === "undefined") return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      previousFocusRef.current?.focus?.();
    };
  }, [table, onClose]);

  if (!table) return null;

  const handlePrint = () => {
    executeIsolatedPrint(layout, PORTAL_ROOT_ID);
  };

  return (
    <>
      {/* Screen Preview Modal (Pure React - Zero Radix Scroll-Lock Freeze) */}
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5 no-print"
        dir="rtl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="print-report-sheet-title"
      >
        <div
          className="fixed inset-0 bg-black/65 backdrop-blur-xs cursor-pointer"
          onClick={onClose}
          aria-hidden="true"
        />

        <div className="relative z-10 flex flex-col w-full max-w-6xl max-h-[92vh] rounded-2xl border border-[var(--drawer-border,#2ba8a2)] bg-[var(--card,#ffffff)] text-[var(--card-foreground,#145b57)] shadow-2xl overflow-hidden">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 border-b border-border/60 bg-[var(--surface-elevated,#e8f6f5)]">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="p-2 rounded-xl bg-[var(--primary,#167570)] text-[var(--primary-foreground,#ffffff)] shrink-0">
                <FileText className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h2
                  id="print-report-sheet-title"
                  className="text-sm sm:text-base font-extrabold text-[var(--ink-strong,#145b57)] truncate"
                >
                  معاينة الطباعة وحفظ PDF
                </h2>
                <p className="text-xs text-[var(--muted-foreground,#167570)] font-semibold tabular-nums">
                  {table.title} • {table.rows.length} صف
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div
                className="inline-flex items-center rounded-full p-0.5 border border-[var(--border,#1e8c86)] bg-[var(--card,#ffffff)]"
                role="group"
                aria-label="اتجاه الصفحة"
              >
                <button
                  type="button"
                  onClick={() => setLayout("mobile")}
                  className={`min-h-[44px] px-3 rounded-full text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    layout === "mobile"
                      ? "bg-[#167570] text-white"
                      : "text-[var(--foreground,#145b57)] hover:bg-[var(--muted,#e8f6f5)]"
                  }`}
                >
                  <Smartphone className="h-4 w-4 shrink-0" />
                  <span>طولي A4</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLayout("pc")}
                  className={`min-h-[44px] px-3 rounded-full text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                    layout === "pc"
                      ? "bg-[#167570] text-white"
                      : "text-[var(--foreground,#145b57)] hover:bg-[var(--muted,#e8f6f5)]"
                  }`}
                >
                  <Monitor className="h-4 w-4 shrink-0" />
                  <span>عرضي A4</span>
                </button>
              </div>

              <button
                type="button"
                onClick={handlePrint}
                className="min-h-[44px] px-4 rounded-full bg-[#ffd23f] text-[#145b57] hover:brightness-95 font-extrabold text-xs sm:text-sm inline-flex items-center gap-2 cursor-pointer border border-[#926000]/30 shadow-xs transition-all"
              >
                <Printer className="h-4 w-4 shrink-0" />
                <span>طباعة / حفظ PDF</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                aria-label="إغلاق المعاينة"
                className="min-h-[44px] min-w-[44px] rounded-full border border-border/60 bg-[var(--card,#ffffff)] text-[var(--foreground,#145b57)] hover:bg-[var(--muted,#e8f6f5)] inline-flex items-center justify-center cursor-pointer transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Paper Preview Viewport */}
          <div className="flex-1 overflow-auto p-3 sm:p-6 bg-[#e8f6f5] dark:bg-[#0b1b1c]">
            <div
              className="mx-auto bg-white rounded-xl shadow-md border border-[#9ed7d2] p-4 sm:p-6 transition-all"
              style={{
                maxWidth: layout === "pc" ? "1123px" : "794px",
              }}
            >
              <PrintableSheetBody table={table} />
            </div>
          </div>
        </div>
      </div>

      {/* Dedicated White-Paper Print Portal */}
      {typeof document !== "undefined" &&
        createPortal(
          <div id={PORTAL_ROOT_ID} className="print-only" dir="rtl">
            <PrintableSheetBody table={table} />
          </div>,
          document.body,
        )}
    </>
  );
}
