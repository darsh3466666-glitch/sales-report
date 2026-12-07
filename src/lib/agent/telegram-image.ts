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
    import("@fontsource/cairo/700.css"),
  ]).catch(() => {});

  const host = styledEl("div", {
    position: "fixed",
    left: "-10000px",
    top: "0",
    width: "900px",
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
          document.fonts.load('400 14px Cairo', "أبجد 0123456789"),
          document.fonts.load('700 14px Cairo', "أبجد 0123456789"),
        ]).then(() => document.fonts.ready),
        FONT_LOAD_TIMEOUT_MS,
        "font-load-timeout",
      ).catch(() => {});
    }

    const page = styledEl("div", {
      position: "relative",
      width: "900px",
      padding: "20px 24px",
      backgroundColor: "#ffffff",
      color: "#145b57",
      direction: "rtl",
      fontFamily: "'Cairo', 'IBM Plex Sans Arabic', sans-serif",
    });
    page.setAttribute("dir", "rtl");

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
