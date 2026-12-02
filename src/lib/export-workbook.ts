import type ExcelJS from "exceljs";
import type {
  ExportCellTone,
  ExportColumnSpec,
  ExportColumnType,
  ExportRowValue,
  ExportTableSpec,
  ExportWorkbookSpec,
} from "@/lib/agent/types";

export interface ExportTonePalette {
  bgHex: string;
  fgHex: string;
  borderHex: string;
  bgArgb: string;
  fgArgb: string;
}

export const EXPORT_TONE_PALETTE: Record<ExportCellTone, ExportTonePalette> = {
  danger: {
    bgHex: "#FEE2E2",
    fgHex: "#991B1B",
    borderHex: "#FCA5A5",
    bgArgb: "FFFEE2E2",
    fgArgb: "FF991B1B",
  },
  warning: {
    bgHex: "#FEF3C7",
    fgHex: "#92400E",
    borderHex: "#FCD34D",
    bgArgb: "FFFEF3C7",
    fgArgb: "FF92400E",
  },
  success: {
    bgHex: "#DCFCE7",
    fgHex: "#166534",
    borderHex: "#86EFAC",
    bgArgb: "FFDCFCE7",
    fgArgb: "FF166534",
  },
  info: {
    bgHex: "#E0F2FE",
    fgHex: "#075985",
    borderHex: "#7DD3FC",
    bgArgb: "FFE0F2FE",
    fgArgb: "FF075985",
  },
  muted: {
    bgHex: "#F1F5F9",
    fgHex: "#475569",
    borderHex: "#CBD5E1",
    bgArgb: "FFF1F5F9",
    fgArgb: "FF475569",
  },
  default: {
    bgHex: "#FFFFFF",
    fgHex: "#145B57",
    borderHex: "#CBD5E1",
    bgArgb: "FFFFFFFF",
    fgArgb: "FF145B57",
  },
};

export function getExportTonePalette(tone?: ExportCellTone): ExportTonePalette {
  if (!tone) return EXPORT_TONE_PALETTE.default;
  return EXPORT_TONE_PALETTE[tone] ?? EXPORT_TONE_PALETTE.default;
}

