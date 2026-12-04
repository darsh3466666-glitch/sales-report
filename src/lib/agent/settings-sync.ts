import {
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  onSnapshot,
  setDoc,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AlertAckEntry,
  type AlertAckStatus,
  type AlertAcksMap,
  type CashflowGoalOverride,
  type PriceRangeConfig,
  type ProductPriceOverride,
} from "./types";
import {
  decryptHistoryText,
  encryptHistoryText,
} from "./vault-crypto";
import {
  mergeLongMemory,
  normalizeLongMemory,
  normalizeRegressionProposal,
  normalizeRegressionProposals,
  type LongMemoryFact,
  type RegressionProposal,
} from "./long-memory";

/**
 * Zero-login Firestore + localStorage sync strictly for NON-SECRET settings:
 * - ai_settings/pricing_config
 * - ai_settings/alert_acks
 * - ai_settings/cashflow_goal_override
 * - ai_settings/long_memory (ONE unified shared memory for everyone who
 *   opens the report — user decision 2026-12-04; NOT per-user. Firestore
 *   currently has no Auth, so anyone with the report link can read/write
 *   this doc, exactly like the other ai_settings/* docs.)
 */

export const AI_SETTINGS_COLLECTION = "ai_settings";

export const AI_SETTINGS_DOCS = {
  PRICING_CONFIG: "pricing_config",
  ALERT_ACKS: "alert_acks",
  CASHFLOW_GOAL_OVERRIDE: "cashflow_goal_override",
  FREELM_TUNNEL: "freellm_tunnel",
  LONG_MEMORY: "long_memory",
} as const;

const LS_PRICING_CONFIG_KEY = "gt_ai_pricing_config_v1";
const LS_ALERT_ACKS_KEY = "gt_ai_alert_acks_v1";
const LS_CASHFLOW_GOAL_KEY = "gt_ai_cashflow_goal_override_v1";
const LS_FREELM_TUNNEL_KEY = "gt_ai_freellm_tunnel_v1";
const LS_LONG_MEMORY_KEY = "gt_ai_long_memory_v1";
const LS_REGRESSION_PROPOSALS_KEY = "gt_ai_regression_proposals_v1";

const FORBIDDEN_SECRET_KEYS = new Set([
  "key_vault",
  "vault",
  "apikey",
  "api_key",
  "geminiapikey",
  "openaiapikey",
  "telegramtoken",
  "telegrambottoken",
  "telegram_bot_token",
  "bottoken",
  "secret",
  "secrets",
  "pin",
  "password",
]);

function stripSecretKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretKeysDeep(item)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) continue;
      if (v !== undefined) {
        out[k] = stripSecretKeysDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function safeReadLocal(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteLocal(key: string, value: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage quota errors
  }
}

function safeRemoveLocal(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

async function fetchSettingDocServerFirst(docId: string, timeoutMs = 4000) {
  const ref = doc(db, AI_SETTINGS_COLLECTION, docId);
  const withTimeout = <T>(promise: Promise<T>) =>
    Promise.race<T>([
      promise,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error("Firestore settings timeout")),
          timeoutMs,
        ),
      ),
    ]);

  try {
    return await withTimeout(getDocFromServer(ref));
  } catch {
    return await withTimeout(getDoc(ref));
  }
}

function toTimestamp(iso?: string): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function clampFinite(
  val: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeOverrides(raw: unknown): Record<string, ProductPriceOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, ProductPriceOverride> = {};
  for (const [productKey, entry] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const clean: ProductPriceOverride = {};
    const numKeys = [
      "minPrice",
      "maxPrice",
      "wholesaleMinPrice",
      "wholesaleMaxPrice",
      "retailMinPrice",
      "retailMaxPrice",
      "deviationPct",
    ] as const;
    for (const k of numKeys) {
      const n = Number(obj[k]);
      if (
        obj[k] !== undefined &&
        obj[k] !== null &&
        Number.isFinite(n) &&
        n >= 0
      ) {
        clean[k] = n;
      }
    }
    if (typeof obj.note === "string" && obj.note.trim()) {
      clean.note = obj.note.trim();
    }
    if (Object.keys(clean).length > 0) {
      result[productKey] = clean;
    }
  }
  return result;
}

