#!/usr/bin/env tsx
/**
 * send_daily_telegram.ts — Node 10:00 AM sender for Reports 1, 2, 3:
 *  - Report 1: Due-today collection (from live Firestore active_cycle)
 *  - Report 2: VIP stopped customers (from cleaned sales_data + live Master_Data)
 *  - Report 3: Late customers (from cleaned anomaly-engine late_customers)
 *
 * Uses the SAME pure selectors and formatters as the browser sender, renders
 * table PNGs via headless Edge/Chrome (falling back to text only if image
 * rendering/sendPhoto fails), and tracks per-recipient delivery in Firestore
 * `ai_settings/telegram_sent` so a failure on one chatId never marks the
 * report globally sent and retries only the missing recipient.
 *
 * Usage:
 *   npx tsx scripts/send_daily_telegram.ts
 *   npx tsx scripts/send_daily_telegram.ts --dry-run
 *   npx tsx scripts/send_daily_telegram.ts --dry-run --date 2026-12-06
 *   npx tsx scripts/send_daily_telegram.ts --force-kinds due,late --date 2026-12-06
 *   npx tsx scripts/send_daily_telegram.ts --force-kinds vip --only-chat 8848820529
 */
import dns from "node:dns";
import fs from "fs";
import net from "node:net";
import path from "path";
import { createAgentWorkerEngine } from "../src/lib/agent/data-worker";
import {
  getTelegramChatIds,
  sendTelegramAlert,
  sendTelegramPhoto,
  type TelegramSendResult,
} from "../src/lib/agent/llm-client";

dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

import {
  buildDueTodayTableSpec,
  buildLateTableSpec,
  buildVipTableSpec,
  dailySentKey,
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
  type VipStoppedCustomer,
} from "../src/lib/agent/telegram-selectors";
import type { ExportTableSpec, LocalSecretsVault } from "../src/lib/agent/types";
import {
  fetchTelegramDeliveryStateFromFirestore,
  loadWatcherLiveState,
  markTelegramDeliveriesInFirestore,
  REPO_ROOT,
} from "./lib/firestore-rest";
import { renderTableSpecsToPngBuffers } from "./lib/render-table-png";

const TELEGRAM_CONFIG_FILE = path.join(REPO_ROOT, "watcher_telegram.json");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");

type ReportKind = "due" | "vip" | "late";

interface CliOptions {
  dryRun: boolean;
  dateStr: string;
  forceKinds: Set<ReportKind>;
  onlyChatId?: string;
}

interface PendingDispatch {
  label: string;
  targetChatIds: string[];
  keys: string[];
  summaryText: string;
  textBlock: string;
  table: ExportTableSpec;
}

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

function parseCliArgs(argv: string[]): CliOptions {
  const dryRun = argv.includes("--dry-run");
  const dateIdx = argv.indexOf("--date");
  const rawDate =
    dateIdx >= 0 && argv[dateIdx + 1] ? String(argv[dateIdx + 1]).trim() : "";
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
    ? rawDate
    : localDateStr();

  const forceKinds = new Set<ReportKind>();
  const forceIdx = argv.indexOf("--force-kinds");
  if (forceIdx >= 0 && argv[forceIdx + 1]) {
    for (const part of String(argv[forceIdx + 1]).split(",")) {
      const k = part.trim() as ReportKind;
      if (k === "due" || k === "vip" || k === "late") forceKinds.add(k);
    }
  }

  const chatIdx = argv.indexOf("--only-chat");
  const onlyChatId =
    chatIdx >= 0 && argv[chatIdx + 1] ? String(argv[chatIdx + 1]).trim() : undefined;

  return { dryRun, dateStr, forceKinds, onlyChatId };
}

async function callTelegramWithRetry(
  fn: () => Promise<TelegramSendResult>,
  retries = 2,
): Promise<TelegramSendResult> {
  let last: TelegramSendResult = { ok: false, error: "unknown error" };
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
    last = await fn();
    if (last.ok) return last;
  }
  return last;
}

