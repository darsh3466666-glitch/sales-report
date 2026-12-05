import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseAndImportReport } from '../src/lib/excel-parser.functions';
import { getLocalReports } from '../src/lib/local-db';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const WATCHED_FILES = {
  collections: 'D:\\Mostafa Ibrahim\\شيت تحصيل.xlsm',
  invoices: 'D:\\Mostafa Ibrahim\\بيان اسعار فواتير اليوم\\فواتير اليوم.xlsx',
  inventory: 'D:\\Mostafa Ibrahim\\جرد يومي\\تقارير  ارصدة المخازن.xlsx',
};

const FILE_DEBOUNCE_MS = 2000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForFileSettled(filePath: string, debounceMs = FILE_DEBOUNCE_MS): void {
  const deadline = Date.now() + 6000;
  let lastMtime = fs.statSync(filePath).mtimeMs;
  while (Date.now() < deadline && fs.existsSync(filePath)) {
    const ageMs = Date.now() - lastMtime;
    if (ageMs >= debounceMs) return;
    sleepSync(Math.min(400, debounceMs - ageMs + 50));
    if (!fs.existsSync(filePath)) return;
    const curMtime = fs.statSync(filePath).mtimeMs;
    if (Math.abs(curMtime - lastMtime) > 1) {
      lastMtime = curMtime;
    }
  }
}

/** Copies an Excel file to %TEMP% after debounce so Excel never hits a sharing violation. */
function readFileViaTempCopy(filePath: string): Buffer {
  waitForFileSettled(filePath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sales_sync_'));
  const tmpPath = path.join(tmpDir, path.basename(filePath));
  let lastErr: unknown;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.copyFileSync(filePath, tmpPath);
        return fs.readFileSync(tmpPath);
      } catch (err: any) {
        lastErr = err;
        if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES') {
          sleepSync(500 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

async function main() {
  console.log('[sync_reports] Starting auto-sync...');
  let allReports: any[] = [];
  const publicPath = path.join(rootDir, 'public', 'sales_data.json');
  const distPath = path.join(rootDir, 'dist', 'sales_data.json');

  // Preload existing reports so historical data and previous day balances are ALWAYS preserved
  let preloadedReports: any[] = [];
  if (fs.existsSync(publicPath)) {
    try {
      const raw = fs.readFileSync(publicPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        preloadedReports = parsed;
        allReports = parsed;
      }
    } catch {}
  }

  if (fs.existsSync(WATCHED_FILES.collections) && fs.existsSync(WATCHED_FILES.invoices)) {
    console.log('[sync_reports] Reading local files from D:\\Mostafa Ibrahim (via temp copy)...');
    const collectionsB64 = readFileViaTempCopy(WATCHED_FILES.collections).toString('base64');
    const invoicesB64 = readFileViaTempCopy(WATCHED_FILES.invoices).toString('base64');
    const inventoryB64 = fs.existsSync(WATCHED_FILES.inventory)
      ? readFileViaTempCopy(WATCHED_FILES.inventory).toString('base64')
      : undefined;

    const MOVEMENTS_PATHS = [
      'D:\\Mostafa Ibrahim\\جرد يومي\\تقرير حركة الاصناف تفصيلي .xlsx',
      'D:\\Mostafa Ibrahim\\جرد يومي\\تقرير حركة الاصناف تفصيلي.xlsx',
    ];
    const movementsFile = MOVEMENTS_PATHS.find((p) => fs.existsSync(p));
    const movementsB64 = movementsFile
      ? readFileViaTempCopy(movementsFile).toString('base64')
      : undefined;
    if (movementsFile) {
      console.log(`[sync_reports] Reading genuine movements file: ${movementsFile}`);
    }

    console.log('[sync_reports] Parsing and updating report with verified engine...');
    try {
      const res = await parseAndImportReport({
        data: {
          collectionsB64,
          invoicesB64,
          inventoryB64,
          movementsB64,
          isManual: true,
          existingReports: preloadedReports,
        },
      });

      console.log(`[sync_reports] Processed ${res.reportDate}: Sales ${res.totalSales}, Invoices ${res.invoiceCount}`);
      console.log(
        `[sync_reports] SYNC_META ${JSON.stringify({
          reportDate: res.reportDate ?? null,
          invoiceFileDate: res.invoiceFileDate ?? null,
          collectionsFileDate: res.collectionsFileDate ?? null,
          totalSales: res.totalSales ?? 0,
          invoiceCount: res.invoiceCount ?? 0,
        })}`,
      );
      if (res.allReports && res.allReports.length > 0) {
        const newReport = res.allReports[0];
        const olderReports = preloadedReports.filter(
          (r) => r.report?.report_date !== newReport.report?.report_date
        );
        allReports = [newReport, ...olderReports];
      }
    } catch (err: any) {
      if (err?.message && err.message.includes('تعليق المزامنة المؤقت')) {
        console.log(`[sync_reports] ${err.message}`);
        console.log('[sync_reports] Pausing sync without modifying reports until files are synchronized.');
        process.exit(0);
      }
      throw err;
    }
  }

  if (allReports.length === 0) {
    console.log('[sync_reports] Fetching reports from database...');
    allReports = await getLocalReports();
  }

  console.log(`[sync_reports] Writing ${allReports.length} reports to public/dist sales_data.json...`);
  const jsonStr = JSON.stringify(allReports);

  fs.writeFileSync(publicPath, jsonStr, 'utf8');
  if (fs.existsSync(path.join(rootDir, 'dist'))) {
    fs.writeFileSync(distPath, jsonStr, 'utf8');
  }

  console.log('[sync_reports] Sync complete!');
  process.exit(0);
}

main().catch((err) => {
  console.error('[sync_reports] Error:', err);
  process.exit(1);
});