export function normalizePricingConfig(
  raw?: Partial<PriceRangeConfig> | null,
): PriceRangeConfig {
  const src = raw ?? {};
  return {
    deviationPct: clampFinite(
      src.deviationPct,
      DEFAULT_PRICE_RANGE_CONFIG.deviationPct,
      0,
      100,
    ),
    shortWindowDays: Math.round(
      clampFinite(
        src.shortWindowDays,
        DEFAULT_PRICE_RANGE_CONFIG.shortWindowDays,
        1,
        90,
      ),
    ),
    longWindowDays: Math.round(
      clampFinite(
        src.longWindowDays,
        DEFAULT_PRICE_RANGE_CONFIG.longWindowDays,
        7,
        365,
      ),
    ),
    wholesaleThresholdKg: clampFinite(
      src.wholesaleThresholdKg,
      DEFAULT_PRICE_RANGE_CONFIG.wholesaleThresholdKg,
      1,
      100_000,
    ),
    marketShiftThresholdPct: clampFinite(
      src.marketShiftThresholdPct,
      DEFAULT_PRICE_RANGE_CONFIG.marketShiftThresholdPct,
      10,
      100,
    ),
    minLineAmount: clampFinite(
      src.minLineAmount,
      DEFAULT_PRICE_RANGE_CONFIG.minLineAmount,
      0,
      1_000_000,
    ),
    overrides: sanitizeOverrides(src.overrides),
    updatedAt: typeof src.updatedAt === "string" ? src.updatedAt : undefined,
  };
}

export function getLocalPricingConfig(): PriceRangeConfig {
  const raw = safeReadLocal(LS_PRICING_CONFIG_KEY);
  if (!raw) return { ...DEFAULT_PRICE_RANGE_CONFIG, overrides: {} };
  try {
    return normalizePricingConfig(JSON.parse(raw) as Partial<PriceRangeConfig>);
  } catch {
    return { ...DEFAULT_PRICE_RANGE_CONFIG, overrides: {} };
  }
}

export async function fetchPricingConfig(): Promise<PriceRangeConfig> {
  const local = getLocalPricingConfig();
  if (typeof window === "undefined") return local;
  try {
    const snap = await fetchSettingDocServerFirst(
      AI_SETTINGS_DOCS.PRICING_CONFIG,
    );
    if (snap.exists()) {
      const remote = normalizePricingConfig(
        snap.data() as Partial<PriceRangeConfig>,
      );
      if (toTimestamp(remote.updatedAt) >= toTimestamp(local.updatedAt)) {
        safeWriteLocal(LS_PRICING_CONFIG_KEY, JSON.stringify(remote));
        return remote;
      }
    }
  } catch (err) {
    console.warn("Could not fetch ai_settings/pricing_config:", err);
  }
  return local;
}

export async function savePricingConfig(
  patch: Partial<PriceRangeConfig>,
): Promise<PriceRangeConfig> {
  const current = getLocalPricingConfig();
  const merged = normalizePricingConfig({
    ...current,
    ...patch,
    overrides:
      patch.overrides !== undefined ? patch.overrides : current.overrides,
    updatedAt: new Date().toISOString(),
  });
  const cleanPayload = stripSecretKeysDeep(merged);
  safeWriteLocal(LS_PRICING_CONFIG_KEY, JSON.stringify(cleanPayload));

  if (typeof window !== "undefined") {
    try {
      const ref = doc(
        db,
        AI_SETTINGS_COLLECTION,
        AI_SETTINGS_DOCS.PRICING_CONFIG,
      );
      await Promise.race([
        setDoc(ref, cleanPayload),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore save timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not sync ai_settings/pricing_config:", err);
    }
  }

  return cleanPayload;
}

export function subscribePricingConfig(
  cb: (config: PriceRangeConfig) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.PRICING_CONFIG);
  const unsubSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const remote = normalizePricingConfig(
        snap.data() as Partial<PriceRangeConfig>,
      );
      const local = getLocalPricingConfig();
      if (toTimestamp(remote.updatedAt) >= toTimestamp(local.updatedAt)) {
        safeWriteLocal(LS_PRICING_CONFIG_KEY, JSON.stringify(remote));
        cb(remote);
      }
    },
    (err) => {
      console.warn("pricing_config listener warning:", err);
    },
  );

  const onStorage = (e: StorageEvent) => {
    if (e.key === LS_PRICING_CONFIG_KEY) {
      cb(getLocalPricingConfig());
    }
  };
  window.addEventListener("storage", onStorage);

  return () => {
    unsubSnapshot();
    window.removeEventListener("storage", onStorage);
  };
}

