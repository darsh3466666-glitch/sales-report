/**
 * Shared sent-log for the automatic Telegram messages (browser side).
 *
 * Why shared: the VIP / due-today messages are sent by "the first opening
 * of the report in the new day at/after 10:00 AM by anyone" (user decision
 * 2026-12-04). A device-local log alone would let a second device send the
 * same message again later that day. So each sent message is recorded in:
 *  - localStorage (fast, works offline), AND
 *  - Firestore `ai_settings/telegram_sent` (shared across devices, same
 *    zero-login non-secret settings doc pattern as `alert_acks` in
 *    settings-sync.ts — it holds ONLY dates and message keys, never tokens
 *    or Chat IDs).
 *
 * Keys (see telegram-selectors.ts):
 *  - `due:2026-12-04` — due-today message, once per day.
 *  - `late:2026-12-05` — late-customers message, once per day (daily
 *    snapshot, like due-today).
 *  - `vip:<customer-slug>:<lastPurchaseDate>` — ONE key per VIP stoppage
 *    (CONFIRMED repeat policy, user 2026-12-04: no daily repeat. A
 *    message is sent only when a NEW VIP first crosses 60 days, and an
 *    unchanged list is never resent).
 * Firestore write failures are swallowed (offline): the local copy still
 * prevents a duplicate on THIS device.
 *
 * Send-once + computer priority (user, 2026-12-04): a message is sent
 * ONCE ONLY. The computer (work PC) has priority — desktop openings send
 * immediately at/after 10:00, mobile openings wait until 10:15
 * (isDailySendWindow in telegram-selectors.ts, enforced in
 * telegram-daily-sender.ts). The sender re-fetches this shared log
 * immediately before each message kind is sent, so a computer send that
 * landed seconds earlier is seen and the phone never resends.
 *
 * Remaining limitation: check-then-write is not atomic — two devices
 * opening within the SAME few seconds (before either write lands) could
 * both send. The 15-minute computer-priority window makes that window
 * far narrower in practice (the computer normally sends at 10:00–10:15
 * and the phone only acts after 10:15, reading the log first); a
 * duplicate in that rare same-seconds race is the accepted trade-off
 * (no server, no lock).
 *
 * Token setup: the user puts the Telegram token + BOTH Chat IDs on EVERY
 * device himself (settings → Telegram). A device without them simply
 * skips sending; it is NOT a limitation of the log.
 */
import { doc, getDoc, getDocFromServer, setDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";

const LS_TELEGRAM_SENT_KEY = "gt_telegram_sent_v1";
const FIRESTORE_DOC_ID = "telegram_sent";
const MAX_ENTRIES = 400;

export type TelegramSentLog = Record<string, { sentAt: string }>;

const KEY_RE =
  /^(due:\d{4}-\d{2}-\d{2}|late:\d{4}-\d{2}-\d{2}|vip:[^:]+:\d{4}-\d{2}-\d{2}|vip:\d{4}-\d{2}-\d{2})$/;

/** Whether a key is accepted by the sent-log (same pattern as sanitizeLog). */
export function isValidTelegramSentKey(key: string): boolean {
  return KEY_RE.test(key);
}

function sanitizeLog(value: unknown): TelegramSentLog {
  if (!value || typeof value !== "object") return {};
  const out: TelegramSentLog = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!KEY_RE.test(k)) continue;
    const sentAt = String(
      (v as { sentAt?: unknown })?.sentAt || "",
    );
    if (!sentAt) continue;
    out[k] = { sentAt };
  }
  return out;
}

function pruneLog(log: TelegramSentLog): TelegramSentLog {
  const entries = Object.entries(log).sort((a, b) =>
    b[1].sentAt.localeCompare(a[1].sentAt),
  );
  return Object.fromEntries(entries.slice(0, MAX_ENTRIES));
}

function safeReadLocal(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(LS_TELEGRAM_SENT_KEY);
  } catch {
    return null;
  }
}

function safeWriteLocal(value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LS_TELEGRAM_SENT_KEY, value);
  } catch {
    // ignore storage quota errors
  }
}

export function getLocalTelegramSent(): TelegramSentLog {
  const raw = safeReadLocal();
  if (!raw) return {};
  try {
    return sanitizeLog(JSON.parse(raw));
  } catch {
    return {};
  }
}

/**
 * Merged local + shared (Firestore) sent log. Server-first.
 * When `strict: true`, throws if Firestore cannot be reached from the server
 * (prevents duplicate sends when offline/timed out).
 */
export async function fetchTelegramSent(opts?: {
  strict?: boolean;
}): Promise<TelegramSentLog> {
  const strict = Boolean(opts?.strict);
  const local = getLocalTelegramSent();
  if (typeof window === "undefined") return local;
  try {
    const ref = doc(db, "ai_settings", FIRESTORE_DOC_ID);
    const withTimeout = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Firestore timeout")), 4000),
        ),
      ]);
    let snap;
    if (strict) {
      snap = await withTimeout(getDocFromServer(ref));
    } else {
      try {
        snap = await withTimeout(getDocFromServer(ref));
      } catch {
        snap = await withTimeout(getDoc(ref));
      }
    }
    if (snap.exists()) {
      const data = snap.data() as { sent?: unknown };
      const merged = pruneLog({ ...sanitizeLog(data?.sent), ...local });
      safeWriteLocal(JSON.stringify(merged));
      return merged;
    }
  } catch (err) {
    if (strict) throw err;
    console.warn("Could not fetch ai_settings/telegram_sent:", err);
  }
  return local;
}

/** Record one or more sent keys locally AND merge into the shared Firestore doc. Never throws. */
export async function markTelegramSentMany(
  keys: string[],
): Promise<TelegramSentLog> {
  const validKeys = keys.filter((k) => KEY_RE.test(k));
  const nowIso = new Date().toISOString();
  const patch: TelegramSentLog = {};
  for (const k of validKeys) {
    patch[k] = { sentAt: nowIso };
  }
  const next = pruneLog({
    ...getLocalTelegramSent(),
    ...patch,
  });
  safeWriteLocal(JSON.stringify(next));
  if (typeof window !== "undefined" && validKeys.length > 0) {
    try {
      const ref = doc(db, "ai_settings", FIRESTORE_DOC_ID);
      await Promise.race([
        setDoc(
          ref,
          { sent: patch, updatedAt: nowIso },
          { merge: true },
        ),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not sync ai_settings/telegram_sent:", err);
    }
  }
  return next;
}

/** Record a sent message locally AND in the shared doc. Never throws. */
export async function markTelegramSent(key: string): Promise<TelegramSentLog> {
  return markTelegramSentMany([key]);
}

export async function isTelegramSent(key: string): Promise<boolean> {
  const log = await fetchTelegramSent();
  return Boolean(log[key]);
}
