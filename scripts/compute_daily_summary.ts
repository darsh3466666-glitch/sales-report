#!/usr/bin/env tsx
/**
 * compute_daily_summary.ts — the 4th Telegram message (daily summary),
 * computed by the SAME deterministic TypeScript engine the report uses.
 *
 * Usage (run from the repo root):
 *   npx tsx scripts/compute_daily_summary.ts
 *     → prints the daily summary text to stdout (logs to stderr).
 *
 * The builder (src/lib/agent/daily-summary.ts) is DETERMINISTIC and uses
 * NO LLM tokens: it formats the engine's CompactContextDigest only
 * (sales / cashflow / inventory sections, extensible per-section
 * registry). It contains NO alerts — alert details stay in the alerts
 * summary message; inventory appears as counts only.
 *
 * SENDER / TIMING — CONFIRMED by the user 2026-12-04: the WATCHER, after
 * the day's report stabilises (complete successful watcher cycle), like
 * the alerts summary. The Python watcher calls run_daily_summary_step()
 * from run_once under the same trigger conditions as the alerts step.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createAgentWorkerEngine } from "../src/lib/agent/data-worker";
import { buildDailySummaryText } from "../src/lib/agent/daily-summary";
import type { CompactContextDigest } from "../src/lib/agent/types";
import { loadWatcherLiveState } from "./lib/firestore-rest";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const publicDir = path.join(rootDir, "public");

function log(...args: unknown[]): void {
  console.error("[compute_daily_summary]", ...args);
}

async function main(): Promise<void> {
  const liveState = await loadWatcherLiveState().catch(() => null);
  const engine = createAgentWorkerEngine({
    fetchJson: async (filename: string) =>
      JSON.parse(fs.readFileSync(path.join(publicDir, filename), "utf8")),
  });
  await engine.init({
    ...(liveState?.liveCashflow ? { liveCashflow: liveState.liveCashflow } : {}),
    ...(liveState?.alertAcks ? { alertAcks: liveState.alertAcks } : {}),
    ...(liveState?.pricingConfig ? { pricingConfig: liveState.pricingConfig } : {}),
    ...(liveState?.cashflowGoalOverride !== undefined
      ? { cashflowGoalOverride: liveState.cashflowGoalOverride }
      : {}),
  });
  const digest = (await engine.getDigest()) as CompactContextDigest;
  // Datasets feed the invoice count (sales) and treasury inflow (cashflow).
  const datasets = await engine.getDatasets();
  const reportDate =
    digest.sales?.reportDate || digest.cashflow?.weekEnd || "";
  log(`reportDate=${reportDate} liveCashflow=${Boolean(liveState?.liveCashflow)}`);
  process.stdout.write(buildDailySummaryText(digest, datasets));
}

main().catch((err) => {
  log("FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