function sanitizeAlertAcks(raw: unknown): AlertAcksMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const nowMs = Date.now();
  const result: AlertAcksMap = {};
  for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const status: AlertAckStatus =
      obj.status === "snoozed" || obj.status === "resolved"
        ? obj.status
        : "acknowledged";
    const expiresAt =
      typeof obj.expiresAt === "string" ? obj.expiresAt : undefined;
    if (status === "snoozed" && expiresAt && toTimestamp(expiresAt) <= nowMs) {
      continue;
    }
    const cleanEntry: AlertAckEntry = {
      ackAt:
        typeof obj.ackAt === "string" ? obj.ackAt : new Date().toISOString(),
      status,
    };
    if (typeof obj.note === "string" && obj.note.trim()) {
      cleanEntry.note = obj.note.trim();
    }
    if (expiresAt) {
      cleanEntry.expiresAt = expiresAt;
    }
    result[id] = cleanEntry;
  }
  return result;
}

function mergeAlertAcks(a: AlertAcksMap, b: AlertAcksMap): AlertAcksMap {
  const merged: AlertAcksMap = { ...a };
  for (const [id, entry] of Object.entries(b)) {
    const existing = merged[id];
    if (!existing || toTimestamp(entry.ackAt) >= toTimestamp(existing.ackAt)) {
      merged[id] = entry;
    }
  }
  return merged;
}

export function getLocalAlertAcks(): AlertAcksMap {
  const raw = safeReadLocal(LS_ALERT_ACKS_KEY);
  if (!raw) return {};
  try {
    return sanitizeAlertAcks(JSON.parse(raw));
  } catch {
    return {};
  }
}

export async function fetchAlertAcks(): Promise<AlertAcksMap> {
  const local = getLocalAlertAcks();
  if (typeof window === "undefined") return local;
  try {
    const snap = await fetchSettingDocServerFirst(AI_SETTINGS_DOCS.ALERT_ACKS);
    if (snap.exists()) {
      const data = snap.data() as { acks?: unknown; updatedAt?: string };
      const remote = sanitizeAlertAcks(data?.acks);
      const merged = mergeAlertAcks(local, remote);
      safeWriteLocal(LS_ALERT_ACKS_KEY, JSON.stringify(merged));
      return merged;
    }
  } catch (err) {
    console.warn("Could not fetch ai_settings/alert_acks:", err);
  }
  return local;
}

export async function saveAlertAcks(acks: AlertAcksMap): Promise<AlertAcksMap> {
  const cleanAcks = sanitizeAlertAcks(stripSecretKeysDeep(acks));
  safeWriteLocal(LS_ALERT_ACKS_KEY, JSON.stringify(cleanAcks));

  if (typeof window !== "undefined") {
    try {
      const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.ALERT_ACKS);
      await Promise.race([
        setDoc(ref, {
          acks: cleanAcks,
          updatedAt: new Date().toISOString(),
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore save timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not sync ai_settings/alert_acks:", err);
    }
  }

  return cleanAcks;
}

export async function acknowledgeAlert(
  alertId: string,
  status: AlertAckStatus = "acknowledged",
  note?: string,
  snoozeHours = 24,
): Promise<AlertAcksMap> {
  const current = getLocalAlertAcks();
  const now = new Date();
  const entry: AlertAckEntry = {
    ackAt: now.toISOString(),
    status,
    ...(note && note.trim() ? { note: note.trim() } : {}),
    ...(status === "snoozed"
      ? {
          expiresAt: new Date(
            now.getTime() + Math.max(1, snoozeHours) * 3_600_000,
          ).toISOString(),
        }
      : {}),
  };
  return saveAlertAcks({
    ...current,
    [alertId]: entry,
  });
}

export async function unacknowledgeAlert(
  alertId: string,
): Promise<AlertAcksMap> {
  const current = getLocalAlertAcks();
  if (!(alertId in current)) return current;
  const next = { ...current };
  delete next[alertId];
  return saveAlertAcks(next);
}

export function subscribeAlertAcks(
  cb: (acks: AlertAcksMap) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.ALERT_ACKS);
  const unsubSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() as { acks?: unknown };
      const remote = sanitizeAlertAcks(data?.acks);
      safeWriteLocal(LS_ALERT_ACKS_KEY, JSON.stringify(remote));
      cb(remote);
    },
    (err) => {
      console.warn("alert_acks listener warning:", err);
    },
  );

  const onStorage = (e: StorageEvent) => {
    if (e.key === LS_ALERT_ACKS_KEY) {
      cb(getLocalAlertAcks());
    }
  };
  window.addEventListener("storage", onStorage);

  return () => {
    unsubSnapshot();
    window.removeEventListener("storage", onStorage);
  };
}

