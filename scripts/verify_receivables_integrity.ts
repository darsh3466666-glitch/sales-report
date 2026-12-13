/**
 * Permanent regression & integrity guard for receivables, split data, and bundle preloads.
 * Runs with DISABLE_FIRESTORE_WRITE=1 and skipSave=true so it NEVER mutates Firestore.
 */
process.env.DISABLE_FIRESTORE_WRITE = "1";

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");
const distDir = path.join(rootDir, "dist");

// Mock browser window + fetch against public/ so getLatestReportFull & listReports
// execute the exact client-side code path without touching network or Firestore.
(globalThis as any).window = {
  location: { pathname: "/sales-report/dashboard", origin: "http://localhost" },
};
(globalThis as any).fetch = async (url: string) => {
  const clean = String(url).replace(/^\/sales-report\//, "").replace(/^\.\//, "").split("?")[0];
  const filePath = path.join(publicDir, clean);
  if (!fs.existsSync(filePath)) {
    return { ok: false, status: 404, json: async () => null };
  }
  const text = fs.readFileSync(filePath, "utf8");
  return { ok: true, status: 200, json: async () => JSON.parse(text) };
};

async function main() {
  const { getLatestReportFull, listReports } = await import("../src/lib/reports.functions");
  const { createAgentWorkerEngine } = await import("../src/lib/agent/data-worker");

  // 1. Verify getLatestReportFull() preserves authoritative total_receivables (not active-customer sum!)
  const latestFull = await getLatestReportFull();
  assert(latestFull && latestFull.report, "getLatestReportFull() must return a report");
  const r = latestFull.report;
  assert.strictEqual(r.report_date, "2026-12-12", "Latest report_date must be 2026-12-12 (no test docs!)");
  assert(
    Math.abs(r.total_receivables - 26401628.02) <= 0.01,
    `getLatestReportFull().report.total_receivables expected 26401628.02, got ${r.total_receivables}`,
  );
  assert(
    Math.abs(r.opening_balance - 26264350.52) <= 0.01,
    `opening_balance expected 26264350.52, got ${r.opening_balance}`,
  );
  assert.strictEqual(r.total_sales, 763300, "total_sales must be 763300");
  assert.strictEqual(r.total_receipts_qabd, 495665, "total_receipts_qabd must be 495665");

  // 2. Verify عميل نقدى unified & راضي عبدالفتاح in reconciliation
  const cashCust = (latestFull.customers || []).find((c: any) => c.customer_name === "عميل نقدى");
  assert(cashCust, "عميل نقدى must exist in customers");
  assert.strictEqual(cashCust.prev_balance, 3105);
  assert.strictEqual(cashCust.sales_amount, 6360);
  assert.strictEqual(cashCust.collected_amount, 13720);
  assert.strictEqual(cashCust.outstanding_amount, -4255);

  const disc = r.receivables_reconciliation?.discrepancies || [];
  const rady = disc.find((d: any) => String(d.customer_name || "").includes("راضي عبدالفتاح"));
  assert(rady && Math.abs(Math.abs(rady.diff) - 130357.5) <= 0.01, "راضي عبدالفتاح (-130357.5) must be in discrepancies");

  // 3. Verify listReports() preserves authoritative total_receivables
  const summaries = await listReports();
  const s12 = summaries.find((s: any) => s.report_date === "2026-12-12");
  assert(s12 && Math.abs(s12.total_receivables - 26401628.02) <= 0.01, "listReports() must preserve 26401628.02");

  // 4. Verify split-data manifest matches latest
  const manifest = JSON.parse(fs.readFileSync(path.join(publicDir, "data/manifest.json"), "utf8"));
  assert.strictEqual(manifest.latestDate, r.report_date, "manifest.latestDate must match latest report");

  // 5. Verify split vs full agent worker parity
  const engine = createAgentWorkerEngine({
    fetchJson: async (filename: string) =>
      JSON.parse(fs.readFileSync(path.join(publicDir, filename), "utf8")),
  });
  await engine.init();
  const q12 = await engine.query("ملخص مبيعات وتحصيل يوم 2026-12-12");
  assert(q12?.answer?.includes("26,401,628"), `Agent answer must include 26,401,628, got: ${q12?.answer}`);

  // 6. Verify dist/index.html does not modulepreload vendor-excel or vendor-pdf
  const distIndex = path.join(distDir, "index.html");
  if (fs.existsSync(distIndex)) {
    const html = fs.readFileSync(distIndex, "utf8");
    const preloads = html.match(/<link[^>]+rel="modulepreload"[^>]*>/g) || [];
    for (const tag of preloads) {
      assert(!tag.includes("vendor-excel"), `dist/index.html must not modulepreload vendor-excel: ${tag}`);
      assert(!tag.includes("vendor-pdf"), `dist/index.html must not modulepreload vendor-pdf: ${tag}`);
    }
  }

  console.log("VERIFICATION PASSED: receivables=26401628.02, client+agent+manifest+preloads all healthy.");
  process.exit(0);
}

main().catch((err) => {
  console.error("VERIFICATION FAILED:", err);
  process.exit(1);
});
