import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SplitFileMeta {
  path: string;
  size: number;
  hash: string;
}

export interface SplitMonthMeta extends SplitFileMeta {
  count: number;
  minDate: string;
  maxDate: string;
}

export interface SplitDataManifest {
  version: number;
  generatedAt: string;
  latestDate: string;
  reportCount: number;
  latest: SplitFileMeta | null;
  summaries: SplitFileMeta | null;
  inventoryAlerts: SplitFileMeta | null;
  months: Record<string, SplitMonthMeta>;
}

function sha256Short(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

function writeJsonIfChanged(filePath: string, payload: unknown): { content: string; meta: { size: number; hash: string } } {
  const content = JSON.stringify(payload);
  const hash = sha256Short(content);
  const size = Buffer.byteLength(content, "utf8");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let shouldWrite = true;
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, "utf8");
      if (sha256Short(existing) === hash) {
        shouldWrite = false;
      }
    } catch {
      shouldWrite = true;
    }
  }
  if (shouldWrite) {
    fs.writeFileSync(filePath, content, "utf8");
  }
  return { content, meta: { size, hash } };
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function writeSplitDataFiles(rootDir: string): SplitDataManifest {
  const publicDir = path.join(rootDir, "public");
  const distDir = path.join(rootDir, "dist");
  const dataDir = path.join(publicDir, "data");
  const salesDir = path.join(dataDir, "sales");
  fs.mkdirSync(salesDir, { recursive: true });

  const manifest: SplitDataManifest = {
    version: 1,
    generatedAt: new Date().toISOString(),
    latestDate: "",
    reportCount: 0,
    latest: null,
    summaries: null,
    inventoryAlerts: null,
    months: {},
  };

  const salesPath = path.join(publicDir, "sales_data.json");
  if (fs.existsSync(salesPath)) {
    const raw = JSON.parse(fs.readFileSync(salesPath, "utf8"));
    if (Array.isArray(raw) && raw.length > 0) {
      const sorted = [...raw]
        .filter((r) => r?.report?.report_date)
        .sort((a, b) =>
          String(b.report.report_date).localeCompare(String(a.report.report_date)),
        );

      manifest.reportCount = sorted.length;
      manifest.latestDate = String(sorted[0].report.report_date);

      const latestWrite = writeJsonIfChanged(
        path.join(salesDir, "latest.json"),
        sorted[0],
      );
      manifest.latest = {
        path: "data/sales/latest.json",
        ...latestWrite.meta,
      };

      const summaries = sorted.map((r) => r.report);
      const summariesWrite = writeJsonIfChanged(
        path.join(salesDir, "summaries.json"),
        summaries,
      );
      manifest.summaries = {
        path: "data/sales/summaries.json",
        ...summariesWrite.meta,
      };

      const byMonth = new Map<string, any[]>();
      for (const r of sorted) {
        const d = String(r.report.report_date);
        const ym = d.slice(0, 7);
        if (!/^\d{4}-\d{2}$/.test(ym)) continue;
        const arr = byMonth.get(ym) || [];
        arr.push(r);
        byMonth.set(ym, arr);
      }

      const sortedMonths = Array.from(byMonth.keys()).sort((a, b) =>
        b.localeCompare(a),
      );
      for (const ym of sortedMonths) {
        const monthReports = byMonth.get(ym)!;
        const relPath = `data/sales/${ym}.json`;
        const monthWrite = writeJsonIfChanged(
          path.join(salesDir, `${ym}.json`),
          monthReports,
        );
        const dates = monthReports.map((r) => String(r.report.report_date));
        manifest.months[ym] = {
          path: relPath,
          ...monthWrite.meta,
          count: monthReports.length,
          minDate: dates[dates.length - 1],
          maxDate: dates[0],
        };
      }
    }
  }

  const invPath = path.join(publicDir, "inventory_data.json");
  if (fs.existsSync(invPath)) {
    const inv = JSON.parse(fs.readFileSync(invPath, "utf8"));
    const alertsPayload = {
      generated_at: inv.generated_at ?? null,
      print_date: inv.print_date ?? null,
      invoices_print_date: inv.invoices_print_date ?? null,
      store_name: inv.store_name ?? null,
      stock_evaluation: inv.stock_evaluation ?? null,
      stats: inv.stats ?? null,
    };
    const alertsWrite = writeJsonIfChanged(
      path.join(dataDir, "inventory-alerts.json"),
      alertsPayload,
    );
    manifest.inventoryAlerts = {
      path: "data/inventory-alerts.json",
      ...alertsWrite.meta,
    };
  }

  writeJsonIfChanged(path.join(dataDir, "manifest.json"), manifest);

  if (fs.existsSync(distDir)) {
    copyDirRecursive(dataDir, path.join(distDir, "data"));
  }

  return manifest;
}
