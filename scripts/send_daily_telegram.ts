#!/usr/bin/env tsx
/**
 * send_daily_telegram.ts — Node 10:00 AM sender for Reports 1, 2, 3:
 *  - Report 1: Due-today collection (from live Firestore active_cycle)
 *  - Report 2: VIP stopped customers (from cleaned sales_data + live Master_Data)
 *  - Report 3: Late customers (from cleaned anomaly-engine late_customers)
 *
 * Uses the SAME pure selectors and formatters as the browser sender, and
 * shares Firestore `ai_settings/telegram_sent` (`due:<date>`, `late:<date>`,
 * `vip:<customer>:<lastPurchase>`) so neither the PC nor mobile duplicates.
 *
 * Usage:
 *   npx tsx scripts/send_daily_telegram.ts
 *   npx tsx scripts/send_daily_telegram.ts --dry-run
 *   npx tsx scripts/send_daily_telegram.ts --dry-run --date 2026-12-05
 */
import dns from "node:dns";
import fs from "fs";
import net from "node:net";
import path from "path";
import { createAgentWorkerEngine } from "../src/lib/agent/data-worker";
import {
  getTelegramChatIds,
  sendTelegramAlert,
  type TelegramSendResult,
} from "../src/lib/agent/llm-client";

dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}
import {
  dailySentKey,
  filterNewVipStopped,
  formatDueTodaySummaryText,
  formatDueTodayTextBlock,
  formatLateSummaryText,
  formatLateTextBlock,
  formatVipSummaryText,
  formatVipTextBlock,
  lateCustomerFromAnomaly,
  selectDueTodayCustomers,
  selectVipStoppedCustomers,
  vipStoppageKey,
  type LateCustomer,
} from "../src/lib/agent/telegram-selectors";
import type { LocalSecretsVault } from "../src/lib/agent/types";
import {
  fetchTelegramSentFromFirestore,
  loadWatcherLiveState,
  markTelegramSentInFirestore,
  REPO_ROOT,
} from "./lib/firestore-rest";

const TELEGRAM_CONFIG_FILE = path.join(REPO_ROOT, "watcher_telegram.json");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");

function log(...args: unknown[]): void {
  console.error("[send_daily_telegram]", ...args);
}

function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isPlaceholder(val: string): boolean {
  return !val || val.startsWith("PASTE_");
}

function loadVaultFromWatcherConfig(): LocalSecretsVault | null {
  if (!fs.existsSync(TELEGRAM_CONFIG_FILE)) return null;
  try {
    const raw = JSON.parse(
      fs.readFileSync(TELEGRAM_CONFIG_FILE, "utf8"),
    ) as Record<string, unknown>;
    const token = String(raw.telegram_bot_token || "").trim();
    const chatId = String(raw.telegram_chat_id || "").trim();
    const mgmtChatId = String(raw.telegram_management_chat_id || "").trim();
    if (isPlaceholder(token)) return null;
    const validChat = !isPlaceholder(chatId) ? chatId : "";
    const validMgmt = !isPlaceholder(mgmtChatId) ? mgmtChatId : "";
    if (!validChat && !validMgmt) return null;
    return {
      provider: "auto-cloud",
      telegramBotToken: token,
      telegramChatId: validChat || undefined,
      telegramManagementChatId: validMgmt || undefined,
    } as LocalSecretsVault;
  } catch (err) {
    log("Failed reading watcher_telegram.json:", err);
    return null;
  }
}

function parseCliArgs(argv: string[]): { dryRun: boolean; dateStr: string } {
  const dryRun = argv.includes("--dry-run");
  const dateIdx = argv.indexOf("--date");
  const rawDate =
    dateIdx >= 0 && argv[dateIdx + 1] ? String(argv[dateIdx + 1]).trim() : "";
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : localDateStr();
  return { dryRun, dateStr };
}

async function sendTelegramWithRetry(
  text: string,
  vault: LocalSecretsVault,
  retries = 2,
): Promise<{ allOk: boolean; anyDelivered: boolean; error?: string }> {
  const allTargets = getTelegramChatIds(vault);
  const delivered = new Set<string>();
  let pending = [...allTargets];
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= retries && pending.length > 0; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
    const nextPending: string[] = [];
    for (const chatId of pending) {
      const res: TelegramSendResult = await sendTelegramAlert(text, vault, {
        onlyChatId: chatId,
      });
      if (res.ok) {
        delivered.add(chatId);
      } else {
        lastError = res.error;
        nextPending.push(chatId);
      }
    }
    pending = nextPending;
  }

  return {
    allOk: pending.length === 0,
    anyDelivered: delivered.size > 0,
    error: lastError,
  };
}

