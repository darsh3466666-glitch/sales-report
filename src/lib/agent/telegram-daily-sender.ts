/**
 * Daily Telegram sender — VIP stopped-customers + due-today collection +
 * late customers (متأخرون عن موعد الشراء).
 *
 * Sender: the REPORT / BOT itself (user decision 2026-12-04), NOT the
 * watcher / work PC, because the reports are stable from the previous day.
 *
 * The report is a static site with no server, so "sending" can only happen
 * when the report is OPEN in a browser. The rule the user confirmed:
 *  - on the first opening of the report in the new day at/after 10:00 AM
 *    (local device time) → send, ONCE ONLY;
 *  - COMPUTER PRIORITY (user, 2026-12-04): desktop/work-PC openings send
 *    immediately at/after 10:00. Mobile openings wait until 10:15
 *    (MOBILE_SEND_DELAY_MINUTES in telegram-selectors.ts) so the computer
 *    gets the first chance; by 10:15 the shared sent-log shows whether
 *    the computer already sent — if it did, the phone never resends; if
 *    not, the first phone opening at/after 10:15 sends.
 *  - if nobody opens it, wait until someone opens it and send immediately.
 *  - due-today: once per day (key `due:<date>`). Late customers: once per
 *    day too (key `late:<date>` — a daily snapshot, like due-today).
 *    VIP: once per STOPPAGE (key `vip:<customer>:<lastPurchaseDate>`) —
 *    an unchanged VIP list is NEVER resent. CONFIRMED by the user
 *    2026-12-04: no daily repeat.
 *    The shared sent-log
 *    (telegram-sent-log.ts, localStorage + Firestore ai_settings/telegram_sent)
 *    is the single source of truth across devices: it stops a second
 *    device opening later the same day from duplicating a due-today or
 *    late message, and stops a VIP stoppage from ever re-alerting. The log
 *    is re-fetched from Firestore immediately before each message kind is
 *    sent, so a send that landed seconds ago is seen before deciding.
 *
 * Called once per page load from __root.tsx (after initAgentDataHub).
 * Silent by design: no toasts — it runs in the background on every open.
 * The user puts the Telegram token + BOTH Chat IDs on EVERY device
 * himself (settings → Telegram); a device without them in its vault
 * simply skips (it cannot send); the next opening from a configured
 * device sends. If the vault is PIN-locked, tryAutoUnlockVault cannot
 * unlock it and the send is skipped for that opening.
 */
import { getAgentAnomalies, getAgentDatasets } from "./data-hub";
import { sendTelegramAlert, sendTelegramPhoto } from "./llm-client";
import {
  getUnlockedVaultSync,
  tryAutoUnlockVault,
} from "./vault-crypto";
import {
  fetchTelegramSent,
  markTelegramSent,
  type TelegramSentLog,
} from "./telegram-sent-log";
import { renderTableSpecToPngBlob } from "./telegram-image";
import {
  buildDueTodayTableSpec,
  buildLateTableSpec,
  buildVipTableSpec,
  dailySentKey,
  DAILY_TELEGRAM_HOUR,
  filterNewVipStopped,
  formatDueTodaySummaryText,
  formatDueTodayTextBlock,
  formatLateSummaryText,
  formatLateTextBlock,
  formatVipSummaryText,
  formatVipTextBlock,
  isDailySendWindow,
  lateCustomerFromAnomaly,
  selectDueTodayCustomers,
  selectVipStoppedCustomers,
  vipStoppageKey,
  type DueTodaySelection,
  type LateCustomer,
  type VipStoppedCustomer,
} from "./telegram-selectors";
import type { ExportTableSpec, LocalSecretsVault } from "./types";

export interface DailySendOutcome {
  checked: boolean;
  sent: string[];
  skipped: string;
  error?: string;
}

const attemptedDates = new Set<string>();

/**
 * Desktop = work PC (priority sender). Mobile = phone/tablet, which waits
 * until 10:15 so the computer gets the first chance (see isDailySendWindow).
 * UA-based, same approach as cashflow.functions.ts (navigator.userAgent).
 */
function isDesktopDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return !/Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua);
}

function localDateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function sendOneKind(
  vault: LocalSecretsVault,
  kind: "vip" | "due" | "late",
  todayStr: string,
  summaryText: string,
  textBlock: string,
  table: ExportTableSpec,
): Promise<boolean> {
  // 1) Short text summary first — it is the notification preview, it is
  // searchable/copyable in Telegram, and it is the guarantee that the
  // numbers are delivered even if the image step fails.
  const summaryRes = await sendTelegramAlert(summaryText, vault);
  if (!summaryRes.ok) {
    console.warn(`[telegram-daily] ${kind} summary send failed:`, summaryRes.error);
    return false;
  }

  // 2) Table image (VIP + due-today + late). On ANY image failure, fall back
  // to the organised per-customer text block — text is never lost.
  let image: Blob | null = null;
  try {
    image = await renderTableSpecToPngBlob(table);
  } catch (err) {
    console.warn(`[telegram-daily] ${kind} image render failed:`, err);
    image = null;
  }

  if (image) {
    const caption = `${table.title}\n${table.subtitle || ""}`.trim();
    const photoRes = await sendTelegramPhoto(image, caption, vault);
    if (photoRes.ok) return true;
    console.warn(`[telegram-daily] ${kind} photo send failed, falling back to text:`, photoRes.error);
  }

  const blockRes = await sendTelegramAlert(textBlock, vault);
  if (!blockRes.ok) {
    console.warn(`[telegram-daily] ${kind} text-block send failed:`, blockRes.error);
    return false;
  }
  return true;
}

