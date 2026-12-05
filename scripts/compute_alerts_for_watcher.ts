#!/usr/bin/env tsx
/**
 * compute_alerts_for_watcher.ts — alerts for the Python watcher, computed by
 * the SAME deterministic TypeScript engine the report uses (data-worker.ts).
 *
 * DO NOT duplicate the alert rules in Python: the TS engine is the single
 * source of truth (pricing / unit-error / market-shift / late customers /
 * reconciliation / cashflow / inventory). The watcher only reads this
 * script's JSON output and sends it.
 *
 * Usage (run from the repo root, exactly like the watcher does):
 *   npx tsx scripts/compute_alerts_for_watcher.ts --json
 *     → prints one JSON object to stdout:
 *       { reportDate, generatedAt, anomalies: AgentAnomaly[] }
 *       (danger + warning only, already sorted by compareAlertsByPriority)
 *   npx tsx scripts/compute_alerts_for_watcher.ts --format --new-ids <id1,id2>
 *     → prints the grouped Arabic summary text for those alert IDs only
 *       (the watcher passes the IDs that are NOT in its sent-log yet)
 *   npx tsx scripts/compute_alerts_for_watcher.ts --dry-run
 *     → prints counts + the formatted summary for all danger/warning alerts
 *
 * Logs go to stderr; stdout is machine-readable (JSON) or the message text.
 *
 * Known limitation (documented, not hidden): the watcher has no Firestore
 * credentials, so acknowledged/snoozed alerts (alert_acks) are NOT
 * consulted here. The watcher's sent-log (keyed by alert ID) is the
 * dedup mechanism — an alert already sent is never sent again, even if it
 * is still active. Cancelled alerts are never emitted: the engine itself
 * no longer has detectors for stop_supply, the old per-customer overdue
 * cards, or high-deficit reconciliation (only moderate remains).
 *
 * Inventory (user clarification 2026-12-04, severities from
 * adapters/inventory-adapter.ts): critical stock = danger, low stock =
 * warning — both ARE in the summary. Near-lead and idle items are info,
 * so the danger+warning filter below excludes them. Reconciliation
 * shortage alerts are GONE entirely: high-deficit was cancelled
 * 2026-12-03 and moderate was removed 2026-12-04, so the adapter emits
 * no inv_recon_* anomaly at all.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createAgentWorkerEngine } from "../src/lib/agent/data-worker";
import {
  formatAlertsSummaryText,
  TELEGRAM_TEXT_LIMIT,
} from "../src/lib/agent/telegram-selectors";
import type { AgentAnomaly, AlertAcksMap } from "../src/lib/agent/types";
import { loadWatcherLiveState } from "./lib/firestore-rest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

function log(...args: unknown[]): void {
  console.error("[compute_alerts]", ...args);
}

function readPublicJson(filename: string): unknown {
  const p = path.join(publicDir, filename);
  if (!fs.existsSync(p)) {
    throw new Error(`Missing data file: ${p}`);
  }
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function latestSalesDate(reports: unknown): string {
  if (!Array.isArray(reports)) return "";
  let latest = "";
  for (const rep of reports) {
    const d = String(
      (rep as { report?: { report_date?: unknown } })?.report?.report_date ||
        "",
    );
    if (d && d > latest) latest = d;
  }
  return latest;
}

function isAlertActive(alertId: string, acks: AlertAcksMap): boolean {
  const entry = acks[alertId];
  if (!entry) return true;
  if (entry.status === "resolved" || entry.status === "acknowledged") {
    return false;
  }
  if (entry.status === "snoozed" && entry.expiresAt) {
    const exp = Date.parse(entry.expiresAt);
    if (Number.isFinite(exp) && exp > Date.now()) {
      return false;
    }
  }
  return true;
}

async function computeAnomalies(): Promise<{
  reportDate: string;
  anomalies: AgentAnomaly[];
}> {
  const liveState = await loadWatcherLiveState().catch(() => null);
  const engine = createAgentWorkerEngine({
    fetchJson: async (filename: string) => readPublicJson(filename),
  });
  await engine.init({
    ...(liveState?.liveCashflow ? { liveCashflow: liveState.liveCashflow } : {}),
    ...(liveState?.alertAcks ? { alertAcks: liveState.alertAcks } : {}),
    ...(liveState?.pricingConfig ? { pricingConfig: liveState.pricingConfig } : {}),
    ...(liveState?.cashflowGoalOverride !== undefined
      ? { cashflowGoalOverride: liveState.cashflowGoalOverride }
      : {}),
  });
  const anomalies = (await engine.getAnomalies()) as AgentAnomaly[];
  const datasets = await engine.getDatasets();
  const cashflow = (datasets.liveCashflow ?? datasets.cashflow) as
    | { reportDate?: unknown }
    | undefined;
  const reportDate =
    latestSalesDate(datasets.sales) ||
    String(cashflow?.reportDate || "") ||
    new Date().toISOString().slice(0, 10);
  // Danger + warning only, excluding acknowledged/resolved/active-snoozed alerts
  // from Firestore ai_settings/alert_acks so watcher matches the live UI.
  const acks = liveState?.alertAcks ?? {};
  const relevant = anomalies.filter(
    (a) =>
      (a.severity === "danger" || a.severity === "warning") &&
      isAlertActive(a.id, acks),
  );
  return { reportDate, anomalies: relevant };
}

function parseArgs(argv: string[]): {
  mode: "json" | "format" | "dry-run";
  newIds: string[];
} {
  const mode = argv.includes("--format")
    ? "format"
    : argv.includes("--dry-run")
      ? "dry-run"
      : "json";
  const idx = argv.indexOf("--new-ids");
  const newIds =
    idx >= 0 && argv[idx + 1]
      ? argv[idx + 1].split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  return { mode, newIds };
}

async function main(): Promise<void> {
  const { mode, newIds } = parseArgs(process.argv.slice(2));
  const { reportDate, anomalies } = await computeAnomalies();

  if (mode === "json") {
    process.stdout.write(
      JSON.stringify({
        reportDate,
        generatedAt: new Date().toISOString(),
        anomalies,
      }),
    );
    return;
  }

  const selected =
    mode === "format" && newIds.length > 0
      ? anomalies.filter((a) => newIds.includes(a.id))
      : anomalies;

  if (mode === "dry-run") {
    const danger = anomalies.filter((a) => a.severity === "danger").length;
    const warning = anomalies.filter((a) => a.severity === "warning").length;
    log(`reportDate=${reportDate} danger=${danger} warning=${warning}`);
    log(`stop_supply ids present: ${anomalies.some((a) => a.category === "stop_supply")}`);
  }

  const text = formatAlertsSummaryText(selected, reportDate);
  if (text.length > TELEGRAM_TEXT_LIMIT) {
    log(`WARNING: formatted text ${text.length} chars exceeds Telegram limit; truncated by formatter`);
  }
  process.stdout.write(text);
}

main().catch((err) => {
  log("FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
