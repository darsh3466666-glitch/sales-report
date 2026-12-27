/**
 * Renders ExportTableSpec tables to PNG Buffers in Node using headless
 * Edge/Chrome over CDP (no extra npm packages, zero DOM polyfills).
 *
 * Uses the exact same visual layout, Cairo Arabic font, and 80-row cap as
 * src/lib/agent/telegram-image.ts. Returns null when no Chromium browser is
 * found, the row cap is exceeded, or rendering fails — callers fall back to
 * the organised text block.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type {
  CashflowDueOverdueRow,
  CashflowLateRow,
  CashflowVipRow,
  ExportTableSpec,
} from "../../src/lib/agent/types";
import { REPO_ROOT } from "./firestore-rest";

const MAX_IMAGE_ROWS = 80;
const CARD_WIDTH_PX = 900;
const CASHFLOW_DUE_WIDTH_PX = 1040;
const CASHFLOW_VIP_WIDTH_PX = 1120;
const RENDER_TIMEOUT_MS = 25_000;

const BROWSER_CANDIDATES = [
  process.env.TELEGRAM_CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].filter((p): p is string => Boolean(p && p.trim()));

function findBrowserExecutable(): string | null {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtCell(value: unknown, colType?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    if (colType === "percent") {
      const pct = Math.abs(value) <= 1 ? value * 100 : value;
      return `${pct.toFixed(1)}%`;
    }
    if (Number.isInteger(value)) return value.toLocaleString("en-US");
    return value.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  }
  return String(value);
}

function fontFaceCss(): string {
  const fontsDir = path.join(REPO_ROOT, "node_modules", "@fontsource", "cairo", "files");
  const defs: Array<{ file: string; weight: number }> = [
    { file: "cairo-arabic-400-normal.woff2", weight: 400 },
    { file: "cairo-latin-400-normal.woff2", weight: 400 },
    { file: "cairo-arabic-600-normal.woff2", weight: 600 },
    { file: "cairo-latin-600-normal.woff2", weight: 600 },
    { file: "cairo-arabic-700-normal.woff2", weight: 700 },
    { file: "cairo-latin-700-normal.woff2", weight: 700 },
    { file: "cairo-arabic-800-normal.woff2", weight: 800 },
    { file: "cairo-latin-800-normal.woff2", weight: 800 },
    { file: "cairo-arabic-900-normal.woff2", weight: 900 },
    { file: "cairo-latin-900-normal.woff2", weight: 900 },
  ];
  return defs
    .map(({ file, weight }) => {
      const full = path.join(fontsDir, file);
      if (!fs.existsSync(full)) return "";
      const url = pathToFileURL(full).href;
      return `@font-face { font-family: 'Cairo'; font-style: normal; font-weight: ${weight}; src: url('${url}') format('woff2'); }`;
    })
    .filter(Boolean)
    .join("\n");
}

function fmtEgp(n: number): string {
  return `${Math.round(n).toLocaleString("en-US")} ج.م`;
}

function fmtDuePct(rate: number): string {
  const pct = Number.isFinite(rate) ? rate * 100 : 0;
  return `${pct.toFixed(1)}%`;
}

function buildCashflowDueHtml(table: ExportTableSpec): string {
  const rows: CashflowDueOverdueRow[] = table.dueOverdueRows ?? [];
  const rowsHtml = rows
    .map((r) => {
      const rowBg =
        r.statusLabel === "لم يسدد"
          ? "#fdf4f6"
          : r.statusLabel === "جزئي"
            ? "#fdf8e8"
            : r.statusLabel === "مسدد"
              ? "#effaf4"
              : "#ffffff";

      const pinnedHtml = r.isPinned
        ? `<div style="margin-top:4px;"><span style="display:inline-block;background:#e1f3f1;color:#145b57;border:1px solid #bce2dd;border-radius:999px;padding:1px 9px;font-size:11px;font-weight:700;line-height:1.45;">قسط أسبوعي ثابت</span></div>`
        : "";

      const channelPills: string[] = [];
      if (r.collectedCash > 0) {
        channelPills.push(
          `<span style="display:inline-block;background:#e4f8ef;color:#0b6e4f;border:1px solid #86dfba;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;white-space:nowrap;">+${fmtEgp(r.collectedCash)} خزينة</span>`,
        );
      }
      if (r.collectedBank > 0) {
        channelPills.push(
          `<span style="display:inline-block;background:#e8f3ff;color:#1559a6;border:1px solid #9cc8f7;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;white-space:nowrap;">+${fmtEgp(r.collectedBank)} بنك</span>`,
        );
      }
      if (r.collectedSheet > 0) {
        channelPills.push(
          `<span style="display:inline-block;background:#fef3d6;color:#926000;border:1px solid #f4cc6c;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;white-space:nowrap;">+${fmtEgp(r.collectedSheet)} شيت</span>`,
        );
      }
      const channelsHtml =
        channelPills.length > 0
          ? `<div style="display:flex;flex-direction:column;align-items:center;gap:3px;margin-top:4px;">${channelPills.join("")}</div>`
          : "";

      const dueHtml = r.isDueToday
        ? `<span style="display:inline-flex;align-items:center;gap:5px;background:#ffffff;border:1.5px solid #e9a6b4;border-radius:999px;padding:3px 10px;white-space:nowrap;"><span style="color:#a6263f;font-weight:800;font-size:13.5px;direction:ltr;unicode-bidi:isolate;">${escapeHtml(r.dueDate)}</span><span style="color:#8c2f42;font-weight:700;font-size:11px;">اليوم</span></span>`
        : `<span style="display:inline-block;background:#ffffff;border:1.5px solid #e9a6b4;border-radius:999px;padding:3px 11px;color:#a6263f;font-weight:800;font-size:13.5px;white-space:nowrap;direction:ltr;unicode-bidi:isolate;">${escapeHtml(r.dueDate)}</span>`;

      const statusStyle =
        r.statusLabel === "لم يسدد"
          ? "background:#fff1f3;color:#a6263f;border:1.5px solid #e798a8;"
          : r.statusLabel === "جزئي"
            ? "background:#fef7e0;color:#9a5d07;border:1.5px solid #e7bf6a;"
            : r.statusLabel === "مسدد"
              ? "background:#e9fbf2;color:#0b6e4f;border:1.5px solid #7cd4ae;"
              : "background:#f4f7f7;color:#4a6b68;border:1.5px solid #c9dedc;";

      return `<tr style="background:${rowBg};">
        <td style="padding:10px 6px;border:1px solid #d7e6e4;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">${r.rank}</td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;font-weight:800;font-size:14.5px;color:#145b57;white-space:nowrap;">${fmtEgp(r.currentBalance)}</td>
        <td style="padding:10px 10px;border:1px solid #d7e6e4;text-align:right;font-weight:800;font-size:15.5px;color:#145b57;line-height:1.35;">${escapeHtml(r.customerName)}${pinnedHtml}</td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;white-space:nowrap;"><span style="display:inline-block;background:#ffffff;color:#167570;border:1.5px solid #9fd4ce;border-radius:999px;padding:3px 12px;font-weight:800;font-size:14px;">${fmtEgp(r.expectedAmount)}</span></td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;font-weight:800;font-size:14.5px;color:#145b57;white-space:nowrap;"><div>${fmtEgp(r.totalCollected)}</div>${channelsHtml}</td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;white-space:nowrap;">${dueHtml}</td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;font-weight:800;font-size:14.5px;color:#145b57;white-space:nowrap;">${fmtDuePct(r.rate)}</td>
        <td style="padding:10px 8px;border:1px solid #d7e6e4;text-align:center;white-space:nowrap;"><span style="display:inline-block;${statusStyle}border-radius:999px;padding:3px 13px;font-weight:800;font-size:13.5px;line-height:1.4;">${escapeHtml(r.statusLabel)}</span></td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
${fontFaceCss()}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: ${CASHFLOW_DUE_WIDTH_PX}px;
  background: #ffffff;
  font-family: 'Cairo', 'IBM Plex Sans Arabic', 'Segoe UI', Tahoma, sans-serif;
  color: #145b57;
  direction: rtl;
  font-variant-numeric: tabular-nums;
}
</style>
</head>
<body>
  <div id="card" dir="rtl" style="width:${CASHFLOW_DUE_WIDTH_PX}px;background:#ffffff;padding:0;direction:rtl;">
    <table style="width:100%;border-collapse:collapse;table-layout:auto;">
      <thead>
        <tr style="background:#e8f6f5;">
          <th style="width:44px;padding:12px 6px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">م</th>
          <th style="width:130px;padding:12px 8px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">الرصيد الحالي</th>
          <th style="padding:12px 10px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">العميل</th>
          <th style="width:125px;padding:12px 8px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">المتوقع</th>
          <th style="width:130px;padding:12px 8px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">المحصل</th>
          <th style="width:155px;padding:12px 8px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">موعد السداد</th>
          <th style="width:92px;padding:12px 6px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">نسبة السداد</th>
          <th style="width:104px;padding:12px 8px;border:1px solid #cfe3e0;border-bottom:2px solid #9ed7d2;text-align:center;font-weight:800;font-size:14px;color:#145b57;white-space:nowrap;">حالة السداد</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function fmtBalanceBadge(balance: number): string {
  const rounded = Math.round(balance);
  if (Math.abs(rounded) < 1) {
    return `<span style="display:inline-block;background:#e9fbf2;color:#0b6e4f;border:1.5px solid #7cd4ae;border-radius:999px;padding:3px 12px;font-weight:800;font-size:14.5px;">خالص</span>`;
  }
  if (rounded < 0) {
    return `<span style="display:inline-block;background:#e8f3ff;color:#1559a6;border:1.5px solid #9cc8f7;border-radius:999px;padding:3px 12px;font-weight:800;font-size:14.5px;white-space:nowrap;">دائن ${fmtEgp(Math.abs(rounded))}</span>`;
  }
  return fmtEgp(rounded);
}

function buildCashflowLateHtml(table: ExportTableSpec): string {
  const rows: CashflowLateRow[] = table.lateRows ?? [];
  const rowsHtml = rows
    .map((r, idx) => {
      const isDual = r.riskTier === "خطر مزدوج";
      const rowBg = isDual ? "#fff5f5" : idx % 2 === 0 ? "#ffffff" : "#fffbf5";
      const badgeStyle = isDual
        ? "background:#fee2e2;color:#991b1b;border:1.5px solid #f87171;"
        : "background:#ffedd5;color:#9a3412;border:1.5px solid #fdba74;";
      const inDueHtml = r.inDueSheet
        ? `<div style="margin-top:4px;"><span style="display:inline-block;background:#e0f2fe;color:#075985;border:1px solid #7dd3fc;border-radius:8px;padding:2px 9px;font-size:12.5px;font-weight:700;">موجود في التحصيل</span></div>`
        : "";
      return `<tr style="background:${rowBg};">
        <td style="padding:12px 6px;border-bottom:1px solid #fed7aa;text-align:center;font-weight:800;font-size:16px;color:#78350f;white-space:nowrap;">${r.rank}</td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;font-weight:800;font-size:16px;color:${isDual ? "#991b1b" : "#292524"};white-space:nowrap;">${fmtBalanceBadge(r.currentBalance)}</td>
        <td style="padding:12px 10px;border-bottom:1px solid #fed7aa;text-align:right;font-weight:800;font-size:18px;color:#431407;line-height:1.35;">${escapeHtml(r.customerName)}${inDueHtml}</td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;white-space:nowrap;"><span style="display:inline-block;background:#ffffff;color:#9a3412;border:1.5px solid #fdba74;border-radius:999px;padding:4px 13px;font-weight:800;font-size:15.5px;">${fmtEgp(r.totalSales)}</span>${r.orderCount > 0 ? `<div style="font-size:12.5px;font-weight:700;color:#78716c;margin-top:3px;">${r.orderCount} طلب</div>` : ""}</td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;font-weight:800;font-size:15.5px;color:#44403c;white-space:nowrap;direction:ltr;">${escapeHtml(r.lastPurchaseDate)}</td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;font-weight:800;font-size:15.5px;color:#1c1917;white-space:nowrap;">${r.daysStopped} يوم<div style="font-size:12.5px;font-weight:700;color:#78716c;margin-top:3px;">المعتاد: كل ${r.medianGapDays} يوم</div></td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;white-space:nowrap;"><span style="display:inline-block;background:#fef2f2;color:#b91c1c;border:1.5px solid #fca5a5;border-radius:999px;padding:4px 12px;font-weight:800;font-size:15px;">${r.daysOverdue} يوم</span></td>
        <td style="padding:12px 8px;border-bottom:1px solid #fed7aa;text-align:center;white-space:nowrap;"><span style="display:inline-block;${badgeStyle}border-radius:999px;padding:4px 14px;font-weight:800;font-size:14.5px;line-height:1.35;">${escapeHtml(r.riskTier)}</span></td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
${fontFaceCss()}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: ${CASHFLOW_DUE_WIDTH_PX}px;
  background: #ffffff;
  font-family: 'Cairo', 'IBM Plex Sans Arabic', 'Segoe UI', Tahoma, sans-serif;
  color: #431407;
  direction: rtl;
  font-variant-numeric: tabular-nums;
}
</style>
</head>
<body>
  <div id="card" dir="rtl" style="width:${CASHFLOW_DUE_WIDTH_PX}px;background:#ffffff;padding:0;direction:rtl;border-top:5px solid #f59e0b;">
    <div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px;background:#fff7ed;color:#9a3412;border-bottom:1px solid #fed7aa;">
      <div>
        <div style="font-size:22px;font-weight:900;letter-spacing:-0.2px;color:#7c2d12;">${escapeHtml(table.title)}</div>
        <div style="font-size:15px;font-weight:700;color:#c2410c;margin-top:2px;">${escapeHtml(table.subtitle || "")}</div>
      </div>
      <div style="background:#ea580c;color:#ffffff;font-weight:800;font-size:14.5px;padding:6px 16px;border-radius:999px;white-space:nowrap;">متابعة مبيعات فورية</div>
    </div>
    <table style="width:100%;border-collapse:collapse;table-layout:auto;">
      <thead>
        <tr style="background:#ffedd5;">
          <th style="width:44px;padding:12px 6px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">م</th>
          <th style="width:142px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">الرصيد الحالي</th>
          <th style="padding:12px 10px;border-bottom:2px solid #fb923c;text-align:right;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">العميل</th>
          <th style="width:148px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">مبيعات تاريخية</th>
          <th style="width:124px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">آخر شراء</th>
          <th style="width:140px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">الغياب / المعتاد</th>
          <th style="width:100px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">التأخير</th>
          <th style="width:128px;padding:12px 8px;border-bottom:2px solid #fb923c;text-align:center;font-weight:800;font-size:15.5px;color:#7c2d12;white-space:nowrap;">الأولوية</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function buildCashflowVipHtml(table: ExportTableSpec): string {
  const isArchive = table.variant === "cashflow-vip-archive";
  const accentColor = isArchive ? "#475569" : "#4f46e5";
  const bannerBg = isArchive ? "#f1f5f9" : "#eef2ff";
  const bannerBorder = isArchive ? "#cbd5e1" : "#c7d2fe";
  const titleColor = isArchive ? "#1e293b" : "#1e3a8a";
  const subColor = isArchive ? "#475569" : "#4338ca";
  const headBg = isArchive ? "#e2e8f0" : "#e0e7ff";
  const headBorder = isArchive ? "#94a3b8" : "#818cf8";
  const zebraBg = isArchive ? "#f8fafc" : "#f5f7ff";
  const pillBorder = isArchive ? "#94a3b8" : "#93c5fd";
  const pillText = isArchive ? "#334155" : "#1e3a8a";
  const dateBorder = isArchive ? "#cbd5e1" : "#a5b4fc";
  const rowBorder = isArchive ? "#e2e8f0" : "#dbe4f8";
  const badgeLabel = isArchive ? "مراجعة شهرية" : "استرجاع عملاء VIP";
  const rows: CashflowVipRow[] = table.vipRows ?? [];
  const rowsHtml = rows
    .map((r, idx) => {
      const isImp = r.recoveryTier === "مهم";
      const isMed = r.recoveryTier === "متوسط";
      const rowBg = idx % 2 === 0 ? "#ffffff" : zebraBg;
      const tierStyle = isImp
        ? "background:#dcfce7;color:#166534;border:1.5px solid #4ade80;"
        : isMed
          ? "background:#fef9c3;color:#854d0e;border:1.5px solid #facc15;"
          : "background:#f1f5f9;color:#475569;border:1.5px solid #cbd5e1;";
      const tierLabel = isImp ? "مهم" : isMed ? "متوسط" : "أرشيف";
      const tierSub = isImp ? "60–120 يوم" : isMed ? "121–180 يوم" : "> 180 يوم";
      return `<tr style="background:${rowBg};">
        <td style="padding:12px 6px;border-bottom:1px solid ${rowBorder};text-align:center;font-weight:800;font-size:16px;color:#334155;white-space:nowrap;">${r.rank}</td>
        <td style="padding:12px 8px;border-bottom:1px solid ${rowBorder};text-align:center;font-weight:800;font-size:16px;color:${r.currentBalance > 0 ? "#b91c1c" : "#0f172a"};white-space:nowrap;">${fmtBalanceBadge(r.currentBalance)}</td>
        <td style="padding:12px 10px;border-bottom:1px solid ${rowBorder};text-align:right;font-weight:800;font-size:18px;color:#1e293b;line-height:1.35;">${escapeHtml(r.customerName)}</td>
        <td style="padding:12px 8px;border-bottom:1px solid ${rowBorder};text-align:center;white-space:nowrap;"><span style="display:inline-block;background:#ffffff;color:${pillText};border:1.5px solid ${pillBorder};border-radius:999px;padding:4px 13px;font-weight:800;font-size:15.5px;">${fmtEgp(r.totalSales)}</span></td>
        <td style="padding:12px 8px;border-bottom:1px solid ${rowBorder};text-align:center;font-weight:800;font-size:15.5px;color:#1e293b;white-space:nowrap;">${fmtEgp(r.avgMonthlySales)}</td>
        <td style="padding:12px 6px;border-bottom:1px solid ${rowBorder};text-align:center;font-weight:800;font-size:16px;color:#1e293b;white-space:nowrap;">${r.orderCount}</td>
        <td style="padding:12px 6px;border-bottom:1px solid ${rowBorder};text-align:center;font-weight:800;font-size:16px;color:#047857;white-space:nowrap;">${Math.round(r.collectionRatio * 100)}%</td>
        <td style="padding:12px 8px;border-bottom:1px solid ${rowBorder};text-align:center;white-space:nowrap;"><span style="display:inline-block;background:#ffffff;border:1.5px solid ${dateBorder};border-radius:999px;padding:3px 11px;color:${pillText};font-weight:800;font-size:15px;direction:ltr;">${escapeHtml(r.lastPurchaseDate)}</span><div style="font-size:12.5px;font-weight:700;color:#475569;margin-top:3px;">غياب ${r.daysStopped} يوم</div></td>
        <td style="padding:12px 8px;border-bottom:1px solid ${rowBorder};text-align:center;white-space:nowrap;"><span style="display:inline-block;${tierStyle}border-radius:999px;padding:4px 14px;font-weight:800;font-size:14.5px;line-height:1.35;">${tierLabel}</span><div style="font-size:12px;font-weight:700;color:#475569;margin-top:3px;">${tierSub}</div></td>
      </tr>`;
    })
    .join("");

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
${fontFaceCss()}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: ${CASHFLOW_VIP_WIDTH_PX}px;
  background: #ffffff;
  font-family: 'Cairo', 'IBM Plex Sans Arabic', 'Segoe UI', Tahoma, sans-serif;
  color: #1e293b;
  direction: rtl;
  font-variant-numeric: tabular-nums;
}
</style>
</head>
<body>
  <div id="card" dir="rtl" style="width:${CASHFLOW_VIP_WIDTH_PX}px;background:#ffffff;padding:0;direction:rtl;border-top:5px solid ${accentColor};">
    <div style="display:flex;align-items:center;justify-content:space-between;padding:16px 20px;background:${bannerBg};color:${titleColor};border-bottom:1px solid ${bannerBorder};">
      <div>
        <div style="font-size:22px;font-weight:900;letter-spacing:-0.2px;color:${titleColor};">${escapeHtml(table.title)}</div>
        <div style="font-size:15px;font-weight:700;color:${subColor};margin-top:2px;">${escapeHtml(table.subtitle || "")}</div>
      </div>
      <div style="background:${accentColor};color:#ffffff;font-weight:800;font-size:14.5px;padding:6px 16px;border-radius:999px;white-space:nowrap;">${badgeLabel}</div>
    </div>
    <table style="width:100%;border-collapse:collapse;table-layout:auto;">
      <thead>
        <tr style="background:${headBg};">
          <th style="width:42px;padding:12px 6px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">م</th>
          <th style="width:140px;padding:12px 8px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">الرصيد الحالي</th>
          <th style="padding:12px 10px;border-bottom:2px solid ${headBorder};text-align:right;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">العميل</th>
          <th style="width:148px;padding:12px 8px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">مبيعات تاريخية</th>
          <th style="width:130px;padding:12px 8px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">متوسط/شهر</th>
          <th style="width:74px;padding:12px 6px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">الطلبات</th>
          <th style="width:82px;padding:12px 6px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">التحصيل</th>
          <th style="width:146px;padding:12px 8px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">آخر شراء / الغياب</th>
          <th style="width:116px;padding:12px 8px;border-bottom:2px solid ${headBorder};text-align:center;font-weight:800;font-size:15.5px;color:${titleColor};white-space:nowrap;">الاسترجاع</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </div>
</body>
</html>`;
}

function buildTableHtml(table: ExportTableSpec): string {
  const alignCss = (align?: string) =>
    align === "left" ? "left" : align === "center" ? "center" : "right";

  const headersHtml = table.columns
    .map(
      (col) =>
        `<th style="background:#145b57;color:#ffffff;font-weight:700;padding:8px 6px;border:1px solid #145b57;text-align:${alignCss(col.align)};white-space:nowrap;">${escapeHtml(col.header)}</th>`,
    )
    .join("");

  const rowsHtml = table.rows
    .map((row, idx) => {
      const bg = idx % 2 === 0 ? "#ffffff" : "#eff8f7";
      const cells = table.columns
        .map((col) => {
          const fw = col.key === "required" ? "700" : "400";
          const ws = col.key === "notes" || col.key === "customer" ? "normal" : "nowrap";
          return `<td style="padding:7px 6px;border:1px solid #9ed7d2;text-align:${alignCss(col.align)};font-weight:${fw};white-space:${ws};">${escapeHtml(fmtCell(row[col.key], col.type))}</td>`;
        })
        .join("");
      return `<tr style="background:${bg};">${cells}</tr>`;
    })
    .join("");

  const totalsHtml = table.totalsRow
    ? `<tr style="background:#d9efec;font-weight:700;">${table.columns
        .map(
          (col) =>
            `<td style="padding:8px 6px;border:1px solid #145b57;text-align:${alignCss(col.align)};font-weight:700;white-space:nowrap;">${escapeHtml(fmtCell(table.totalsRow![col.key], col.type))}</td>`,
        )
        .join("")}</tr>`
    : "";

  const subtitleHtml = table.subtitle
    ? `<div style="font-size:13px;font-weight:400;color:#3a6b68;margin-bottom:12px;">${escapeHtml(table.subtitle)}</div>`
    : "";

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
${fontFaceCss()}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: ${CARD_WIDTH_PX}px;
  background: #ffffff;
  font-family: 'Cairo', 'Segoe UI', Tahoma, sans-serif;
  color: #145b57;
  direction: rtl;
}
</style>
</head>
<body>
  <div id="card" dir="rtl" style="width:${CARD_WIDTH_PX}px;padding:20px 24px;background:#ffffff;color:#145b57;direction:rtl;">
    <div style="font-size:17px;font-weight:700;margin-bottom:4px;">${escapeHtml(table.title)}</div>
    ${subtitleHtml}
    <table style="width:100%;border-collapse:collapse;font-size:13px;">
      <thead><tr>${headersHtml}</tr></thead>
      <tbody>${rowsHtml}${totalsHtml}</tbody>
    </table>
    <div style="font-size:11px;color:#7a9a97;margin-top:10px;">شركة النور للأعلاف — ${escapeHtml(table.generatedAt || "")}</div>
  </div>
</body>
</html>`;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("CDP websocket connect timeout")),
        8000,
      );
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket error"));
      });
    });
    return new CdpClient(ws);
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        timer,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchBrowserCdp(exe: string, userDataDir: string): Promise<{
  proc: ChildProcess;
  client: CdpClient;
}> {
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--allow-file-access-from-files",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );

  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error("Headless browser startup timeout")),
      10_000,
    );
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        resolve(Number(m[1]));
      }
    };
    proc.stderr?.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Headless browser exited early (${code})`));
    });
  });

  let wsUrl: string | undefined;
  for (let i = 0; i < 15; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const targets = (await res.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry briefly
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) {
    throw new Error("Could not find CDP page target");
  }

  const client = await CdpClient.connect(wsUrl);
  await client.call("Page.enable");
  await client.call("Runtime.enable");
  return { proc, client };
}

async function renderOneWithClient(
  client: CdpClient,
  frameId: string,
  table: ExportTableSpec,
): Promise<Buffer | null> {
  if (table.rows.length > MAX_IMAGE_ROWS) return null;
  const isCashflowDue =
    table.variant === "cashflow-due-overdue" &&
    Array.isArray(table.dueOverdueRows) &&
    table.dueOverdueRows.length > 0;
  const isCashflowLate =
    table.variant === "cashflow-late" &&
    Array.isArray(table.lateRows) &&
    table.lateRows.length > 0;
  const isCashflowVip =
    (table.variant === "cashflow-vip" || table.variant === "cashflow-vip-archive") &&
    Array.isArray(table.vipRows) &&
    table.vipRows.length > 0;
  const width = isCashflowVip
    ? CASHFLOW_VIP_WIDTH_PX
    : isCashflowDue || isCashflowLate
      ? CASHFLOW_DUE_WIDTH_PX
      : CARD_WIDTH_PX;
  const html = isCashflowDue
    ? buildCashflowDueHtml(table)
    : isCashflowLate
      ? buildCashflowLateHtml(table)
      : isCashflowVip
        ? buildCashflowVipHtml(table)
        : buildTableHtml(table);

  await client.call("Emulation.setDeviceMetricsOverride", {
    width,
    height: 1200,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await client.call("Page.setDocumentContent", { frameId, html });

  const evalRes = await client.call<{
    result?: { value?: number };
  }>("Runtime.evaluate", {
    expression: `(async () => {
      if (document.fonts) {
        await Promise.allSettled([
          document.fonts.load('400 14px Cairo', 'أبجد 0123456789'),
          document.fonts.load('600 14px Cairo', 'أبجد 0123456789'),
          document.fonts.load('700 14px Cairo', 'أبجد 0123456789'),
          document.fonts.load('800 14px Cairo', 'أبجد 0123456789'),
          document.fonts.load('900 14px Cairo', 'أبجد 0123456789'),
        ]);
        await document.fonts.ready;
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const el = document.getElementById('card');
      return Math.max(120, Math.ceil(el ? el.getBoundingClientRect().height : document.documentElement.scrollHeight));
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });

  const height = Math.min(8000, Math.max(120, Number(evalRes?.result?.value || 800)));
  await client.call("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const shot = await client.call<{ data?: string }>("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  if (!shot?.data) return null;
  const buf = Buffer.from(shot.data, "base64");
  return buf.length > 0 ? buf : null;
}

/**
 * Renders a batch of ExportTableSpec objects using a single headless browser
 * session. Never throws; returns null for any table that cannot be rendered.
 */