export async function maybeSendDailyTelegramMessages(
  now = new Date(),
): Promise<DailySendOutcome> {
  if (typeof window === "undefined") {
    return { checked: false, sent: [], skipped: "no-window" };
  }
  const todayStr = localDateStr(now);
  if (now.getHours() < DAILY_TELEGRAM_HOUR) {
    return { checked: false, sent: [], skipped: "before-10am" };
  }
  // Computer priority (user, 2026-12-04): a mobile opening before 10:15
  // does NOT send — it waits for the computer. After 10:15 the shared
  // sent-log decides (computer already sent → skip; not sent → send).
  if (!isDailySendWindow(now, isDesktopDevice())) {
    return { checked: false, sent: [], skipped: "mobile-waiting-for-computer" };
  }
  if (attemptedDates.has(todayStr)) {
    return { checked: false, sent: [], skipped: "already-attempted-this-load" };
  }
  attemptedDates.add(todayStr);

  const vault =
    getUnlockedVaultSync() ?? (await tryAutoUnlockVault().catch(() => null));
  if (!vault?.telegramBotToken) {
    return { checked: false, sent: [], skipped: "no-telegram-token" };
  }
  if (!vault.telegramChatId && !vault.telegramManagementChatId) {
    return { checked: false, sent: [], skipped: "no-telegram-chat-id" };
  }

  let datasets: Record<string, unknown>;
  try {
    datasets = await getAgentDatasets();
  } catch (err) {
    console.warn("[telegram-daily] datasets not available:", err);
    return { checked: false, sent: [], skipped: "no-datasets" };
  }

  const sentLog: TelegramSentLog = await fetchTelegramSent().catch(() => ({}));
  const sent: string[] = [];

  // ---- (B) VIP / stopped customers -------------------------------------
  // Repeat policy (CONFIRMED by the user 2026-12-04): ONCE PER STOPPAGE,
  // NO daily repeat. The message lists only the VIPs who FIRST crossed
  // the 60-day threshold since the last send (keyed per customer +
  // last-purchase date). An unchanged list is NEVER resent. A VIP who
  // buys again and later stops again is a NEW stoppage (new key) and is
  // alerted again; no separate "bought again" message is sent (contents
  // never defined).
  try {
    const vip: VipStoppedCustomer[] = selectVipStoppedCustomers(
      { salesReports: datasets.sales, cashflow: datasets.cashflow },
      todayStr,
    );
    // Re-fetch the SHARED log right before deciding — a computer send
    // that landed seconds ago must be seen, not the snapshot from above.
    const freshLog = await fetchTelegramSent().catch(() => sentLog);
    const sentKeys = new Set(Object.keys(freshLog));
    const newVip = filterNewVipStopped(vip, sentKeys);
    if (newVip.length > 0) {
      const ok = await sendOneKind(
        vault,
        "vip",
        todayStr,
        formatVipSummaryText(newVip, todayStr, vip.length),
        formatVipTextBlock(newVip, todayStr, vip.length),
        buildVipTableSpec(newVip, todayStr, vip.length),
      );
      if (ok) {
        for (const c of newVip) {
          await markTelegramSent(
            vipStoppageKey(c.customerName, c.lastPurchaseDate),
          );
        }
        sent.push("vip");
      }
    }
  } catch (err) {
    console.warn("[telegram-daily] VIP send error:", err);
  }

  // ---- (C) Due-today collection ----------------------------------------
  try {
    const dueKey = dailySentKey("due", todayStr);
    // Re-fetch the SHARED log right before deciding (same reason as VIP).
    const freshLog = await fetchTelegramSent().catch(() => sentLog);
    if (!freshLog[dueKey]) {
      const due: DueTodaySelection = selectDueTodayCustomers(
        datasets.cashflow,
        todayStr,
      );
      if (due.customers.length > 0) {
        const ok = await sendOneKind(
          vault,
          "due",
          todayStr,
          formatDueTodaySummaryText(due, todayStr),
          formatDueTodayTextBlock(due, todayStr),
          buildDueTodayTableSpec(due, todayStr),
        );
        if (ok) {
          await markTelegramSent(dueKey);
          sent.push("due");
        }
      }
    }
  } catch (err) {
    console.warn("[telegram-daily] due-today send error:", err);
  }

  // ---- (D) Late customers (متأخرون عن موعد الشراء) ---------------------
  // User decision 2026-12-05: this list is sent at 10:00 together with
  // the VIP + due-today messages, in the SAME send flow (same trigger,
  // same computer-priority window, same shared sent-log). Daily snapshot:
  // once per day (key `late:<date>`, like due-today).
  // Data: the anomaly-engine `late_customers` anomalies — the SAME rule
  // and list as the in-report alert (no second implementation to drift).
  try {
    const lateKey = dailySentKey("late", todayStr);
    // Re-fetch the SHARED log right before deciding (same reason as VIP).
    const freshLog = await fetchTelegramSent().catch(() => sentLog);
    if (!freshLog[lateKey]) {
      const anomalies = await getAgentAnomalies().catch(() => []);
      const late: LateCustomer[] = (Array.isArray(anomalies) ? anomalies : [])
        .map((a) => lateCustomerFromAnomaly(a))
        .filter((c): c is LateCustomer => c !== null);
      if (late.length > 0) {
        const ok = await sendOneKind(
          vault,
          "late",
          todayStr,
          formatLateSummaryText(late, todayStr),
          formatLateTextBlock(late, todayStr),
          buildLateTableSpec(late, todayStr),
        );
        if (ok) {
          await markTelegramSent(lateKey);
          sent.push("late");
        }
      }
    }
  } catch (err) {
    console.warn("[telegram-daily] late-customers send error:", err);
  }

  return {
    checked: true,
    sent,
    skipped: sent.length ? "" : "nothing-to-send",
    error: undefined,
  };
}