async function main(): Promise<void> {
  const { dryRun, dateStr } = parseCliArgs(process.argv.slice(2));
  const vault = loadVaultFromWatcherConfig();
  if (!vault && !dryRun) {
    log("Skipped: watcher_telegram.json missing or still contains template placeholders.");
    process.exit(0);
  }

  const liveState = await loadWatcherLiveState().catch(() => null);
  const engine = createAgentWorkerEngine({
    fetchJson: async (filename: string) =>
      JSON.parse(fs.readFileSync(path.join(PUBLIC_DIR, filename), "utf8")),
  });
  await engine.init({
    ...(liveState?.liveCashflow ? { liveCashflow: liveState.liveCashflow } : {}),
    ...(liveState?.alertAcks ? { alertAcks: liveState.alertAcks } : {}),
    ...(liveState?.pricingConfig ? { pricingConfig: liveState.pricingConfig } : {}),
    ...(liveState?.cashflowGoalOverride !== undefined
      ? { cashflowGoalOverride: liveState.cashflowGoalOverride }
      : {}),
  });

  const datasets = await engine.getDatasets();
  const effectiveCashflow = datasets.liveCashflow ?? datasets.cashflow;
  const sentLog = await fetchTelegramSentFromFirestore().catch(() => ({}));
  const sentKeys = new Set(Object.keys(sentLog));
  let hasFailure = false;

  // 1) Due-today collection
  const dueKey = dailySentKey("due", dateStr);
  const due = selectDueTodayCustomers(effectiveCashflow, dateStr);
  if (dryRun) {
    console.log("=== [DRY-RUN] Report 1: Due Today ===");
    console.log(
      due.customers.length > 0
        ? `${formatDueTodaySummaryText(due, dateStr)}\n\n${formatDueTodayTextBlock(due, dateStr)}`
        : `(none due on ${dateStr})`,
    );
  } else if (vault && !sentKeys.has(dueKey) && due.customers.length > 0) {
    const res1 = await sendTelegramWithRetry(formatDueTodaySummaryText(due, dateStr), vault);
    if (res1.anyDelivered) {
      await markTelegramSentInFirestore([dueKey]);
      const block1 = await sendTelegramWithRetry(formatDueTodayTextBlock(due, dateStr), vault);
      if (!block1.allOk) {
        log(`Partial/failed ${dueKey} block:`, block1.error);
        hasFailure = true;
      }
    }
    if (res1.allOk) {
      log(`Sent ${dueKey} (${due.customers.length + due.overflowCount} customers)`);
    } else {
      log(`Failed ${dueKey}:`, res1.error);
      hasFailure = true;
    }
  }

  // 2) VIP stopped customers
  const vip = selectVipStoppedCustomers(
    { salesReports: datasets.sales, cashflow: effectiveCashflow },
    dateStr,
  );
  const newVip = dryRun ? vip : filterNewVipStopped(vip, sentKeys);
  if (dryRun) {
    console.log("\n=== [DRY-RUN] Report 2: VIP Stopped ===");
    console.log(
      vip.length > 0
        ? `${formatVipSummaryText(vip, dateStr, vip.length)}\n\n${formatVipTextBlock(vip, dateStr, vip.length)}`
        : "(none)",
    );
  } else if (vault && newVip.length > 0) {
    const res2 = await sendTelegramWithRetry(
      formatVipSummaryText(newVip, dateStr, vip.length),
      vault,
    );
    if (res2.anyDelivered) {
      await markTelegramSentInFirestore(
        newVip.map((c) => vipStoppageKey(c.customerName, c.lastPurchaseDate)),
      );
      const block2 = await sendTelegramWithRetry(
        formatVipTextBlock(newVip, dateStr, vip.length),
        vault,
      );
      if (!block2.allOk) {
        log("Partial/failed VIP block:", block2.error);
        hasFailure = true;
      }
    }
    if (res2.allOk) {
      log(`Sent VIP (${newVip.length} new / ${vip.length} total)`);
    } else {
      log("Failed VIP:", res2.error);
      hasFailure = true;
    }
  }

  // 3) Late customers
  const lateKey = dailySentKey("late", dateStr);
  const anomalies = await engine.getAnomalies();
  const late: LateCustomer[] = anomalies
    .map((a) => lateCustomerFromAnomaly(a))
    .filter((c): c is LateCustomer => c !== null);
  if (dryRun) {
    console.log("\n=== [DRY-RUN] Report 3: Late Customers ===");
    console.log(
      late.length > 0
        ? `${formatLateSummaryText(late, dateStr)}\n\n${formatLateTextBlock(late, dateStr)}`
        : "(none)",
    );
  } else if (vault && !sentKeys.has(lateKey) && late.length > 0) {
    const res3 = await sendTelegramWithRetry(formatLateSummaryText(late, dateStr), vault);
    if (res3.anyDelivered) {
      await markTelegramSentInFirestore([lateKey]);
      const block3 = await sendTelegramWithRetry(formatLateTextBlock(late, dateStr), vault);
      if (!block3.allOk) {
        log(`Partial/failed ${lateKey} block:`, block3.error);
        hasFailure = true;
      }
    }
    if (res3.allOk) {
      log(`Sent ${lateKey} (${late.length} customers)`);
    } else {
      log(`Failed ${lateKey}:`, res3.error);
      hasFailure = true;
    }
  }

  if (hasFailure) {
    process.exit(1);
  }
}

main().catch((err) => {
  log("FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