export function sanitizeExportFilename(
  name: string | undefined,
  fallback = "تقرير",
): string {
  const withoutControls = Array.from(name || "")
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join("");
  const cleaned = withoutControls
    .replace(/[<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || fallback;
}

export function sanitizeSheetName(
  name: string | undefined,
  usedNames: Set<string>,
  fallback = "ورقة",
): string {
  const stripped = (name || "")
    .replace(/[:\\/?*[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const base = (stripped || fallback).slice(0, 31).trim() || fallback;
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  let suffixNum = 2;
  while (suffixNum < 999) {
    const suffix = ` (${suffixNum})`;
    const candidate = `${base.slice(0, Math.max(1, 31 - suffix.length)).trim()}${suffix}`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
    suffixNum += 1;
  }
  const fallbackUnique = `${fallback.slice(0, 24)}-${Date.now() % 10000}`.slice(
    0,
    31,
  );
  usedNames.add(fallbackUnique);
  return fallbackUnique;
}

export function resolveTableOrientation(
  table: ExportTableSpec,
): "portrait" | "landscape" {
  if (table.orientation === "portrait" || table.orientation === "landscape") {
    return table.orientation;
  }
  return table.columns.length > 6 ? "landscape" : "portrait";
}

export function parseExportNumeric(
  value: ExportRowValue,
  type?: ExportColumnType,
): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (type === "percent" && /^-?[\d,]+(?:\.\d+)?%$/.test(trimmed)) {
    const parsed = Number(trimmed.slice(0, -1).replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed / 100 : null;
  }

  if (
    (type === "currency" || type === "number") &&
    /^-?[\d,]+(?:\.\d+)?$/.test(trimmed)
  ) {
    const parsed = Number(trimmed.replace(/,/g, ""));
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

export function formatExportCellDisplay(
  value: ExportRowValue,
  type?: ExportColumnType,
  emptyText = "—",
): string {
  if (value === null || value === undefined || value === "") {
    return emptyText;
  }
  if (typeof value === "boolean") {
    return value ? "نعم" : "لا";
  }

  const num = parseExportNumeric(value, type);
  if (num !== null) {
    if (type === "percent") {
      return `${(num * 100).toFixed(1)}%`;
    }
    if (type === "currency") {
      return `${new Intl.NumberFormat("en-US", {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      }).format(num)} ج.م`;
    }
    return new Intl.NumberFormat("en-US", {
      maximumFractionDigits: 2,
    }).format(num);
  }

  return String(value);
}

async function loadExcelJS(): Promise<typeof ExcelJS> {
  const mod = await import("exceljs");
  const resolved =
    (mod as unknown as { default?: typeof ExcelJS }).default ?? mod;
  if (!resolved || typeof resolved.Workbook !== "function") {
    throw new Error("Unable to resolve ExcelJS Workbook constructor");
  }
  return resolved;
}

function getColumnAlignment(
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

function getExcelNumFmt(type?: ExportColumnType): string | undefined {
  switch (type) {
    case "currency":
      return '#,##0.00" ج.م"';
    case "percent":
      return "0.0%";
    case "number":
      return "#,##0.##";
    default:
      return undefined;
  }
}

function measureArabicAwareWidth(text: string): number {
  if (!text) return 0;
  let width = 0;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    // Arabic script characters render slightly wider than narrow Latin glyphs
    width += code >= 0x0600 && code <= 0x06ff ? 1.22 : 1.0;
  }
  return Math.ceil(width);
}

function getThinBorder(argb = "FFD1E7E5"): Partial<ExcelJS.Borders> {
  const edge: Partial<ExcelJS.Border> = {
    style: "thin",
    color: { argb },
  };
  return { top: edge, left: edge, bottom: edge, right: edge };
}

function writeFormattedCell(
  cell: ExcelJS.Cell,
  rawValue: ExportRowValue,
  type?: ExportColumnType,
): void {
  if (rawValue === null || rawValue === undefined || rawValue === "") {
    cell.value = "";
    return;
  }
  if (typeof rawValue === "boolean") {
    cell.value = rawValue ? "نعم" : "لا";
    return;
  }

  const numeric = parseExportNumeric(rawValue, type);
  if (numeric !== null) {
    cell.value = numeric;
    const fmt = getExcelNumFmt(type ?? "number");
    if (fmt) cell.numFmt = fmt;
    return;
  }

  cell.value = String(rawValue);
}

function populateWorksheetFromTable(
  ws: ExcelJS.Worksheet,
  table: ExportTableSpec,
  fallbackCreatedAt?: string,
): void {
  const columns =
    table.columns.length > 0
      ? table.columns
      : [{ key: "value", header: "البيان", type: "string" as const }];
  const colCount = columns.length;

  ws.properties.defaultRowHeight = 22;
  ws.pageSetup = {
    paperSize: 9,
    orientation: resolveTableOrientation(table),
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
  };

  let rowCursor = 1;

  // 1. Report title banner
  const titleRow = ws.getRow(rowCursor);
  titleRow.height = 30;
  const titleCell = titleRow.getCell(1);
  titleCell.value = table.title || "تقرير";
  titleCell.font = {
    name: "Cairo",
    size: 14,
    bold: true,
    color: { argb: "FFFFFFFF" },
  };
  titleCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FF145B57" },
  };
  titleCell.alignment = {
    horizontal: "right",
    vertical: "middle",
    readingOrder: "rtl",
  };
  if (colCount > 1) {
    ws.mergeCells(rowCursor, 1, rowCursor, colCount);
  }
  rowCursor += 1;

  // 2. Subtitle / timestamp line
  const timestamp = table.generatedAt || fallbackCreatedAt;
  const metaParts = [
    table.subtitle,
    timestamp ? `تاريخ التوليد: ${timestamp}` : undefined,
  ].filter(Boolean);
  if (metaParts.length > 0) {
    const metaRow = ws.getRow(rowCursor);
    metaRow.height = 22;
    const metaCell = metaRow.getCell(1);
    metaCell.value = metaParts.join("  •  ");
    metaCell.font = {
      name: "Cairo",
      size: 10,
      bold: true,
      color: { argb: "FF145B57" },
    };
    metaCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFEFF8F7" },
    };
    metaCell.alignment = {
      horizontal: "right",
      vertical: "middle",
      readingOrder: "rtl",
    };
    if (colCount > 1) {
      ws.mergeCells(rowCursor, 1, rowCursor, colCount);
    }
    rowCursor += 1;
  }

  // 3. Optional KPI Summary block above table
  if (table.kpis && table.kpis.length > 0) {
    const kpiHeaderRow = ws.getRow(rowCursor);
    kpiHeaderRow.height = 22;
    const kpiTitleCell = kpiHeaderRow.getCell(1);
    kpiTitleCell.value = "ملخص المؤشرات الرئيسية";
    kpiTitleCell.font = {
      name: "Cairo",
      size: 10,
      bold: true,
      color: { argb: "FF145B57" },
    };
    kpiTitleCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE8F6F5" },
    };
    kpiTitleCell.alignment = {
      horizontal: "right",
      vertical: "middle",
      readingOrder: "rtl",
    };
    if (colCount > 1) {
      ws.mergeCells(rowCursor, 1, rowCursor, colCount);
    }
    rowCursor += 1;

    const kpis = table.kpis;
    const canPackPairs = colCount >= 4 && kpis.length > 1;
    const step = canPackPairs ? 2 : 1;

    for (let i = 0; i < kpis.length; i += step) {
      const kpiRow = ws.getRow(rowCursor);
      kpiRow.height = 22;

      if (canPackPairs) {
        const leftHalfEnd = Math.floor(colCount / 2);
        const leftLabelEnd = Math.max(1, Math.floor(leftHalfEnd / 2));
        const leftValStart = leftLabelEnd + 1;

        const rightStart = leftHalfEnd + 1;
        const rightSpan = colCount - leftHalfEnd;
        const rightLabelEnd =
          rightStart + Math.max(0, Math.floor(rightSpan / 2) - 1);
        const rightValStart = rightLabelEnd + 1;

        const first = kpis[i];
        const firstTone = getExportTonePalette(first.tone);
        const lCell1 = kpiRow.getCell(1);
        lCell1.value = first.label;
        lCell1.font = {
          name: "Cairo",
          size: 10,
          bold: true,
          color: { argb: "FF145B57" },
        };
        lCell1.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: "FFF7FBFA" },
        };
        lCell1.alignment = {
          horizontal: "right",
          vertical: "middle",
          readingOrder: "rtl",
        };
        lCell1.border = getThinBorder("FFB2DFDB");
        if (leftLabelEnd > 1) {
          ws.mergeCells(rowCursor, 1, rowCursor, leftLabelEnd);
        }

        const vCell1 = kpiRow.getCell(leftValStart);
        writeFormattedCell(
          vCell1,
          first.value,
          typeof first.value === "number" ? "number" : "string",
        );
        vCell1.font = {
          name: "Cairo",
          size: 10,
          bold: true,
          color: {
            argb:
              first.tone && first.tone !== "default"
                ? firstTone.fgArgb
                : "FF145B57",
          },
        };
        vCell1.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: {
            argb:
              first.tone && first.tone !== "default"
                ? firstTone.bgArgb
                : "FFFFFFFF",
          },
        };
        vCell1.alignment = {
          horizontal: "center",
          vertical: "middle",
          readingOrder: "rtl",
        };
        vCell1.border = getThinBorder("FFB2DFDB");
        if (leftHalfEnd > leftValStart) {
          ws.mergeCells(rowCursor, leftValStart, rowCursor, leftHalfEnd);
        }

        const second = kpis[i + 1];
        if (second) {
          const secondTone = getExportTonePalette(second.tone);
          const lCell2 = kpiRow.getCell(rightStart);
          lCell2.value = second.label;
          lCell2.font = {
            name: "Cairo",
            size: 10,
            bold: true,
            color: { argb: "FF145B57" },
          };
          lCell2.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: "FFF7FBFA" },
          };
          lCell2.alignment = {
            horizontal: "right",
            vertical: "middle",
            readingOrder: "rtl",
          };
          lCell2.border = getThinBorder("FFB2DFDB");
          if (rightLabelEnd > rightStart) {
            ws.mergeCells(rowCursor, rightStart, rowCursor, rightLabelEnd);
          }

          const vCell2 = kpiRow.getCell(rightValStart);
          writeFormattedCell(
            vCell2,
            second.value,
            typeof second.value === "number" ? "number" : "string",
          );
          vCell2.font = {
            name: "Cairo",
            size: 10,
            bold: true,
            color: {
              argb:
                second.tone && second.tone !== "default"
                  ? secondTone.fgArgb
                  : "FF145B57",
            },
          };
          vCell2.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: {
              argb:
                second.tone && second.tone !== "default"
                  ? secondTone.bgArgb
                  : "FFFFFFFF",
            },
          };
          vCell2.alignment = {
            horizontal: "center",
            vertical: "middle",
            readingOrder: "rtl",
          };
          vCell2.border = getThinBorder("FFB2DFDB");
          if (colCount > rightValStart) {
            ws.mergeCells(rowCursor, rightValStart, rowCursor, colCount);
          }
        } else {
          const blankCell = kpiRow.getCell(rightStart);
          blankCell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: "FFF7FBFA" },
          };
          blankCell.border = getThinBorder("FFB2DFDB");
          if (colCount > rightStart) {
            ws.mergeCells(rowCursor, rightStart, rowCursor, colCount);
          }
        }
      } else {
        const kpi = kpis[i];
        const tonePalette = getExportTonePalette(kpi.tone);
        if (colCount === 1) {
          const cell = kpiRow.getCell(1);
          cell.value = `${kpi.label}: ${formatExportCellDisplay(kpi.value)}`;
          cell.font = {
            name: "Cairo",
            size: 10,
            bold: true,
            color: { argb: tonePalette.fgArgb },
          };
          cell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: tonePalette.bgArgb },
          };
          cell.border = getThinBorder("FFB2DFDB");
          cell.alignment = {
            horizontal: "right",
            vertical: "middle",
            readingOrder: "rtl",
          };
        } else {
          const labelCell = kpiRow.getCell(1);
          labelCell.value = kpi.label;
          labelCell.font = {
            name: "Cairo",
            size: 10,
            bold: true,
            color: { argb: "FF145B57" },
          };
          labelCell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: { argb: "FFF7FBFA" },
          };
          labelCell.alignment = {
            horizontal: "right",
            vertical: "middle",
            readingOrder: "rtl",
          };
          labelCell.border = getThinBorder("FFB2DFDB");

          const valCell = kpiRow.getCell(2);
          writeFormattedCell(
            valCell,
            kpi.value,
            typeof kpi.value === "number" ? "number" : "string",
          );
          valCell.font = {
            name: "Cairo",
            size: 10,
            bold: true,
            color: {
              argb:
                kpi.tone && kpi.tone !== "default"
                  ? tonePalette.fgArgb
                  : "FF145B57",
            },
          };
          valCell.fill = {
            type: "pattern",
            pattern: "solid",
            fgColor: {
              argb:
                kpi.tone && kpi.tone !== "default"
                  ? tonePalette.bgArgb
                  : "FFFFFFFF",
            },
          };
          valCell.alignment = {
            horizontal: "center",
            vertical: "middle",
            readingOrder: "rtl",
          };
          valCell.border = getThinBorder("FFB2DFDB");
          if (colCount > 2) {
            ws.mergeCells(rowCursor, 2, rowCursor, colCount);
          }
        }
      }
      rowCursor += 1;
    }

    // Spacer row before table header
    ws.getRow(rowCursor).height = 8;
    rowCursor += 1;
  }

  // 4. Table Header Row
  const headerRowIdx = rowCursor;
  const headerRow = ws.getRow(headerRowIdx);
  headerRow.height = 26;
  const headerBorder = getThinBorder("FF0F4744");

  columns.forEach((col, cIdx) => {
    const cell = headerRow.getCell(cIdx + 1);
    cell.value = col.header;
    cell.font = {
      name: "Cairo",
      size: 11,
      bold: true,
      color: { argb: "FFFFFFFF" },
    };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF145B57" },
    };
    cell.alignment = {
      horizontal: getColumnAlignment(col),
      vertical: "middle",
      wrapText: true,
      readingOrder: "rtl",
    };
    cell.border = headerBorder;
  });
  rowCursor += 1;

  // 5. Data Rows
  const dataBorder = getThinBorder("FFD1E7E5");
  const firstDataRowIdx = rowCursor;
  const maxColWidths = columns.map((col) =>
    Math.max(col.width ?? 0, measureArabicAwareWidth(col.header) + 4),
  );

  table.rows.forEach((record, rIdx) => {
    const row = ws.getRow(rowCursor);
    row.height = 21;
    const tone = table.rowTones?.[rIdx];
    const hasCustomTone = Boolean(tone && tone !== "default");
    const tonePalette = getExportTonePalette(tone);
    const fillArgb = hasCustomTone
      ? tonePalette.bgArgb
      : rIdx % 2 === 1
        ? "FFF7FBFA"
        : "FFFFFFFF";
    const textArgb = hasCustomTone ? tonePalette.fgArgb : "FF0F172A";

    columns.forEach((col, cIdx) => {
      const cell = row.getCell(cIdx + 1);
      const rawVal = record[col.key];
      writeFormattedCell(cell, rawVal, col.type);

      cell.font = {
        name: "Cairo",
        size: 10,
        bold: hasCustomTone && tone === "danger",
        color: { argb: textArgb },
      };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: fillArgb },
      };
      cell.alignment = {
        horizontal: getColumnAlignment(col),
        vertical: "middle",
        wrapText: true,
        readingOrder: "rtl",
      };
      cell.border = dataBorder;

      const displayLen = measureArabicAwareWidth(
        formatExportCellDisplay(rawVal, col.type, ""),
      );
      if (displayLen + 3 > maxColWidths[cIdx]) {
        maxColWidths[cIdx] = displayLen + 3;
      }
    });

    rowCursor += 1;
  });

  const lastDataRowIdx = table.rows.length > 0 ? rowCursor - 1 : headerRowIdx;

  // 6. Totals Row
  if (table.totalsRow) {
    const totalsRow = ws.getRow(rowCursor);
    totalsRow.height = 24;
    const totalsBorder: Partial<ExcelJS.Borders> = {
      top: { style: "medium", color: { argb: "FF145B57" } },
      bottom: { style: "double", color: { argb: "FF145B57" } },
      left: { style: "thin", color: { argb: "FFB2DFDB" } },
      right: { style: "thin", color: { argb: "FFB2DFDB" } },
    };

    columns.forEach((col, cIdx) => {
      const cell = totalsRow.getCell(cIdx + 1);
      const rawVal = table.totalsRow?.[col.key];
      writeFormattedCell(cell, rawVal, col.type);
      cell.font = {
        name: "Cairo",
        size: 10.5,
        bold: true,
        color: { argb: "FF145B57" },
      };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FFE8F6F5" },
      };
      cell.alignment = {
        horizontal: getColumnAlignment(col),
        vertical: "middle",
        wrapText: true,
        readingOrder: "rtl",
      };
      cell.border = totalsBorder;

      const displayLen = measureArabicAwareWidth(
        formatExportCellDisplay(rawVal, col.type, ""),
      );
      if (displayLen + 3 > maxColWidths[cIdx]) {
        maxColWidths[cIdx] = displayLen + 3;
      }
    });
  }

  // 7. Apply Arabic-aware column widths
  columns.forEach((col, cIdx) => {
    const clamped = Math.min(
      48,
      Math.max(col.width ?? 0, maxColWidths[cIdx], 9),
    );
    ws.getColumn(cIdx + 1).width = clamped;
  });

  // 8. AutoFilter (strictly on header + data rows, excluding totals row)
  if (table.rows.length > 0) {
    ws.autoFilter = {
      from: { row: headerRowIdx, column: 1 },
      to: { row: Math.max(firstDataRowIdx, lastDataRowIdx), column: colCount },
    };
  }

  // 9. True RTL worksheet view + freeze header row
  ws.views = [
    {
      state: "frozen",
      ySplit: headerRowIdx,
      rightToLeft: true,
      activeCell: `A${headerRowIdx + 1}`,
    },
  ];
}