function normalizeGoalOverride(raw: unknown): CashflowGoalOverride | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const weeklyGoal = Number(obj.weeklyGoal);
  if (!Number.isFinite(weeklyGoal) || weeklyGoal <= 0) return null;
  return {
    weeklyGoal,
    updatedAt:
      typeof obj.updatedAt === "string"
        ? obj.updatedAt
        : new Date().toISOString(),
    ...(typeof obj.reason === "string" && obj.reason.trim()
      ? { reason: obj.reason.trim() }
      : {}),
  };
}

export function getLocalCashflowGoalOverride(): CashflowGoalOverride | null {
  const raw = safeReadLocal(LS_CASHFLOW_GOAL_KEY);
  if (!raw) return null;
  try {
    return normalizeGoalOverride(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function fetchCashflowGoalOverride(): Promise<CashflowGoalOverride | null> {
  const local = getLocalCashflowGoalOverride();
  if (typeof window === "undefined") return local;
  try {
    const snap = await fetchSettingDocServerFirst(
      AI_SETTINGS_DOCS.CASHFLOW_GOAL_OVERRIDE,
    );
    if (snap.exists()) {
      const remote = normalizeGoalOverride(snap.data());
      if (
        remote &&
        toTimestamp(remote.updatedAt) >= toTimestamp(local?.updatedAt)
      ) {
        safeWriteLocal(LS_CASHFLOW_GOAL_KEY, JSON.stringify(remote));
        return remote;
      }
      if (!remote && !local) return null;
    }
  } catch (err) {
    console.warn("Could not fetch ai_settings/cashflow_goal_override:", err);
  }
  return local;
}

export async function saveCashflowGoalOverride(
  weeklyGoal: number,
  reason?: string,
): Promise<CashflowGoalOverride> {
  if (!Number.isFinite(weeklyGoal) || weeklyGoal <= 0) {
    throw new Error("قيمة مستهدف التحصيل الأسبوعي يجب أن تكون رقماً موجباً.");
  }
  const payload = stripSecretKeysDeep<CashflowGoalOverride>({
    weeklyGoal: Math.round(weeklyGoal),
    updatedAt: new Date().toISOString(),
    ...(reason && reason.trim() ? { reason: reason.trim() } : {}),
  });
  safeWriteLocal(LS_CASHFLOW_GOAL_KEY, JSON.stringify(payload));

  if (typeof window !== "undefined") {
    try {
      const ref = doc(
        db,
        AI_SETTINGS_COLLECTION,
        AI_SETTINGS_DOCS.CASHFLOW_GOAL_OVERRIDE,
      );
      await Promise.race([
        setDoc(ref, payload),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore save timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not sync ai_settings/cashflow_goal_override:", err);
    }
  }

  return payload;
}

export async function clearCashflowGoalOverride(): Promise<void> {
  safeRemoveLocal(LS_CASHFLOW_GOAL_KEY);
  if (typeof window !== "undefined") {
    try {
      const ref = doc(
        db,
        AI_SETTINGS_COLLECTION,
        AI_SETTINGS_DOCS.CASHFLOW_GOAL_OVERRIDE,
      );
      await Promise.race([
        deleteDoc(ref),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore delete timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not clear ai_settings/cashflow_goal_override:", err);
    }
  }
}

export function subscribeCashflowGoalOverride(
  cb: (goal: CashflowGoalOverride | null) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ref = doc(
    db,
    AI_SETTINGS_COLLECTION,
    AI_SETTINGS_DOCS.CASHFLOW_GOAL_OVERRIDE,
  );
  const unsubSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        safeRemoveLocal(LS_CASHFLOW_GOAL_KEY);
        cb(null);
        return;
      }
      const remote = normalizeGoalOverride(snap.data());
      if (remote) {
        safeWriteLocal(LS_CASHFLOW_GOAL_KEY, JSON.stringify(remote));
      }
      cb(remote);
    },
    (err) => {
      console.warn("cashflow_goal_override listener warning:", err);
    },
  );

  const onStorage = (e: StorageEvent) => {
    if (e.key === LS_CASHFLOW_GOAL_KEY) {
      cb(getLocalCashflowGoalOverride());
    }
  };
  window.addEventListener("storage", onStorage);

  return () => {
    unsubSnapshot();
    window.removeEventListener("storage", onStorage);
  };
}

// ---- Unified shared long-term memory (ai_settings/long_memory) ----
// Local cache is ENCRYPTED with the same device-bound history crypto
// (vault-crypto.ts) so casual inspection of localStorage cannot read the
// facts; the shared Firestore doc itself stores the normalized facts as
// plain JSON, like every other ai_settings/* doc (facts must never
// contain secrets — normalizeLongMemory drops secret-shaped text).
// Merge rule: per-fact last-write-wins by updatedAt (mergeLongMemory),
// so two devices adding different facts do not wipe each other out.

export function getLocalLongMemorySync(): LongMemoryFact[] {
  const raw = safeReadLocal(LS_LONG_MEMORY_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    // Encrypted envelope needs async decryption; sync callers get the
    // plaintext fallback only (empty until hydrated by loadLocalLongMemory).
    if (parsed && typeof parsed === "object" && (parsed as any).enc === 1) {
      return [];
    }
    return normalizeLongMemory(parsed);
  } catch {
    return [];
  }
}

export async function loadLocalLongMemory(): Promise<LongMemoryFact[]> {
  const raw = safeReadLocal(LS_LONG_MEMORY_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && (parsed as any).enc === 1) {
      const decrypted = await decryptHistoryText(String((parsed as any).data || ""));
      if (!decrypted) return [];
      return normalizeLongMemory(JSON.parse(decrypted));
    }
    return normalizeLongMemory(parsed);
  } catch {
    return [];
  }
}

async function saveLocalLongMemory(facts: LongMemoryFact[]): Promise<void> {
  const payload = JSON.stringify(normalizeLongMemory(facts));
  try {
    const encrypted = await encryptHistoryText(payload);
    if (encrypted) {
      safeWriteLocal(
        LS_LONG_MEMORY_KEY,
        JSON.stringify({ enc: 1, data: encrypted }),
      );
      return;
    }
  } catch {
    // fall through to plaintext fallback (same as chat history save)
  }
  safeWriteLocal(LS_LONG_MEMORY_KEY, payload);
}

export async function fetchLongMemory(): Promise<LongMemoryFact[]> {
  const local = await loadLocalLongMemory();
  if (typeof window === "undefined") return local;
  try {
    const snap = await fetchSettingDocServerFirst(AI_SETTINGS_DOCS.LONG_MEMORY);
    if (snap.exists()) {
      const remote = normalizeLongMemory(snap.data());
      const merged = mergeLongMemory(local, remote);
      if (JSON.stringify(merged) !== JSON.stringify(local)) {
        await saveLocalLongMemory(merged);
      }
      return merged;
    }
  } catch (err) {
    console.warn("Could not fetch ai_settings/long_memory:", err);
  }
  return local;
}

export async function saveLongMemory(
  facts: LongMemoryFact[],
): Promise<LongMemoryFact[]> {
  const normalized = normalizeLongMemory(facts);
  await saveLocalLongMemory(normalized);
  if (typeof window !== "undefined") {
    try {
      const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.LONG_MEMORY);
      await Promise.race([
        setDoc(ref, {
          facts: stripSecretKeysDeep(normalized),
          updatedAt: new Date().toISOString(),
        }),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Firestore save timeout")), 4000),
        ),
      ]);
    } catch (err) {
      console.warn("Could not sync ai_settings/long_memory:", err);
    }
  }
  return normalized;
}

export function subscribeLongMemory(
  cb: (facts: LongMemoryFact[]) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.LONG_MEMORY);
  const unsubSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        cb([]);
        return;
      }
      void (async () => {
        const local = await loadLocalLongMemory();
        const merged = mergeLongMemory(local, normalizeLongMemory(snap.data()));
        await saveLocalLongMemory(merged);
        cb(merged);
      })();
    },
    (err) => {
      console.warn("long_memory listener warning:", err);
    },
  );

  const onStorage = (e: StorageEvent) => {
    if (e.key === LS_LONG_MEMORY_KEY) {
      void loadLocalLongMemory().then(cb);
    }
  };
  window.addEventListener("storage", onStorage);

  return () => {
    unsubSnapshot();
    window.removeEventListener("storage", onStorage);
  };
}