async function deliverToChat(
  chatId: string,
  dispatch: PendingDispatch,
  pngBuf: Buffer | null,
  vault: LocalSecretsVault,
): Promise<{ ok: boolean; viaPhoto: boolean; error?: string }> {
  if (pngBuf && pngBuf.length > 0) {
    const summaryRes = await callTelegramWithRetry(() =>
      sendTelegramAlert(dispatch.summaryText, vault, { onlyChatId: chatId }),
    );
    if (!summaryRes.ok) {
      return { ok: false, viaPhoto: false, error: summaryRes.error };
    }

    const caption = `${dispatch.table.title}\n${dispatch.table.subtitle || ""}`.trim();
    const blob = new Blob([new Uint8Array(pngBuf)], { type: "image/png" });
    const photoRes = await callTelegramWithRetry(() =>
      sendTelegramPhoto(blob, caption, vault, { onlyChatId: chatId }),
    );
    if (photoRes.ok) {
      return { ok: true, viaPhoto: true };
    }
    log(
      `Photo send failed for ${dispatch.label} -> ${chatId}, falling back to text:`,
      photoRes.error,
    );
  }

  const blockRes = await callTelegramWithRetry(() =>
    sendTelegramAlert(dispatch.textBlock, vault, { onlyChatId: chatId }),
  );
  if (!blockRes.ok) {
    return { ok: false, viaPhoto: false, error: blockRes.error };
  }
  return { ok: true, viaPhoto: false };
}