export async function renderTableSpecsToPngBuffers(
  tables: ExportTableSpec[],
): Promise<Array<Buffer | null>> {
  const results: Array<Buffer | null> = tables.map(() => null);
  const eligibleIndices = tables
    .map((t, i) => (t.rows.length <= MAX_IMAGE_ROWS ? i : -1))
    .filter((i) => i >= 0);
  if (eligibleIndices.length === 0) return results;

  const exe = findBrowserExecutable();
  if (!exe) {
    console.warn("[render-table-png] No Edge/Chrome executable found; falling back to text.");
    return results;
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-table-png-"));
  let proc: ChildProcess | null = null;
  let client: CdpClient | null = null;

  let launchTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = await Promise.race([
      launchBrowserCdp(exe, userDataDir),
      new Promise<never>((_, reject) => {
        launchTimer = setTimeout(
          () => reject(new Error("Browser launch timeout")),
          RENDER_TIMEOUT_MS,
        );
      }),
    ]);
    clearTimeout(launchTimer);
    proc = started.proc;
    client = started.client;

    const tree = await client.call<{
      frameTree?: { frame?: { id?: string } };
    }>("Page.getFrameTree");
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new Error("Missing CDP main frameId");

    for (const idx of eligibleIndices) {
      try {
        results[idx] = await renderOneWithClient(client, frameId, tables[idx]);
      } catch (err) {
        console.warn(`[render-table-png] Failed rendering table ${tables[idx].id}:`, err);
        results[idx] = null;
      }
    }
  } catch (err) {
    console.warn("[render-table-png] Browser PNG renderer failed, falling back to text:", err);
  } finally {
    clearTimeout(launchTimer);
    if (client) {
      await Promise.race([
        client.call("Browser.close").catch(() => {}),
        new Promise((r) => {
          closeTimer = setTimeout(r, 1500);
        }),
      ]);
      clearTimeout(closeTimer);
      client.close();
    }
    if (proc) {
      proc.stderr?.destroy();
      if (process.platform === "win32" && proc.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3000,
          });
        } catch {
          // ignore
        }
      } else if (!proc.killed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      proc.unref();
    }
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore locked temp cleanup on Windows
    }
  }

  return results;
}

export async function renderTableSpecToPngBuffer(
  table: ExportTableSpec,
): Promise<Buffer | null> {
  const [buf] = await renderTableSpecsToPngBuffers([table]);
  return buf ?? null;
}
