/**
 * Renders a bot chat table (ExportTableSpec) to a PNG image in the browser,
 * for sending via Telegram sendPhoto (VIP + due-today messages only).
 *
 * Reuses the exact technique already proven in export-pdf.ts:
 *  - `html-to-image` `toPng` (already a dependency, ^1.11.13)
 *  - offscreen host at left:-10000px (never display:none — the node must
 *    have layout for html-to-image to measure it)
 *  - Cairo font (the report's Arabic font) loaded before rendering
 *
 * Returns null when rendering is not possible (too many rows, no DOM, or a
 * rendering error) — the caller MUST fall back to the organised per-customer
 * text block in that case; the text must never be lost if the image fails.
 */
import type { ExportTableSpec } from "./types";

const MAX_IMAGE_ROWS = 80;
const FONT_LOAD_TIMEOUT_MS = 2500;
const TO_PNG_TIMEOUT_MS = 12_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function fmtCell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") return Math.round(value).toLocaleString("en-US");
  return String(value);
}

function styledEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  styles: Partial<CSSStyleDeclaration>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  Object.assign(el.style, styles);
  if (text !== undefined) el.textContent = text;
  return el;
}

export async function renderTableSpecToPngBlob(
  table: ExportTableSpec,
): Promise<Blob | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  // Same mobile-RAM safety cap as the PDF raster export (export-pdf.ts).
  if (table.rows.length > MAX_IMAGE_ROWS) return null;

  const { toPng } = await import("html-to-image");
  await Promise.all([
    import("@fontsource/cairo/400.css"),
    import("@fontsource/cairo/600.css"),
    import("@fontsource/cairo/700.css"),
    import("@fontsource/cairo/800.css"),
  ]).catch(() => {});

  const isCashflowDue =
    table.variant === "cashflow-due-overdue" &&
    Array.isArray(table.dueOverdueRows) &&
    table.dueOverdueRows.length > 0;
  const cardWidth = isCashflowDue ? 1040 : 900;

  const host = styledEl("div", {
    position: "fixed",
    left: "-10000px",
    top: "0",
    width: `${cardWidth}px`,
    pointerEvents: "none",
    zIndex: "-1",
    margin: "0",
    padding: "0",
    backgroundColor: "#ffffff",
  });
  host.setAttribute("dir", "rtl");
  document.body.appendChild(host);

  try {
    if (document.fonts) {
      await withTimeout(
        Promise.allSettled([
          document.fonts.load("400 14px Cairo", "أبجد 0123456789"),
          document.fonts.load("700 14px Cairo", "أبجد 0123456789"),
          document.fonts.load("800 14px Cairo", "أبجد 0123456789"),
        ]).then(() => document.fonts.ready),
        FONT_LOAD_TIMEOUT_MS,
        "font-load-timeout",
      ).catch(() => {});
    }

    const page = styledEl("div", {
      position: "relative",
      width: `${cardWidth}px`,
      padding: isCashflowDue ? "0" : "20px 24px",
      backgroundColor: "#ffffff",
      color: "#145b57",
      direction: "rtl",
      fontFamily: "'Cairo', 'IBM Plex Sans Arabic', sans-serif",
      fontVariantNumeric: "tabular-nums",
    });
    page.setAttribute("dir", "rtl");

    if (isCashflowDue && table.dueOverdueRows) {
      const fmtEgp = (n: number) => `${Math.round(n).toLocaleString("en-US")} ج.م`;
      const tableEl = styledEl("table", {
        width: "100%",
        borderCollapse: "collapse",
      });
      const thead = document.createElement("thead");
      const hRow = styledEl("tr", { backgroundColor: "#e8f6f5" });
      const headers: Array<[string, string]> = [
        ["م", "44px"],
        ["الرصيد الحالي", "130px"],
        ["العميل", "auto"],
        ["المتوقع", "125px"],
        ["المحصل", "130px"],
        ["موعد السداد", "155px"],
        ["نسبة السداد", "92px"],
        ["حالة السداد", "104px"],
      ];
      for (const [label, w] of headers) {
        const th = styledEl("th", {
          width: w,
          padding: "12px 8px",
          border: "1px solid #cfe3e0",
          borderBottom: "2px solid #9ed7d2",
          textAlign: "center",
          fontWeight: "800",
          fontSize: "14px",
          color: "#145b57",
          whiteSpace: "nowrap",
        }, label);
        hRow.appendChild(th);
      }
      thead.appendChild(hRow);
      tableEl.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const r of table.dueOverdueRows) {
        const rowBg =
          r.statusLabel === "لم يسدد"
            ? "#fdf4f6"
            : r.statusLabel === "جزئي"
              ? "#fdf8e8"
              : r.statusLabel === "مسدد"
                ? "#effaf4"
                : "#ffffff";
        const tr = styledEl("tr", { backgroundColor: rowBg });
        const cellBase = {
          padding: "10px 8px",
          border: "1px solid #d7e6e4",
          textAlign: "center" as const,
          color: "#145b57",
          whiteSpace: "nowrap" as const,
          fontWeight: "800",
          fontSize: "14px",
        };
        tr.appendChild(styledEl("td", cellBase, String(r.rank)));
        tr.appendChild(styledEl("td", { ...cellBase, fontSize: "14.5px" }, fmtEgp(r.currentBalance)));

        const nameTd = styledEl("td", {
          ...cellBase,
          textAlign: "right",
          whiteSpace: "normal",
          fontSize: "15.5px",
          lineHeight: "1.35",
          padding: "10px 10px",
        });
        nameTd.appendChild(document.createTextNode(r.customerName));
        if (r.isPinned) {
          const wrap = styledEl("div", { marginTop: "4px" });
          wrap.appendChild(
            styledEl("span", {
              display: "inline-block",
              backgroundColor: "#e1f3f1",
              color: "#145b57",
              border: "1px solid #bce2dd",
              borderRadius: "999px",
              padding: "1px 9px",
              fontSize: "11px",
              fontWeight: "700",
            }, "قسط أسبوعي ثابت"),
          );
          nameTd.appendChild(wrap);
        }
        tr.appendChild(nameTd);

        const expTd = styledEl("td", cellBase);
        expTd.appendChild(
          styledEl("span", {
            display: "inline-block",
            backgroundColor: "#ffffff",
            color: "#167570",
            border: "1.5px solid #9fd4ce",
            borderRadius: "999px",
            padding: "3px 12px",
            fontWeight: "800",
            fontSize: "14px",
          }, fmtEgp(r.expectedAmount)),
        );
        tr.appendChild(expTd);

        const colTd = styledEl("td", { ...cellBase, fontSize: "14.5px" });
        colTd.appendChild(styledEl("div", {}, fmtEgp(r.totalCollected)));
        if (r.collectedCash > 0 || r.collectedBank > 0 || r.collectedSheet > 0) {
          const chWrap = styledEl("div", {
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: "3px",
            marginTop: "4px",
          });
          if (r.collectedCash > 0) {
            chWrap.appendChild(styledEl("span", {
              display: "inline-block",
              backgroundColor: "#e4f8ef",
              color: "#0b6e4f",
              border: "1px solid #86dfba",
              borderRadius: "999px",
              padding: "1px 8px",
              fontSize: "11px",
              fontWeight: "700",
            }, `+${fmtEgp(r.collectedCash)} خزينة`));
          }
          if (r.collectedBank > 0) {
            chWrap.appendChild(styledEl("span", {
              display: "inline-block",
              backgroundColor: "#e8f3ff",
              color: "#1559a6",
              border: "1px solid #9cc8f7",
              borderRadius: "999px",
              padding: "1px 8px",
              fontSize: "11px",
              fontWeight: "700",
            }, `+${fmtEgp(r.collectedBank)} بنك`));
          }
          if (r.collectedSheet > 0) {
            chWrap.appendChild(styledEl("span", {
              display: "inline-block",
              backgroundColor: "#fef3d6",
              color: "#926000",
              border: "1px solid #f4cc6c",
              borderRadius: "999px",
              padding: "1px 8px",
              fontSize: "11px",
              fontWeight: "700",
            }, `+${fmtEgp(r.collectedSheet)} شيت`));
          }
          colTd.appendChild(chWrap);
        }
        tr.appendChild(colTd);

        const dueTd = styledEl("td", cellBase);
        const duePill = styledEl("span", {
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          backgroundColor: "#ffffff",
          border: "1.5px solid #e9a6b4",
          borderRadius: "999px",
          padding: "3px 10px",
          whiteSpace: "nowrap",
        });
        duePill.appendChild(styledEl("span", {
          color: "#a6263f",
          fontWeight: "800",
          fontSize: "13.5px",
          direction: "ltr",
        }, r.dueDate));
        if (r.isDueToday) {
          duePill.appendChild(styledEl("span", {
            color: "#8c2f42",
            fontWeight: "700",
            fontSize: "11px",
          }, "اليوم"));
        }
        dueTd.appendChild(duePill);
        tr.appendChild(dueTd);

        tr.appendChild(styledEl("td", { ...cellBase, fontSize: "14.5px" }, `${(r.rate * 100).toFixed(1)}%`));

        const stTd = styledEl("td", cellBase);
        const stStyle =
          r.statusLabel === "لم يسدد"
            ? { backgroundColor: "#fff1f3", color: "#a6263f", border: "1.5px solid #e798a8" }
            : r.statusLabel === "جزئي"
              ? { backgroundColor: "#fef7e0", color: "#9a5d07", border: "1.5px solid #e7bf6a" }
              : r.statusLabel === "مسدد"
                ? { backgroundColor: "#e9fbf2", color: "#0b6e4f", border: "1.5px solid #7cd4ae" }
                : { backgroundColor: "#f4f7f7", color: "#4a6b68", border: "1.5px solid #c9dedc" };
        stTd.appendChild(styledEl("span", {
          display: "inline-block",
          ...stStyle,
          borderRadius: "999px",
          padding: "3px 13px",
          fontWeight: "800",
          fontSize: "13.5px",
        }, r.statusLabel));
        tr.appendChild(stTd);

        tbody.appendChild(tr);
      }
      tableEl.appendChild(tbody);
      page.appendChild(tableEl);
    } else {

    const title = styledEl("div", {
      fontSize: "17px",
      fontWeight: "700",
      marginBottom: "4px",
    }, table.title);
    page.appendChild(title);
    if (table.subtitle) {
      page.appendChild(styledEl("div", {
        fontSize: "13px",
        fontWeight: "400",
        color: "#3a6b68",
        marginBottom: "12px",
      }, table.subtitle));
    }

    const tableEl = styledEl("table", {
      width: "100%",
      borderCollapse: "collapse",
      fontSize: "13px",
    });
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const col of table.columns) {
      const th = styledEl("th", {
        backgroundColor: "#145b57",
        color: "#ffffff",
        fontWeight: "700",
        padding: "8px 6px",
        border: "1px solid #145b57",
        textAlign: col.align === "left" ? "left" : col.align === "center" ? "center" : "right",
        whiteSpace: "nowrap",
      }, col.header);
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    tableEl.appendChild(thead);

    const tbody = document.createElement("tbody");
    table.rows.forEach((row, i) => {
      const tr = document.createElement("tr");
      tr.style.backgroundColor = i % 2 === 0 ? "#ffffff" : "#eff8f7";
      for (const col of table.columns) {
        const td = styledEl("td", {
          padding: "7px 6px",
          border: "1px solid #9ed7d2",
          textAlign: col.align === "left" ? "left" : col.align === "center" ? "center" : "right",
          fontWeight: col.key === "required" ? "700" : "400",
          whiteSpace: col.key === "notes" || col.key === "customer" ? "normal" : "nowrap",
        }, fmtCell(row[col.key]));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    if (table.totalsRow) {
      const tr = document.createElement("tr");
      tr.style.backgroundColor = "#d9efec";
      tr.style.fontWeight = "700";
      for (const col of table.columns) {
        const td = styledEl("td", {
          padding: "8px 6px",
          border: "1px solid #145b57",
          textAlign: col.align === "left" ? "left" : col.align === "center" ? "center" : "right",
          fontWeight: "700",
          whiteSpace: "nowrap",
        }, fmtCell(table.totalsRow[col.key]));
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    tableEl.appendChild(tbody);
    page.appendChild(tableEl);

    page.appendChild(styledEl("div", {
      fontSize: "11px",
      color: "#7a9a97",
      marginTop: "10px",
    }, `شركة النور للأعلاف — ${table.generatedAt || ""}`));
    }

    host.appendChild(page);
    await new Promise<void>((resolve) => {
      if (document.hidden) {
        setTimeout(resolve, 50);
        return;
      }
      const timer = setTimeout(resolve, 100);
      requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      });
    });

    const dataUrl = await withTimeout(
      toPng(page, {
        backgroundColor: "#ffffff",
        pixelRatio: 2,
        cacheBust: false,
      }),
      TO_PNG_TIMEOUT_MS,
      "toPng-timeout",
    );
    const blob = await (await fetch(dataUrl)).blob();
    return blob.size > 0 ? blob : null;
  } catch (err) {
    console.warn("Table image render failed, falling back to text:", err);
    return null;
  } finally {
    host.remove();
  }
}