function buildVipDispatches(
  vip: VipStoppedCustomer[],
  dateStr: string,
  allTargets: string[],
  activeTargets: string[],
  sentKeys: Set<string>,
  recipientKeys: Set<string>,
  forceVip: boolean,
): PendingDispatch[] {
  if (vip.length === 0) return [];

  // Group recipients that need the exact same subset of VIP rows so we render
  // each distinct table image only once.
  const groups = new Map<
    string,
    { chatIds: string[]; items: VipStoppedCustomer[] }
  >();

  for (const chatId of activeTargets) {
    const items = vip.filter((c) => {
      if (forceVip) return true;
      const key = vipStoppageKey(c.customerName, c.lastPurchaseDate);
      return !sentKeys.has(key) && !recipientKeys.has(`${chatId}|${key}`);
    });
    if (items.length === 0) continue;
    const sig = items
      .map((c) => vipStoppageKey(c.customerName, c.lastPurchaseDate))
      .join("|");
    const existing = groups.get(sig);
    if (existing) {
      existing.chatIds.push(chatId);
    } else {
      groups.set(sig, { chatIds: [chatId], items });
    }
  }

  const out: PendingDispatch[] = [];
  for (const { chatIds, items } of groups.values()) {
    const keys = items.map((c) =>
      vipStoppageKey(c.customerName, c.lastPurchaseDate),
    );
    out.push({
      label: `vip (${items.length}/${vip.length})`,
      targetChatIds: chatIds.filter((c) => allTargets.includes(c)),
      keys,
      summaryText: formatVipSummaryText(items, dateStr, vip.length),
      textBlock: formatVipTextBlock(items, dateStr, vip.length),
      table: buildVipTableSpec(items, dateStr, vip.length),
    });
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const vault = loadVaultFromWatcherConfig();
  if (!vault && !opts.dryRun) {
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

  const due = selectDueTodayCustomers(effectiveCashflow, opts.dateStr);
  const vip = selectVipStoppedCustomers(
    { salesReports: datasets.sales, cashflow: effectiveCashflow },
    opts.dateStr,
  );
  const anomalies = await engine.getAnomalies();
  const late: LateCustomer[] = anomalies
    .map((a) => lateCustomerFromAnomaly(a))
    .filter((c): c is LateCustomer => c !== null);

  if (opts.dryRun) {
    const dryTables: ExportTableSpec[] = [];
    if (due.customers.length > 0) dryTables.push(buildDueTodayTableSpec(due, opts.dateStr));
    if (vip.length > 0) dryTables.push(buildVipTableSpec(vip, opts.dateStr, vip.length));
    if (late.length > 0) dryTables.push(buildLateTableSpec(late, opts.dateStr));
    const pngs = await renderTableSpecsToPngBuffers(dryTables);
    let pIdx = 0;

    console.log("=== [DRY-RUN] Report 1: Due Today ===");
    if (due.customers.length > 0) {
      const buf = pngs[pIdx++];
      console.log(formatDueTodaySummaryText(due, opts.dateStr));
      console.log(`[PNG image: ${buf ? `${buf.length} bytes` : "FAILED -> text fallback"}]`);
      console.log(formatDueTodayTextBlock(due, opts.dateStr));
    } else {
      console.log(`(none due on ${opts.dateStr})`);
    }

    console.log("\n=== [DRY-RUN] Report 2: VIP Stopped ===");
    if (vip.length > 0) {
      const buf = pngs[pIdx++];
      console.log(formatVipSummaryText(vip, opts.dateStr, vip.length));
      console.log(`[PNG image: ${buf ? `${buf.length} bytes` : "FAILED -> text fallback"}]`);
      console.log(formatVipTextBlock(vip, opts.dateStr, vip.length));
    } else {
      console.log("(none)");
    }

    console.log("\n=== [DRY-RUN] Report 3: Late Customers ===");
    if (late.length > 0) {
      const buf = pngs[pIdx++];
      console.log(formatLateSummaryText(late, opts.dateStr));
      console.log(`[PNG image: ${buf ? `${buf.length} bytes` : "FAILED -> text fallback"}]`);
      console.log(formatLateTextBlock(late, opts.dateStr));
    } else {
      console.log("(none)");
    }
    return;
  }

  if (!vault) return;

  const allTargets = getTelegramChatIds(vault);
  const activeTargets = opts.onlyChatId
    ? allTargets.filter((id) => id === opts.onlyChatId)
    : allTargets;
  if (activeTargets.length === 0) {
    log("No matching Telegram chat IDs configured.");
    process.exit(1);
  }

  let deliveryState: {
    sent: Record<string, { sentAt: string }>;
    recipientSent: Record<string, { sentAt: string }>;
  };
  try {
    deliveryState = await fetchTelegramDeliveryStateFromFirestore({ strict: true });
  } catch (err) {
    log(
      "Aborting send: could not read Firestore telegram_sent state (prevents duplicate VIP/daily sends):",
      err instanceof Error ? err.message : String(err),
    );
    process.exit(1);
  }
  const sentKeys = new Set(Object.keys(deliveryState.sent));
  const recipientKeys = new Set(Object.keys(deliveryState.recipientSent));

  const dispatches: PendingDispatch[] = [];

  // 1) Due-today collection
  const dueKey = dailySentKey("due", opts.dateStr);
  if (due.customers.length > 0) {
    const pendingChats = activeTargets.filter(
      (cid) =>
        opts.forceKinds.has("due") ||
        (!sentKeys.has(dueKey) && !recipientKeys.has(`${cid}|${dueKey}`)),
    );
    if (pendingChats.length > 0) {
      dispatches.push({
        label: dueKey,
        targetChatIds: pendingChats,
        keys: [dueKey],
        summaryText: formatDueTodaySummaryText(due, opts.dateStr),
        textBlock: formatDueTodayTextBlock(due, opts.dateStr),
        table: buildDueTodayTableSpec(due, opts.dateStr),
      });
    }
  }

  // 2) VIP stopped customers
  dispatches.push(
    ...buildVipDispatches(
      vip,
      opts.dateStr,
      allTargets,
      activeTargets,
      sentKeys,
      recipientKeys,
      opts.forceKinds.has("vip"),
    ),
  );

  // 3) Late customers
  const lateKey = dailySentKey("late", opts.dateStr);
  if (late.length > 0) {
    const pendingChats = activeTargets.filter(
      (cid) =>
        opts.forceKinds.has("late") ||
        (!sentKeys.has(lateKey) && !recipientKeys.has(`${cid}|${lateKey}`)),
    );
    if (pendingChats.length > 0) {
      dispatches.push({
        label: lateKey,
        targetChatIds: pendingChats,
        keys: [lateKey],
        summaryText: formatLateSummaryText(late, opts.dateStr),
        textBlock: formatLateTextBlock(late, opts.dateStr),
        table: buildLateTableSpec(late, opts.dateStr),
      });
    }
  }

  if (dispatches.length === 0) {
    return;
  }

  const pngBuffers = await renderTableSpecsToPngBuffers(
    dispatches.map((d) => d.table),
  );

  let hasFailure = false;
  const newDeliveries: Array<{ chatId: string; key: string }> = [];
  const deliveredSet = new Set(recipientKeys);

  for (let i = 0; i < dispatches.length; i++) {
    const d = dispatches[i];
    const pngBuf = pngBuffers[i];
    for (const chatId of d.targetChatIds) {
      const res = await deliverToChat(chatId, d, pngBuf, vault);
      if (res.ok) {
        log(
          `Sent ${d.label} -> ${chatId} (${res.viaPhoto ? "photo" : "text-fallback"})`,
        );
        for (const k of d.keys) {
          newDeliveries.push({ chatId, key: k });
          deliveredSet.add(`${chatId}|${k}`);
        }
      } else {
        log(`Failed ${d.label} -> ${chatId}:`, res.error);
        hasFailure = true;
      }
    }
  }

  // Mark global key in `sent` ONLY once EVERY configured chatId has received it.
  const allKeys = Array.from(new Set(dispatches.flatMap((d) => d.keys)));
  const globalKeysToMark = allKeys.filter((k) =>
    allTargets.every((cid) => deliveredSet.has(`${cid}|${k}`)),
  );

  if (newDeliveries.length > 0 || globalKeysToMark.length > 0) {
    await markTelegramDeliveriesInFirestore(newDeliveries, globalKeysToMark);
  }

  if (hasFailure) {
    process.exit(1);
  }
}

main().catch((err) => {
  log("FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