export async function buildDynamicWorkbook(
  spec: ExportWorkbookSpec,
): Promise<ExcelJS.Workbook> {
  const Excel = await loadExcelJS();
  const wb = new Excel.Workbook();
  wb.creator = "نظام تقارير المبيعات والتحصيل";
  wb.created = new Date();
  wb.views = [
    {
      x: 0,
      y: 0,
      width: 25000,
      height: 15000,
      firstSheet: 0,
      activeTab: 0,
      visibility: "visible",
    },
  ];

  const usedSheetNames = new Set<string>();
  const tables =
    spec.tables.length > 0
      ? spec.tables
      : [
          {
            title: spec.title || "تقرير",
            columns: [
              { key: "note", header: "البيان", type: "string" as const },
            ],
            rows: [{ note: "لا توجد بيانات" }],
          },
        ];

  for (const table of tables) {
    const safeName = sanitizeSheetName(
      table.sheetName || table.title,
      usedSheetNames,
      "تقرير",
    );
    const ws = wb.addWorksheet(safeName, {
      views: [{ rightToLeft: true }],
    });
    populateWorksheetFromTable(ws, table, spec.createdAt);
  }

  return wb;
}

function triggerBrowserXlsxDownload(
  buffer: ArrayBuffer | Uint8Array,
  filename: string,
): void {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return;
  }
  const safeBase = sanitizeExportFilename(filename.replace(/\.xlsx$/i, ""));
  const finalName = `${safeBase}.xlsx`;
  const view = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const exactBytes = new Uint8Array(view.byteLength);
  exactBytes.set(view);
  const blob = new Blob([exactBytes.buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = finalName;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportDynamicWorkbook(
  spec: ExportWorkbookSpec,
): Promise<void> {
  const wb = await buildDynamicWorkbook(spec);
  const buffer = await wb.xlsx.writeBuffer();
  triggerBrowserXlsxDownload(
    buffer as ArrayBuffer | Uint8Array,
    spec.filename || spec.title || "تقرير",
  );
}

export async function exportTableToExcel(
  table: ExportTableSpec,
  filename?: string,
): Promise<void> {
  await exportDynamicWorkbook({
    filename: filename || table.title || "تقرير",
    title: table.title,
    createdAt: table.generatedAt,
    tables: [table],
  });
}
