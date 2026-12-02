import type {
  ExportColumnSpec,
  ExportRowRecord,
  ExportTableSpec,
} from "@/lib/agent/types";
import {
  formatExportCellDisplay,
  getExportTonePalette,
  resolveTableOrientation,
  sanitizeExportFilename,
} from "./export-workbook";

const MAX_RASTER_ROWS = 80;
const PDF_FONT_FAMILY = "'Cairo', 'IBM Plex Sans Arabic', sans-serif";
const PDF_ROW_FALLBACK_REASON =
  "الجدول يتجاوز 80 صف؛ تم التحويل للطباعة المتجهة لحماية ذاكرة المتصفح.";

let cachedCairoFontCssPromise: Promise<string | undefined> | null = null;

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ""));
    reader.onerror = () =>
      reject(reader.error || new Error("FileReader error"));
    reader.readAsDataURL(blob);
  });
}

async function extractLocalCairoFontEmbedCss(): Promise<string | undefined> {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return undefined;
  }
  const rules: string[] = [];
  const origin = window.location.origin;

  for (const sheet of Array.from(document.styleSheets)) {
    // Skip cross-origin sheets (e.g. Google Fonts) to avoid CORS SecurityError / offline fetch failures
    if (sheet.href && !sheet.href.startsWith(origin)) {
      continue;
    }
    let cssRules: CSSRuleList;
    try {
      cssRules = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of Array.from(cssRules)) {
      if (rule.type !== CSSRule.FONT_FACE_RULE) continue;
      const fontRule = rule as CSSFontFaceRule;
      const family = fontRule.style
        .getPropertyValue("font-family")
        .replace(/["']/g, "")
        .trim();
      if (!family.toLowerCase().includes("cairo")) continue;

      let cssText = fontRule.cssText;
      const baseHref = sheet.href || window.location.href;
      const urlMatches = [...cssText.matchAll(/url\(["']?([^"')]+)["']?\)/g)];
      for (const match of urlMatches) {
        const rawUrl = match[1];
        if (!rawUrl || rawUrl.startsWith("data:")) continue;
        try {
          const absUrl = new URL(rawUrl, baseHref).href;
          if (!absUrl.startsWith(origin)) continue;
          const resp = await fetch(absUrl);
          if (!resp.ok) continue;
          const dataUrl = await blobToDataUrl(await resp.blob());
          cssText = cssText.replace(match[0], `url("${dataUrl}")`);
        } catch {
          // Keep original rule URL if local asset conversion fails
        }
      }
      rules.push(cssText);
    }
  }

  return rules.length > 0 ? rules.join("\n") : undefined;
}

async function getLocalCairoFontCss(): Promise<string | undefined> {
  if (!cachedCairoFontCssPromise) {
    cachedCairoFontCssPromise = extractLocalCairoFontEmbedCss().catch(
      () => undefined,
    );
  }
  const resolved = await cachedCairoFontCssPromise;
  if (!resolved) {
    // Allow retry if stylesheets hadn't settled yet
    cachedCairoFontCssPromise = null;
  }
  return resolved;
}

async function ensureCairoFontsReady(): Promise<void> {
  if (typeof document === "undefined" || !("fonts" in document)) return;
  try {
    await Promise.allSettled([
      document.fonts.load("400 14px Cairo", "أبجد 0123456789"),
      document.fonts.load("600 14px Cairo", "أبجد 0123456789"),
      document.fonts.load("700 14px Cairo", "أبجد 0123456789"),
      document.fonts.load("800 14px Cairo", "أبجد 0123456789"),
    ]);
    await document.fonts.ready;
  } catch {
    // Proceed even if browser font loading API throws in restricted environments
  }
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function resolveCellAlign(col: ExportColumnSpec): "right" | "center" | "left" {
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

function isNumericColumn(col: ExportColumnSpec): boolean {
  return (
    col.type === "number" ||
    col.type === "currency" ||
    col.type === "percent" ||
    col.type === "date"
  );
}

function createStyledEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  styles: Partial<CSSStyleDeclaration>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  Object.assign(el.style, {
    boxSizing: "border-box",
    fontFamily: PDF_FONT_FAMILY,
    boxShadow: "none",
    textShadow: "none",
    outline: "none",
    ...styles,
  });
  if (text !== undefined) {
    el.textContent = text;
  }
  return el;
}

function buildFullHeaderBlock(
  table: ExportTableSpec,
  compactMode: boolean,
): HTMLDivElement {
  const wrap = createStyledEl("div", {
    marginBottom: "10px",
    borderColor: "#2ba8a2",
    backgroundColor: "#ffffff",
  });

  const banner = createStyledEl("div", {
    backgroundColor: "#145b57",
    color: "#ffffff",
    padding: compactMode ? "10px 14px" : "12px 16px",
    borderRadius: "8px",
    border: "1px solid #145b57",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
  });

  const titleCol = createStyledEl("div", {
    display: "flex",
    flexDirection: "column",
    gap: "3px",
  });

  const titleEl = createStyledEl(
    "h1",
    {
      margin: "0",
      fontSize: compactMode ? "15px" : "17px",
      fontWeight: "800",
      lineHeight: "1.35",
      color: "#ffffff",
    },
    table.title || "تقرير",
  );
  titleCol.appendChild(titleEl);

  if (table.subtitle) {
    const subEl = createStyledEl(
      "div",
      {
        fontSize: "11px",
        fontWeight: "600",
        color: "#eff8f7",
        lineHeight: "1.35",
      },
      table.subtitle,
    );
    titleCol.appendChild(subEl);
  }
  banner.appendChild(titleCol);

  const badgeText = table.generatedAt || new Date().toISOString().slice(0, 10);
  const badge = createStyledEl(
    "div",
    {
      backgroundColor: "#ffd23f",
      color: "#145b57",
      padding: "4px 10px",
      borderRadius: "999px",
      fontSize: "10.5px",
      fontWeight: "800",
      whiteSpace: "nowrap",
      fontVariantNumeric: "tabular-nums",
      border: "1px solid #ffd23f",
    },
    badgeText,
  );
  banner.appendChild(badge);
  wrap.appendChild(banner);

  if (table.kpis && table.kpis.length > 0) {
    const kpiCount = Math.min(table.kpis.length, compactMode ? 3 : 4);
    const kpiGrid = createStyledEl("div", {
      display: "grid",
      gridTemplateColumns: `repeat(${kpiCount}, minmax(0, 1fr))`,
      gap: "8px",
      marginTop: "8px",
    });

    for (const kpi of table.kpis) {
      const hasCustomTone = Boolean(kpi.tone && kpi.tone !== "default");
      const palette = getExportTonePalette(kpi.tone);
      const card = createStyledEl("div", {
        backgroundColor: hasCustomTone ? palette.bgHex : "#eff8f7",
        border: `1px solid ${hasCustomTone ? palette.borderHex : "#9ed7d2"}`,
        borderRadius: "8px",
        padding: "7px 10px",
        display: "flex",
        flexDirection: "column",
        gap: "2px",
      });

      const labelEl = createStyledEl(
        "div",
        {
          fontSize: "10px",
          fontWeight: "700",
          color: hasCustomTone ? palette.fgHex : "#1e8c86",
          lineHeight: "1.3",
        },
        kpi.label,
      );
      const valEl = createStyledEl(
        "div",
        {
          fontSize: "13px",
          fontWeight: "800",
          color: hasCustomTone ? palette.fgHex : "#145b57",
          fontVariantNumeric: "tabular-nums",
          lineHeight: "1.25",
        },
        formatExportCellDisplay(kpi.value),
      );
      card.appendChild(labelEl);
      card.appendChild(valEl);
      kpiGrid.appendChild(card);
    }
    wrap.appendChild(kpiGrid);
  }

  return wrap;
}

function buildContinuationHeaderBlock(
  table: ExportTableSpec,
  pageNumber: number,
  totalPages: number,
): HTMLDivElement {
  const bar = createStyledEl("div", {
    marginBottom: "8px",
    padding: "7px 12px",
    backgroundColor: "#eff8f7",
    border: "1px solid #2ba8a2",
    borderRadius: "6px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
  });

  bar.appendChild(
    createStyledEl(
      "div",
      {
        fontSize: "12px",
        fontWeight: "800",
        color: "#145b57",
      },
      `${table.title || "تقرير"} (تابع)`,
    ),
  );
  bar.appendChild(
    createStyledEl(
      "div",
      {
        fontSize: "10px",
        fontWeight: "700",
        color: "#145b57",
        fontVariantNumeric: "tabular-nums",
      },
      `صفحة ${pageNumber} من ${totalPages}`,
    ),
  );

  return bar;
}

function buildTableElement(
  columns: ExportColumnSpec[],
  rows: ExportRowRecord[],
  rowOffset: number,
  rowTones: ExportTableSpec["rowTones"],
  totalsRow: ExportRowRecord | undefined,
  compactCells: boolean,
): {
  tableEl: HTMLTableElement;
  theadEl: HTMLTableSectionElement;
  rowEls: HTMLTableRowElement[];
  totalsEl: HTMLTableRowElement | null;
} {
  const tableEl = createStyledEl("table", {
    width: "100%",
    borderCollapse: "collapse",
    tableLayout: "auto",
    direction: "rtl",
    backgroundColor: "#ffffff",
    borderColor: "#9ed7d2",
    fontSize: compactCells ? "10px" : "11px",
  });

  const theadEl = createStyledEl("thead", {
    backgroundColor: "#145b57",
  });
  const headTr = createStyledEl("tr", {
    backgroundColor: "#145b57",
  });

  columns.forEach((col) => {
    const th = createStyledEl(
      "th",
      {
        backgroundColor: "#145b57",
        color: "#ffffff",
        fontWeight: "700",
        fontSize: compactCells ? "10px" : "11px",
        textAlign: resolveCellAlign(col),
        padding: compactCells ? "6px 5px" : "7px 8px",
        border: "1px solid #1e8c86",
        borderBottom: "2px solid #2ba8a2",
        lineHeight: "1.3",
        whiteSpace: "normal",
      },
      col.header,
    );
    headTr.appendChild(th);
  });
  theadEl.appendChild(headTr);
  tableEl.appendChild(theadEl);

  const tbodyEl = createStyledEl("tbody", {
    backgroundColor: "#ffffff",
  });
  const rowEls: HTMLTableRowElement[] = [];

  rows.forEach((record, idx) => {
    const globalIdx = rowOffset + idx;
    const tone = rowTones?.[globalIdx];
    const hasCustomTone = Boolean(tone && tone !== "default");
    const palette = getExportTonePalette(tone);
    const bgHex = hasCustomTone
      ? palette.bgHex
      : globalIdx % 2 === 1
        ? "#eff8f7"
        : "#ffffff";
    const fgHex = hasCustomTone ? palette.fgHex : "#145b57";

    const tr = createStyledEl("tr", {
      backgroundColor: bgHex,
      color: fgHex,
    });

    columns.forEach((col) => {
      const displayVal = formatExportCellDisplay(
        record[col.key],
        col.type,
        "—",
      );
      const td = createStyledEl(
        "td",
        {
          backgroundColor: bgHex,
          color: fgHex,
          fontWeight: hasCustomTone && tone === "danger" ? "700" : "600",
          fontSize: compactCells ? "9.5px" : "10.5px",
          textAlign: resolveCellAlign(col),
          padding: compactCells ? "5px 5px" : "6px 8px",
          border: "1px solid #9ed7d2",
          lineHeight: "1.35",
          fontVariantNumeric: isNumericColumn(col) ? "tabular-nums" : "normal",
          whiteSpace: col.type === "string" ? "normal" : "nowrap",
          wordBreak: "break-word",
        },
        displayVal,
      );
      tr.appendChild(td);
    });

    tbodyEl.appendChild(tr);
    rowEls.push(tr);
  });

  let totalsEl: HTMLTableRowElement | null = null;
  if (totalsRow) {
    totalsEl = createStyledEl("tr", {
      backgroundColor: "#eff8f7",
      color: "#145b57",
    });

    columns.forEach((col) => {
      const val = totalsRow[col.key];
      const displayVal =
        val === "" || val === undefined || val === null
          ? ""
          : formatExportCellDisplay(val, col.type, "");
      const td = createStyledEl(
        "td",
        {
          backgroundColor: "#eff8f7",
          color: "#145b57",
          fontWeight: "800",
          fontSize: compactCells ? "10px" : "11px",
          textAlign: resolveCellAlign(col),
          padding: compactCells ? "6px 5px" : "7px 8px",
          border: "1px solid #2ba8a2",
          borderTop: "2px solid #145b57",
          lineHeight: "1.35",
          fontVariantNumeric: isNumericColumn(col) ? "tabular-nums" : "normal",
          whiteSpace: col.type === "string" ? "normal" : "nowrap",
        },
        displayVal,
      );
      totalsEl?.appendChild(td);
    });

    tbodyEl.appendChild(totalsEl);
  }

  tableEl.appendChild(tbodyEl);
  return { tableEl, theadEl, rowEls, totalsEl };
}

function buildFooterBlock(
  pageNumber: number,
  totalPages: number,
  generatedAt?: string,
): HTMLDivElement {
  const footer = createStyledEl("div", {
    marginTop: "10px",
    paddingTop: "6px",
    borderTop: "1px solid #9ed7d2",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    fontSize: "9.5px",
    fontWeight: "600",
    color: "#1e8c86",
    backgroundColor: "#ffffff",
  });

  footer.appendChild(
    createStyledEl(
      "span",
      { color: "#1e8c86" },
      "نظام تقارير المبيعات والتحصيل",
    ),
  );
  footer.appendChild(
    createStyledEl(
      "span",
      {
        color: "#145b57",
        fontWeight: "700",
        fontVariantNumeric: "tabular-nums",
      },
      `صفحة ${pageNumber} من ${totalPages}${generatedAt ? `  •  ${generatedAt}` : ""}`,
    ),
  );

  return footer;
}

interface PageSlice {
  start: number;
  end: number;
  includeTotals: boolean;
}

export async function exportTableToPdf(
  table: ExportTableSpec,
  options?: {
    filename?: string;
    onFallbackToPrint?: (table: ExportTableSpec, reason: string) => void;
  },
): Promise<{ ok: boolean; fallbackToPrint?: boolean; reason?: string }> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { ok: false, reason: "تصدير PDF يتطلب بيئة المتصفح الرئيسية." };
  }

  // Mobile RAM Safety Cap (>80 rows -> vector print fallback before loading vendor-pdf)
  if (table.rows.length > MAX_RASTER_ROWS) {
    options?.onFallbackToPrint?.(table, PDF_ROW_FALLBACK_REASON);
    return {
      ok: false,
      fallbackToPrint: true,
      reason: PDF_ROW_FALLBACK_REASON,
    };
  }

  const [{ toPng }, jspdfMod] = await Promise.all([
    import("html-to-image"),
    import("jspdf"),
    import("@fontsource/cairo/400.css"),
    import("@fontsource/cairo/600.css"),
    import("@fontsource/cairo/700.css"),
    import("@fontsource/cairo/800.css"),
  ]);
  const JsPDFCtor = jspdfMod.jsPDF ?? jspdfMod.default;

  const orientation = resolveTableOrientation(table);
  const pageWidthPx = orientation === "landscape" ? 1123 : 794;
  const maxPageHeightPx = orientation === "landscape" ? 710 : 1040;
  const compactMode = orientation === "portrait";
  const columns =
    table.columns.length > 0
      ? table.columns
      : [{ key: "value", header: "البيان", type: "string" as const }];
  const compactCells = columns.length >= 7 || orientation === "portrait";

  // Offscreen host sits at left:-10000px while each inner pageNode keeps left:0/position:relative
  const host = createStyledEl("div", {
    position: "fixed",
    left: "-10000px",
    top: "0",
    width: `${pageWidthPx}px`,
    pointerEvents: "none",
    zIndex: "-1",
    margin: "0",
    padding: "0",
    backgroundColor: "#ffffff",
  });
  host.setAttribute("dir", "rtl");
  document.body.appendChild(host);

  try {
    await ensureCairoFontsReady();
    const fontEmbedCSS = await getLocalCairoFontCss();

    // 1. Measure actual DOM heights so no <tr> is ever sliced across pages
    const measurePage = createStyledEl("div", {
      position: "relative",
      left: "0",
      top: "0",
      width: `${pageWidthPx}px`,
      padding: "20px 24px",
      backgroundColor: "#ffffff",
      color: "#145b57",
      direction: "rtl",
    });
    measurePage.setAttribute("dir", "rtl");

    const fullHeaderEl = buildFullHeaderBlock(table, compactMode);
    const contHeaderEl = buildContinuationHeaderBlock(table, 2, 2);
    const { tableEl, theadEl, rowEls, totalsEl } = buildTableElement(
      columns,
      table.rows,
      0,
      table.rowTones,
      table.totalsRow,
      compactCells,
    );
    const footerEl = buildFooterBlock(1, 1, table.generatedAt);

    measurePage.appendChild(fullHeaderEl);
    measurePage.appendChild(contHeaderEl);
    measurePage.appendChild(tableEl);
    measurePage.appendChild(footerEl);
    host.appendChild(measurePage);

    await nextAnimationFrame();

    const pageVerticalPadding = 40;
    const fullHeaderH = fullHeaderEl.getBoundingClientRect().height + 10;
    const contHeaderH = contHeaderEl.getBoundingClientRect().height + 8;
    const theadH = theadEl.getBoundingClientRect().height;
    const footerH = footerEl.getBoundingClientRect().height + 10;
    const totalsH = totalsEl ? totalsEl.getBoundingClientRect().height : 0;
    const rowHeights = rowEls.map(
      (tr) => tr.getBoundingClientRect().height || 26,
    );

    measurePage.remove();

    // 2. Compute discrete page slices from measured heights
    const slices: PageSlice[] = [];
    if (table.rows.length === 0) {
      slices.push({
        start: 0,
        end: 0,
        includeTotals: Boolean(table.totalsRow),
      });
    } else {
      const safetyBuffer = 14;
      let cursor = 0;
      let pageIndex = 0;

      while (cursor < table.rows.length) {
        const headerBudget = pageIndex === 0 ? fullHeaderH : contHeaderH;
        const availableBodyH = Math.max(
          120,
          maxPageHeightPx -
            pageVerticalPadding -
            headerBudget -
            theadH -
            footerH -
            safetyBuffer,
        );

        let usedH = 0;
        let end = cursor;
        while (end < table.rows.length) {
          const nextH = rowHeights[end];
          if (end > cursor && usedH + nextH > availableBodyH) {
            break;
          }
          usedH += nextH;
          end += 1;
        }

        const isLastBatch = end >= table.rows.length;
        const totalsFitsHere =
          !table.totalsRow || usedH + totalsH <= availableBodyH;

        slices.push({
          start: cursor,
          end,
          includeTotals:
            isLastBatch && Boolean(table.totalsRow) && totalsFitsHere,
        });

        if (isLastBatch && table.totalsRow && !totalsFitsHere) {
          slices.push({
            start: end,
            end,
            includeTotals: true,
          });
        }

        cursor = end;
        pageIndex += 1;
      }
    }

    // 3. Adaptive resolution based on mobile viewport or row density
    const pixelRatio =
      (typeof window !== "undefined" && window.innerWidth < 768) ||
      table.rows.length > 40
        ? 1.5
        : 2.0;

    const doc = new JsPDFCtor({
      orientation,
      unit: "mm",
      format: "a4",
      compress: true,
    });

    const pageWidthMm = doc.internal.pageSize.getWidth();
    const pageHeightMm = doc.internal.pageSize.getHeight();
    const marginMm = 6;
    const maxPrintW = pageWidthMm - marginMm * 2;
    const maxPrintH = pageHeightMm - marginMm * 2;
    const totalPages = slices.length;

    // 4. Sequentially render each page node -> toPng -> addImage -> dispose node
    for (let p = 0; p < slices.length; p++) {
      const slice = slices[p];
      const pageEl = createStyledEl("div", {
        position: "relative",
        left: "0",
        top: "0",
        width: `${pageWidthPx}px`,
        padding: "20px 24px",
        backgroundColor: "#ffffff",
        color: "#145b57",
        direction: "rtl",
      });
      pageEl.setAttribute("dir", "rtl");

      if (p === 0) {
        pageEl.appendChild(buildFullHeaderBlock(table, compactMode));
      } else {
        pageEl.appendChild(
          buildContinuationHeaderBlock(table, p + 1, totalPages),
        );
      }

      const sliceRows = table.rows.slice(slice.start, slice.end);
      if (sliceRows.length === 0 && !slice.includeTotals) {
        const emptyBox = createStyledEl(
          "div",
          {
            padding: "24px",
            textAlign: "center",
            border: "1px solid #9ed7d2",
            borderRadius: "8px",
            backgroundColor: "#eff8f7",
            color: "#145b57",
            fontWeight: "700",
            fontSize: "12px",
          },
          "لا توجد بيانات لعرضها في هذا الجدول",
        );
        pageEl.appendChild(emptyBox);
      } else {
        const { tableEl: pageTable } = buildTableElement(
          columns,
          sliceRows,
          slice.start,
          table.rowTones,
          slice.includeTotals ? table.totalsRow : undefined,
          compactCells,
        );
        pageEl.appendChild(pageTable);
      }

      pageEl.appendChild(
        buildFooterBlock(p + 1, totalPages, table.generatedAt),
      );

      host.appendChild(pageEl);
      await nextAnimationFrame();

      const actualW = pageEl.offsetWidth || pageWidthPx;
      const actualH = pageEl.offsetHeight || maxPageHeightPx;

      let pngDataUrl = await toPng(pageEl, {
        backgroundColor: "#ffffff",
        pixelRatio,
        cacheBust: false,
        fontEmbedCSS,
        style: {
          position: "static",
          left: "0",
          top: "0",
          margin: "0",
        },
      });

      // Immediately unmount & dispose page DOM before encoding next page
      pageEl.remove();

      const scale = Math.min(maxPrintW / actualW, maxPrintH / actualH);
      const drawW = actualW * scale;
      const drawH = actualH * scale;
      const offsetX = marginMm + (maxPrintW - drawW) / 2;

      if (p > 0) {
        doc.addPage();
      }
      doc.addImage(
        pngDataUrl,
        "PNG",
        offsetX,
        marginMm,
        drawW,
        drawH,
        undefined,
        "FAST",
      );
      pngDataUrl = "";
    }

    const rawName = options?.filename || table.title || "تقرير";
    const safeName = sanitizeExportFilename(rawName.replace(/\.pdf$/i, ""));
    doc.save(`${safeName}.pdf`);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : "تعذر إنشاء ملف PDF";
    return { ok: false, reason: message };
  } finally {
    host.remove();
  }
}
