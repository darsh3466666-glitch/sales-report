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
import {
  getAgentAnomalies,
  getAgentDatasets,
  refreshAgentSection,
} from "./data-hub";
import { sendTelegramAlert, sendTelegramPhoto } from "./llm-client";
import {
  getUnlockedVaultSync,
  tryAutoUnlockVault,
} from "./vault-crypto";
import {
  fetchTelegramSent,
  markTelegramSent,
  markTelegramSentMany,
  type TelegramSentLog,
} from "./telegram-sent-log";
import { renderTableSpecToPngBlob } from "./telegram-image";
import {
  buildDueTodayTableSpec,
  buildLateTableSpec,
  buildVipTableSpec,
  dailySentKey,
  DAILY_TELEGRAM_HOUR,
  DAILY_TELEGRAM_MINUTE,
  filterNewVipStopped,
  formatDueTodayTextBlock,
  formatLateTextBlock,
  formatVipTextBlock,
  isDailySendWindow,
  latestSalesReportDate,
  minutesSinceDailyStart,
  MOBILE_SEND_DELAY_MINUTES,
  selectDueTodayCustomers,
  selectLateCustomersForTelegram,
  selectVipStoppedCustomers,
  VIP_MAX_STOPPED_DAYS,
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

type DailyKind = "vip" | "due" | "late";

/** Give the work-PC Node watcher (20s loop) first chance at 10:00-10:02. */
const DESKTOP_WATCHER_GRACE_MINUTES = 2;

const checkedKindsForDate = new Map<string, Set<DailyKind>>();
let inFlightPromise: Promise<DailySendOutcome> | null = null;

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

function isDesktopYieldingToWatcher(now: Date): boolean {
  if (!isDesktopDevice()) return false;
  const elapsed = minutesSinceDailyStart(now);
  return elapsed >= 0 && elapsed < DESKTOP_WATCHER_GRACE_MINUTES;
}

/**
 * Milliseconds until the daily send window opens for this device today,
 * or null if the window is already open.
 */
export function getNextDailySendDelayMs(now = new Date()): number | null {
  const desktop = isDesktopDevice();
  if (isDailySendWindow(now, desktop) && !isDesktopYieldingToWatcher(now)) {
    return null;
  }
  const target = new Date(now);
  target.setHours(
    DAILY_TELEGRAM_HOUR,
    DAILY_TELEGRAM_MINUTE +
      (desktop ? DESKTOP_WATCHER_GRACE_MINUTES : MOBILE_SEND_DELAY_MINUTES),
    1,
    0,
  );
  return Math.max(1000, target.getTime() - now.getTime());
}

/**
 * Waits for any in-flight daily Telegram send to finish (bounded by maxWaitMs)
 * so auto-update reloads never abort a send mid-flight.
 */
export async function waitForPendingDailyTelegramSend(
  maxWaitMs = 30_000,
): Promise<void> {
  if (!inFlightPromise) return;
  await Promise.race([
    inFlightPromise.catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
  ]);
}

async function sendOneKind(
  vault: LocalSecretsVault,
  kind: DailyKind,
  textBlock: string,
  table: ExportTableSpec,
  onDelivered: () => Promise<void>,
): Promise<boolean> {
  // 1) Render table image first, then send Photo (with title+subtitle caption)
  // followed by a second message containing the full per-customer text block.
  let image: Blob | null = null;
  try {
    image = await renderTableSpecToPngBlob(table);
  } catch (err) {
    console.warn(`[telegram-daily] ${kind} image render failed:`, err);
    image = null;
  }

  if (image && image.size > 0) {
    const caption = `${table.title}\n${table.subtitle || ""}`.trim();
    const photoRes = await sendTelegramPhoto(image, caption, vault);
    if (photoRes.ok) {
      await onDelivered();
      return true;
    }
    console.warn(`[telegram-daily] ${kind} photo send failed, falling back to text:`, photoRes.error);
  }

  // Fallback only when photo rendering/sending fails.
  const blockRes = await sendTelegramAlert(textBlock, vault);
  if (!blockRes.ok) {
    console.warn(`[telegram-daily] ${kind} text-block send failed:`, blockRes.error);
    return false;
  }
  await onDelivered();
  return true;
}

export async function maybeSendDailyTelegramMessages(
  now = new Date(),
): Promise<DailySendOutcome> {
  if (typeof window === "undefined") {
    return { checked: false, sent: [], skipped: "no-window" };
  }
  const todayStr = localDateStr(now);
  if (minutesSinceDailyStart(now) < 0) {
    return { checked: false, sent: [], skipped: "before-10:45am" };
  }
  // Computer priority (user, 2026-12-04): a mobile opening before 10:15
  // does NOT send — it waits for the computer. After 10:15 the shared
  // sent-log decides (computer already sent → skip; not sent → send).
  if (!isDailySendWindow(now, isDesktopDevice())) {
    return { checked: false, sent: [], skipped: "mobile-waiting-for-computer" };
  }
  if (isDesktopYieldingToWatcher(now)) {
    return { checked: false, sent: [], skipped: "desktop-waiting-for-watcher" };
  }

  const checkedKinds = checkedKindsForDate.get(todayStr);
  if (
    checkedKinds &&
    checkedKinds.has("vip") &&
    checkedKinds.has("due") &&
    checkedKinds.has("late")
  ) {
    return { checked: false, sent: [], skipped: "already-attempted-this-load" };
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  const run = (async (): Promise<DailySendOutcome> => {
    const vault =
      getUnlockedVaultSync() ?? (await tryAutoUnlockVault().catch(() => null));
    if (!vault?.telegramBotToken) {
      return { checked: false, sent: [], skipped: "no-telegram-token" };
    }
    if (!vault.telegramChatId && !vault.telegramManagementChatId) {
      return { checked: false, sent: [], skipped: "no-telegram-chat-id" };
    }

    // Refresh cashflow live state immediately at send moment so background tabs
    // never send stale pre-10:00 due-today figures.
    await refreshAgentSection("cashflow").catch(() => {});

    let datasets: Record<string, unknown>;
    try {
      datasets = await getAgentDatasets();
    } catch (err) {
      console.warn("[telegram-daily] datasets not available:", err);
      return { checked: false, sent: [], skipped: "no-datasets" };
    }

    let done = checkedKindsForDate.get(todayStr);
    if (!done) {
      done = new Set<DailyKind>();
      checkedKindsForDate.set(todayStr, done);
    }

    let sentLog: TelegramSentLog;
    try {
      sentLog = await fetchTelegramSent({ strict: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        "[telegram-daily] Aborting send: could not read Firestore telegram_sent:",
        msg,
      );
      return {
        checked: false,
        sent: [],
        skipped: "firestore-unavailable",
        error: msg,
      };
    }
    const sent: string[] = [];
    const hasSales = Array.isArray(datasets.sales) && datasets.sales.length > 0;
    const hasLiveCashflow =
      datasets.liveCashflow !== null &&
      datasets.liveCashflow !== undefined &&
      typeof datasets.liveCashflow === "object";
    const effectiveCashflow = datasets.liveCashflow ?? datasets.cashflow;

    // ---- (B) VIP / stopped customers -----------------------------------
    // Repeat policy (CONFIRMED by the user 2026-12-04): ONCE PER STOPPAGE,
    // NO daily repeat. The message lists only the VIPs who FIRST crossed
    // the 60-day threshold since the last send (keyed per customer +
    // last-purchase date). An unchanged list is NEVER resent. A VIP who
    // buys again and later stops again is a NEW stoppage (new key) and is
    // alerted again; no separate "bought again" message is sent (contents
    // never defined).
    const referenceDate = latestSalesReportDate(datasets.sales) || todayStr;
    if (!done.has("vip") && hasSales) {
      try {
        const vip: VipStoppedCustomer[] = selectVipStoppedCustomers(
          { salesReports: datasets.sales, cashflow: effectiveCashflow },
          referenceDate,
          { maxStoppedDays: VIP_MAX_STOPPED_DAYS },
        );
        // Re-fetch the SHARED log right before deciding — a computer send
        // that landed seconds ago must be seen, not the snapshot from above.
        const freshLog = await fetchTelegramSent({ strict: true });
        const sentKeys = new Set(Object.keys(freshLog));
        const newVip = filterNewVipStopped(vip, sentKeys);
        if (newVip.length > 0) {
          const ok = await sendOneKind(
            vault,
            "vip",
            formatVipTextBlock(newVip, referenceDate, vip.length),
            buildVipTableSpec(newVip, referenceDate, vip.length),
            async () => {
              await markTelegramSentMany(
                newVip.map((c) =>
                  vipStoppageKey(c.customerName, c.lastPurchaseDate),
                ),
              );
            },
          );
          if (ok) {
            sent.push("vip");
            done.add("vip");
          }
        } else {
          done.add("vip");
        }
      } catch (err) {
        console.warn("[telegram-daily] VIP send error:", err);
      }
    }

    // ---- (C) Due-today collection --------------------------------------
    // Require liveCashflow from Firestore; never fall back to static
    // cashflow_data.json which may hold stale weekly expectations.
    if (!done.has("due") && hasLiveCashflow) {
      try {
        const dueKey = dailySentKey("due", todayStr);
        // Re-fetch the SHARED log right before deciding (same reason as VIP).
        const freshLog = await fetchTelegramSent({ strict: true });
        if (freshLog[dueKey]) {
          done.add("due");
        } else {
          const due: DueTodaySelection = selectDueTodayCustomers(
            effectiveCashflow,
            todayStr,
          );
          if (due.customers.length > 0) {
            const ok = await sendOneKind(
              vault,
              "due",
              formatDueTodayTextBlock(due, todayStr),
              buildDueTodayTableSpec(due, todayStr),
              async () => {
                await markTelegramSent(dueKey);
              },
            );
            if (ok) {
              sent.push("due");
              done.add("due");
            }
          } else {
            // No customers due today — by design, do not send an empty message.
            done.add("due");
          }
        }
      } catch (err) {
        console.warn("[telegram-daily] due-today send error:", err);
      }
    }

    // ---- (D) Late customers (متأخرون عن موعد الشراء) -------------------
    // User decision 2026-12-05: this list is sent at 10:00 together with
    // the VIP + due-today messages, in the SAME send flow (same trigger,
    // same computer-priority window, same shared sent-log). Daily snapshot:
    // once per day (key `late:<date>`, like due-today).
    // Data: the anomaly-engine `late_customers` anomalies — the SAME rule
    // and list as the in-report alert (no second implementation to drift).
    if (!done.has("late") && hasSales) {
      try {
        const lateKey = dailySentKey("late", todayStr);
        // Re-fetch the SHARED log right before deciding (same reason as VIP).
        const freshLog = await fetchTelegramSent({ strict: true });
        if (freshLog[lateKey]) {
          done.add("late");
        } else {
          const anomalies = await getAgentAnomalies();
          const dueForTag = hasLiveCashflow
            ? selectDueTodayCustomers(effectiveCashflow, todayStr).customers
            : [];
          const late: LateCustomer[] = selectLateCustomersForTelegram(
            Array.isArray(anomalies) ? anomalies : [],
            dueForTag,
          );
          if (late.length > 0) {
            const ok = await sendOneKind(
              vault,
              "late",
              formatLateTextBlock(late, referenceDate),
              buildLateTableSpec(late, referenceDate),
              async () => {
                await markTelegramSent(lateKey);
              },
            );
            if (ok) {
              sent.push("late");
              done.add("late");
            }
          } else {
            done.add("late");
          }
        }
      } catch (err) {
        console.warn("[telegram-daily] late-customers send error:", err);
      }
    }

    return {
      checked: true,
      sent,
      skipped: sent.length ? "" : "nothing-to-send",
      error: undefined,
    };
  })();

  inFlightPromise = run.finally(() => {
    inFlightPromise = null;
  });
  return inFlightPromise;
}