// ---- Regression-test proposals (LOCAL ONLY — never synced, never auto-edits test files) ----

export function getLocalRegressionProposals(): RegressionProposal[] {
  const raw = safeReadLocal(LS_REGRESSION_PROPOSALS_KEY);
  if (!raw) return [];
  try {
    return normalizeRegressionProposals(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function logRegressionProposal(
  question: string,
  correction: string,
): RegressionProposal[] {
  const proposal = normalizeRegressionProposal({
    question,
    correction,
    ts: new Date().toISOString(),
  });
  if (!proposal) return getLocalRegressionProposals();
  const next = [proposal, ...getLocalRegressionProposals()].slice(0, 50);
  safeWriteLocal(LS_REGRESSION_PROPOSALS_KEY, JSON.stringify(next));
  return next;
}

export function clearRegressionProposals(): void {
  safeRemoveLocal(LS_REGRESSION_PROPOSALS_KEY);
}

export interface FreellmTunnelInfo {
  url: string;
  updatedAt: string;
  source?: string;
}

function normalizeTunnelInfo(raw: unknown): FreellmTunnelInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const url = String(obj.url ?? "").trim().replace(/\/+$/, "");
  if (!url.startsWith("https://")) return null;
  return {
    url,
    updatedAt: String(obj.updatedAt ?? ""),
    source: typeof obj.source === "string" ? obj.source : undefined,
  };
}

export function getLocalFreellmTunnelUrl(): FreellmTunnelInfo | null {
  const raw = safeReadLocal(LS_FREELM_TUNNEL_KEY);
  if (!raw) return null;
  try {
    return normalizeTunnelInfo(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function fetchFreellmTunnelUrl(): Promise<FreellmTunnelInfo | null> {
  const local = getLocalFreellmTunnelUrl();
  if (typeof window === "undefined") return local;
  try {
    const snap = await fetchSettingDocServerFirst(
      AI_SETTINGS_DOCS.FREELM_TUNNEL,
      3000,
    );
    if (!snap.exists()) return local;
    const remote = normalizeTunnelInfo(snap.data());
    if (remote) {
      safeWriteLocal(LS_FREELM_TUNNEL_KEY, JSON.stringify(remote));
      return remote;
    }
  } catch {
    // ignore transient offline/Firestore errors
  }
  return local;
}

export function subscribeFreellmTunnelUrl(
  cb: (info: FreellmTunnelInfo | null) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const ref = doc(db, AI_SETTINGS_COLLECTION, AI_SETTINGS_DOCS.FREELM_TUNNEL);
  const unsubSnapshot = onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        cb(getLocalFreellmTunnelUrl());
        return;
      }
      const remote = normalizeTunnelInfo(snap.data());
      if (remote) {
        safeWriteLocal(LS_FREELM_TUNNEL_KEY, JSON.stringify(remote));
        cb(remote);
      }
    },
    (err) => {
      console.warn("freellm_tunnel listener warning:", err);
    },
  );
  return () => unsubSnapshot();
}
