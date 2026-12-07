/**
 * Shared zero-dependency Firestore REST helper for Node watcher/cron scripts.
 * Avoids Firebase WebChannel/gRPC hanging sockets in short-lived CLI processes.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type {
  AlertAcksMap,
  CashflowGoalOverride,
  PriceRangeConfig,
} from "../../src/lib/agent/types";
import { DEFAULT_PRICE_RANGE_CONFIG } from "../../src/lib/agent/types";
import {
  addLongMemoryFact,
  deleteLongMemoryFact,
  normalizeLongMemory,
  normalizeLongMemoryFact,
  type LongMemoryFact,
  type LongMemoryFactKind,
} from "../../src/lib/agent/long-memory";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

interface FirebaseConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseConfig(): FirebaseConfig | null {
  const cfgPath = path.join(REPO_ROOT, "firebase-applet-config.json");
  if (!fs.existsSync(cfgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cfgPath, "utf8")) as FirebaseConfig;
  } catch {
    return null;
  }
}

function docUrl(collection: string, docId: string): string | null {
  const fb = loadFirebaseConfig();
  if (!fb?.projectId) return null;
  const dbId = encodeURIComponent(fb.firestoreDatabaseId || "(default)");
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fb.projectId)}/databases/${dbId}/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
}

function decodeFirestoreValue(v: any): unknown {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("stringValue" in v) return String(v.stringValue);
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("timestampValue" in v) return String(v.timestampValue);
  if ("arrayValue" in v) {
    const vals = Array.isArray(v.arrayValue?.values) ? v.arrayValue.values : [];
    return vals.map(decodeFirestoreValue);
  }
  if ("mapValue" in v) {
    const out: Record<string, unknown> = {};
    const fields = v.mapValue?.fields || {};
    for (const [k, val] of Object.entries(fields)) {
      out[k] = decodeFirestoreValue(val);
    }
    return out;
  }
  return null;
}

function encodeFirestoreValue(val: unknown): Record<string, unknown> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(encodeFirestoreValue) } };
  }
  if (typeof val === "object") {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) fields[k] = encodeFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export async function fetchFirestoreDoc(
  collection: string,
  docId: string,
  timeoutMs = 5000,
  throwOnError = false,
): Promise<Record<string, unknown> | null> {
  const url = docUrl(collection, docId);
  if (!url) {
    if (throwOnError) throw new Error(`Missing Firebase config for ${collection}/${docId}`);
    return null;
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 404) return null;
    if (!res.ok) {
      if (throwOnError) {
        throw new Error(`Firestore GET ${collection}/${docId} failed (${res.status})`);
      }
      return null;
    }
    const raw = (await res.json()) as { fields?: Record<string, unknown> };
    if (!raw?.fields) return null;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw.fields)) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  } catch (err) {
    if (throwOnError) throw err;
    return null;
  }
}

export async function patchFirestoreDoc(
  collection: string,
  docId: string,
  fieldsObj: Record<string, unknown>,
  timeoutMs = 5000,
): Promise<boolean> {
  const base = docUrl(collection, docId);
  if (!base) return false;
  const params = Object.keys(fieldsObj)
    .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join("&");
  const url = params ? `${base}?${params}` : base;
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fieldsObj)) {
    if (v !== undefined) fields[k] = encodeFirestoreValue(v);
  }
  try {
    const res = await fetch(url, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface WatcherLiveState {
  liveCashflow: Record<string, unknown> | null;
  alertAcks: AlertAcksMap;
  pricingConfig: PriceRangeConfig;
  cashflowGoalOverride: CashflowGoalOverride | null;
  longMemory: LongMemoryFact[];
}

export async function loadWatcherLiveState(): Promise<WatcherLiveState> {
  const [activeCycle, acksDoc, pricingDoc, goalDoc, longMemDoc] =
    await Promise.all([
      fetchFirestoreDoc("cashflow_settings", "active_cycle"),
      fetchFirestoreDoc("ai_settings", "alert_acks"),
      fetchFirestoreDoc("ai_settings", "pricing_config"),
      fetchFirestoreDoc("ai_settings", "cashflow_goal_override"),
      fetchFirestoreDoc("ai_settings", "long_memory"),
    ]);

  let liveCashflow: Record<string, unknown> | null = null;
  if (activeCycle && Array.isArray(activeCycle.customers)) {
    const rawCashflowPath = path.join(REPO_ROOT, "public", "cashflow_data.json");
    let rawCf: Record<string, unknown> = {};
    if (fs.existsSync(rawCashflowPath)) {
      try {
        rawCf = JSON.parse(fs.readFileSync(rawCashflowPath, "utf8"));
      } catch {}
    }
    const custs = activeCycle.customers as Array<Record<string, unknown>>;
    const totalExpected = custs.reduce(
      (s, c) => s + (Number(c?.expectedAmount) || 0),
      0,
    );
    const totalCollected = custs.reduce(
      (s, c) => s + (Number(c?.totalCollected) || 0),
      0,
    );
    const weeklyGoal =
      Number(goalDoc?.weeklyGoal) ||
      Number(activeCycle.weeklyGoal) ||
      Number(rawCf.weeklyGoal) ||
      4_000_000;
    liveCashflow = {
      ...rawCf,
      ...activeCycle,
      weeklyGoal,
      totalExpected,
      totalCollected,
      remainingToTarget: Math.max(0, weeklyGoal - totalCollected),
      collectionRate: totalExpected > 0 ? totalCollected / totalExpected : 0,
      masterCustomers: rawCf.masterCustomers ?? [],
      masterCustomerNames: rawCf.masterCustomerNames ?? [],
    };
  }

  const alertAcks =
    acksDoc?.acks && typeof acksDoc.acks === "object"
      ? (acksDoc.acks as AlertAcksMap)
      : {};

  const pricingConfig: PriceRangeConfig =
    pricingDoc && typeof pricingDoc === "object"
      ? {
          ...DEFAULT_PRICE_RANGE_CONFIG,
          ...(pricingDoc as Partial<PriceRangeConfig>),
          overrides:
            (pricingDoc.overrides as PriceRangeConfig["overrides"]) ?? {},
        }
      : { ...DEFAULT_PRICE_RANGE_CONFIG, overrides: {} };

  const cashflowGoalOverride =
    goalDoc && Number(goalDoc.weeklyGoal) > 0
      ? ({
          weeklyGoal: Number(goalDoc.weeklyGoal),
          updatedAt: String(goalDoc.updatedAt || ""),
        } as CashflowGoalOverride)
      : null;

  const longMemory = longMemDoc ? normalizeLongMemory(longMemDoc) : [];

  return {
    liveCashflow,
    alertAcks,
    pricingConfig,
    cashflowGoalOverride,
    longMemory,
  };
}

export interface TelegramDeliveryState {
  sent: Record<string, { sentAt: string }>;
  recipientSent: Record<string, { sentAt: string }>;
}

function decodeSentMap(raw: unknown): Record<string, { sentAt: string }> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, { sentAt: string }> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const sentAt = String((v as { sentAt?: unknown })?.sentAt || "");
    if (sentAt) out[k] = { sentAt };
  }
  return out;
}

function pruneSentMap(
  map: Record<string, { sentAt: string }>,
  maxEntries: number,
): Record<string, { sentAt: string }> {
  const entries = Object.entries(map).sort((a, b) =>
    b[1].sentAt.localeCompare(a[1].sentAt),
  );
  return Object.fromEntries(entries.slice(0, maxEntries));
}

export async function fetchTelegramDeliveryStateFromFirestore(options?: {
  strict?: boolean;
}): Promise<TelegramDeliveryState> {
  const doc = await fetchFirestoreDoc(
    "ai_settings",
    "telegram_sent",
    5000,
    Boolean(options?.strict),
  );
  return {
    sent: decodeSentMap(doc?.sent),
    recipientSent: decodeSentMap(doc?.recipientSent),
  };
}

export async function fetchTelegramSentFromFirestore(): Promise<
  Record<string, { sentAt: string }>
> {
  const state = await fetchTelegramDeliveryStateFromFirestore();
  return state.sent;
}

export async function markTelegramDeliveriesInFirestore(
  deliveries: Array<{ chatId: string; key: string }>,
  globalKeysToMark: string[],
): Promise<boolean> {
  if (deliveries.length === 0 && globalKeysToMark.length === 0) return true;
  let existing: TelegramDeliveryState;
  try {
    existing = await fetchTelegramDeliveryStateFromFirestore({ strict: true });
  } catch {
    return false;
  }
  const nowIso = new Date().toISOString();
  const mergedSent = { ...existing.sent };
  const mergedRecipient = { ...existing.recipientSent };
  for (const d of deliveries) {
    mergedRecipient[`${d.chatId}|${d.key}`] = { sentAt: nowIso };
  }
  for (const k of globalKeysToMark) {
    mergedSent[k] = { sentAt: nowIso };
  }
  return patchFirestoreDoc("ai_settings", "telegram_sent", {
    sent: pruneSentMap(mergedSent, 400),
    recipientSent: pruneSentMap(mergedRecipient, 800),
    updatedAt: nowIso,
  });
}

export async function markTelegramSentInFirestore(
  keys: string[],
): Promise<boolean> {
  return markTelegramDeliveriesInFirestore([], keys);
}

export async function saveLongMemoryFactInFirestore(input: {
  text: string;
  kind?: LongMemoryFactKind;
  source?: string;
}): Promise<{
  ok: boolean;
  facts: LongMemoryFact[];
  added: LongMemoryFact | null;
  error?: string;
}> {
  const kind: LongMemoryFactKind =
    input.kind ?? (input.text.includes("=") ? "customer-alias" : "correction");
  const candidate = normalizeLongMemoryFact({
    text: input.text,
    kind,
    source: input.source || "telegram",
    confidence: 0.9,
  });
  if (!candidate) {
    return {
      ok: false,
      facts: [],
      added: null,
      error:
        "النص فارغ أو يحتوي على بيانات حساسة (مفاتيح/أرقام سرية) غير مسموح بحفظها في الذاكرة المشتركة.",
    };
  }

  let existing: LongMemoryFact[] = [];
  try {
    const doc = await fetchFirestoreDoc("ai_settings", "long_memory", 5000, true);
    existing = doc ? normalizeLongMemory(doc) : [];
  } catch (err) {
    return {
      ok: false,
      facts: [],
      added: null,
      error: `تعذر قراءة الذاكرة المشتركة من Firestore قبل التحديث (${String(err)}).`,
    };
  }

  // Deduplicate exact same (kind, text) before prepending so repeated saves refresh updatedAt instead of duplicating.
  const deduped = existing.filter(
    (f) => !(f.kind === candidate.kind && f.text === candidate.text),
  );
  const next = addLongMemoryFact(deduped, {
    text: candidate.text,
    kind: candidate.kind,
    source: candidate.source,
  });
  const ok = await patchFirestoreDoc("ai_settings", "long_memory", {
    facts: next,
    updatedAt: new Date().toISOString(),
  });
  return {
    ok,
    facts: ok ? next : existing,
    added: ok ? (next[0] ?? candidate) : null,
    ...(ok
      ? {}
      : { error: "تعذر حفظ المعلومة في Firestore — حاول مرة أخرى." }),
  };
}

export async function deleteLongMemoryFactInFirestore(
  indexOrId: string,
): Promise<{
  ok: boolean;
  facts: LongMemoryFact[];
  removed: LongMemoryFact | null;
  error?: string;
}> {
  const key = String(indexOrId || "").trim();
  if (!key) {
    return {
      ok: false,
      facts: [],
      removed: null,
      error: "حدد رقم المعلومة من /memory مثل: /forget 1",
    };
  }

  let existing: LongMemoryFact[] = [];
  try {
    const doc = await fetchFirestoreDoc("ai_settings", "long_memory", 5000, true);
    existing = doc ? normalizeLongMemory(doc) : [];
  } catch (err) {
    return {
      ok: false,
      facts: [],
      removed: null,
      error: `تعذر قراءة الذاكرة المشتركة من Firestore (${String(err)}).`,
    };
  }

  let target: LongMemoryFact | undefined;
  if (/^\d+$/.test(key)) {
    const idx = Number(key) - 1;
    if (idx >= 0 && idx < existing.length) target = existing[idx];
  } else {
    target = existing.find((f) => f.id === key);
  }
  if (!target) {
    return {
      ok: false,
      facts: existing,
      removed: null,
      error: "لم يتم العثور على معلومة بهذا الرقم في الذاكرة.",
    };
  }

  const next = deleteLongMemoryFact(existing, target.id);
  const ok = await patchFirestoreDoc("ai_settings", "long_memory", {
    facts: next,
    updatedAt: new Date().toISOString(),
  });
  return {
    ok,
    facts: ok ? next : existing,
    removed: ok ? target : null,
    ...(ok ? {} : { error: "تعذر حذف المعلومة من Firestore." }),
  };
}
