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
import { scanSalesPricingAndCreditAnomalies } from "../src/lib/agent/anomaly-engine";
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
  buildVipArchiveTableSpec,
  buildVipTableSpec,
  dailySentKey,
  formatDueTodayTextBlock,
  formatLateTextBlock,
  formatVipArchiveTextBlock,
  formatVipTextBlock,
  latestSalesReportDate,
  monthlyVipArchiveSentKey,
  selectDueTodayCustomers,
  selectLateCustomersForTelegram,
  selectVipArchiveCustomers,
  selectVipStoppedCustomers,
  VIP_MAX_STOPPED_DAYS,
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

type ReportKind = "due" | "vip" | "late" | "vip_archive";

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
  caption: string;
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
      if (k === "due" || k === "vip" || k === "late" || k === "vip_archive") {
        forceKinds.add(k);
      }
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
  // Primary: clean single Photo + concise caption (zero duplicate wall of text).
  // Fallback: full text block ONLY if PNG render/sendPhoto fails.
  if (pngBuf && pngBuf.length > 0) {
    const blob = new Blob([new Uint8Array(pngBuf)], { type: "image/png" });
    const photoRes = await callTelegramWithRetry(() =>
      sendTelegramPhoto(blob, dispatch.caption, vault, { onlyChatId: chatId }),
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
      caption: `${buildVipTableSpec(items, dateStr, vip.length).title}\n${buildVipTableSpec(items, dateStr, vip.length).subtitle || ""}`.trim(),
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

  // Load FULL sales history (public/sales_data.json — all months) so VIP (60–180d)
  // and Late (<60d, >=50k) are NEVER truncated to data-worker's 2-month slice!
  const fullSalesPath = path.join(PUBLIC_DIR, "sales_data.json");
  const fullSales = fs.existsSync(fullSalesPath)
    ? (JSON.parse(fs.readFileSync(fullSalesPath, "utf8")) as unknown[])
    : (datasets.sales as unknown[]);
  const referenceDate = latestSalesReportDate(fullSales) || opts.dateStr;

  const due = selectDueTodayCustomers(effectiveCashflow, opts.dateStr);
  const vip = selectVipStoppedCustomers(
    { salesReports: fullSales, cashflow: effectiveCashflow },
    referenceDate,
    { maxStoppedDays: VIP_MAX_STOPPED_DAYS },
  );
  const vipArchive = selectVipArchiveCustomers(
    { salesReports: fullSales, cashflow: effectiveCashflow },
    referenceDate,
  );
  const isFirstOfMonth = opts.dateStr.endsWith("-01");
  // Restore fullAnomalies right before late selection
  const fullAnomalies = scanSalesPricingAndCreditAnomalies(
    fullSales as any,
    effectiveCashflow as any,
    liveState?.pricingConfig,
  );
  const late: LateCustomer[] = selectLateCustomersForTelegram(
    fullAnomalies,
    due.customers,
  );

  if (opts.dryRun) {
    const dueTable = due.customers.length > 0 ? buildDueTodayTableSpec(due, opts.dateStr) : null;
    const vipTable = vip.length > 0 ? buildVipTableSpec(vip, referenceDate, vip.length) : null;
    const lateTable = late.length > 0 ? buildLateTableSpec(late, referenceDate) : null;
    const dryTables: ExportTableSpec[] = [dueTable, vipTable, lateTable].filter(
      (t): t is ExportTableSpec => t !== null,
    );
    const pngs = await renderTableSpecsToPngBuffers(dryTables);
    let pIdx = 0;

    console.log("=== [DRY-RUN] Report 1: Due Today & Overdue ===");
    if (dueTable) {
      const buf = pngs[pIdx++];
      console.log(`[Photo + Caption: ${buf ? `${buf.length} bytes` : "SKIPPED"}]`);
      console.log(`${dueTable.title}\n${dueTable.subtitle || ""}`.trim());
      console.log(`(Fallback text length: ${formatDueTodayTextBlock(due, opts.dateStr).length} chars)`);
    } else {
      console.log(`(none due on ${opts.dateStr})`);
    }

    console.log(`\n=== [DRY-RUN] Report 2: VIP Stopped (60–${VIP_MAX_STOPPED_DAYS}d, ref=${referenceDate}) ===`);
    if (vipTable) {
      const buf = pngs[pIdx++];
      console.log(`[Photo + Caption: ${buf ? `${buf.length} bytes` : "SKIPPED"}]`);
      console.log(`${vipTable.title}\n${vipTable.subtitle || ""}`.trim());
      console.log(`(Fallback text length: ${formatVipTextBlock(vip, referenceDate, vip.length).length} chars)`);
    } else {
      console.log("(none)");
    }

    console.log(`\n=== [DRY-RUN] Report 3: Late Customers (<60d, >=50k, ref=${referenceDate}) ===`);
    if (lateTable) {
      const buf = pngs[pIdx++];
      console.log(`[Photo + Caption: ${buf ? `${buf.length} bytes` : "SKIPPED"}]`);
      console.log(`${lateTable.title}\n${lateTable.subtitle || ""}`.trim());
      console.log(`(Fallback text length: ${formatLateTextBlock(late, referenceDate).length} chars)`);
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

  // 1) Due-today & overdue collection
  const dueKey = dailySentKey("due", opts.dateStr);
  if (due.customers.length > 0) {
    const pendingChats = activeTargets.filter(
      (cid) =>
        opts.forceKinds.has("due") ||
        (!sentKeys.has(dueKey) && !recipientKeys.has(`${cid}|${dueKey}`)),
    );
    if (pendingChats.length > 0) {
      const dueTable = buildDueTodayTableSpec(due, opts.dateStr);
      dispatches.push({
        label: dueKey,
        targetChatIds: pendingChats,
        keys: [dueKey],
        caption: `${dueTable.title}\n${dueTable.subtitle || ""}`.trim(),
        textBlock: formatDueTodayTextBlock(due, opts.dateStr),
        table: dueTable,
      });
    }
  }

  // 2) VIP stopped customers (recoverable 60–180d)
  dispatches.push(
    ...buildVipDispatches(
      vip,
      referenceDate,
      allTargets,
      activeTargets,
      sentKeys,
      recipientKeys,
      opts.forceKinds.has("vip"),
    ),
  );

  // 3) Late customers (<60d, >=50k — zero overlap with VIP)
  const lateKey = dailySentKey("late", opts.dateStr);
  if (late.length > 0) {
    const pendingChats = activeTargets.filter(
      (cid) =>
        opts.forceKinds.has("late") ||
        (!sentKeys.has(lateKey) && !recipientKeys.has(`${cid}|${lateKey}`)),
    );
    if (pendingChats.length > 0) {
      const lateTable = buildLateTableSpec(late, referenceDate);
      dispatches.push({
        label: lateKey,
        targetChatIds: pendingChats,
        keys: [lateKey],
        caption: `${lateTable.title}\n${lateTable.subtitle || ""}`.trim(),
        textBlock: formatLateTextBlock(late, referenceDate),
        table: lateTable,
      });
    }
  }

  // 4) Monthly VIP Archive (> 180d) — auto-runs on the 1st of each month (or --force-kinds vip_archive)
  const archiveKey = monthlyVipArchiveSentKey(opts.dateStr);
  if (vipArchive.length > 0 && (isFirstOfMonth || opts.forceKinds.has("vip_archive"))) {
    const pendingChats = activeTargets.filter(
      (cid) =>
        opts.forceKinds.has("vip_archive") ||
        (!sentKeys.has(archiveKey) && !recipientKeys.has(`${cid}|${archiveKey}`)),
    );
    if (pendingChats.length > 0) {
      const archiveTable = buildVipArchiveTableSpec(vipArchive, referenceDate);
      dispatches.push({
        label: archiveKey,
        targetChatIds: pendingChats,
        keys: [archiveKey],
        caption: `${archiveTable.title}\n${archiveTable.subtitle || ""}`.trim(),
        textBlock: formatVipArchiveTextBlock(vipArchive, referenceDate),
        table: archiveTable,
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
