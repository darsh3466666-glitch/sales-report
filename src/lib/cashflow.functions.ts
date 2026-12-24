import { normalizeArabicName } from "./report-helpers";
import {
  cleanCustomerMatchingName,
  isCashNorm,
  resolveTreasuryCustomerAlias,
  scoreTreasuryMatch,
  treasuryEvidenceScore,
} from "./treasury-matching";
import { get, set, keys } from "idb-keyval";
import { fetchStaticJson } from "./static-json";
import { collection, doc, getDocs, setDoc, getDoc, getDocFromServer } from "firebase/firestore";
import { db } from "./firebase";
import {
  fetchCashflowGoalOverride,
  getLocalCashflowGoalOverride,
  saveCashflowGoalOverride,
} from "./agent/settings-sync";
import type { CashflowGoalOverride } from "./agent/types";

export interface ArchivedCashFlowWeek {
  id: string;
  weekLabel: string;
  startDate: string;
  endDate: string;
  archivedAt: string;
  weeklyGoal: number;
  totalExpected: number;
  totalCollected: number;
  collectedFromSheet: number;
  collectedFromTreasury: number;
  collectedCash?: number;
  collectedBank?: number;
  collectionRate: number;
  remainingToTarget: number;
  customerCount: number;
  overdueCount: number;
  customers: CashFlowCustomer[];
}

export interface TreasuryIncomingTx {
  amount: number;
  description: string;
  type: string;
  date?: string;
  receipt?: string;
  matchedCustomer?: string;
  /**
   * Flexible-matching metadata (added with the flexible matcher).
   * matchConfidence: best name-match score (0-100) for the assigned customer.
   * matchSource: "exact" (>=85), "flexible" (partial/fuzzy rules), "evidence" (tie broken
   *   by amount/due-date evidence), "cash" (generic cash customer).
   * suggestedCustomer: set on UNMATCHED transactions when a single best candidate
   *   exists but confidence is still too low to auto-assign — a suggestion for a
   *   human to confirm, never a silent assignment.
   */
  matchConfidence?: number;
  matchSource?: string;
  suggestedCustomer?: string;
}

export interface CashFlowCustomer {
  index: number;
  customerName: string;
  normalizedName: string;
  currentBalance: number;
  expectedAmount: number;
  collectedFromSheet: number;
  collectedFromTreasury: number;
  totalCollected: number;
  dueDate: string;
  rate: number;
  status: "مكتمل" | "جزئي" | "لم يسدد" | "لا يوجد استحقاق";
  remaining: number;
  notes: string;
  isPinned?: boolean;
  treasuryTransactions?: TreasuryIncomingTx[];
  isExtraCollector?: boolean;
  isUnexpectedInflow?: boolean;
}

export interface CashFlowComparisonMetrics {
  title: string;
  target: number;
  collected: number;
  remainingToTarget: number;
  achievementRate: number;
  overdueCount: number;
  expected?: number;
  remainingExpected?: number;
  collectionRate?: number;
}

export interface CashFlowWeeklyComparison {
  hasGenuinePreviousSnapshot?: boolean;
  lastWeek: CashFlowComparisonMetrics;
  currentWeek: CashFlowComparisonMetrics;
  growthRate: number;
}

export interface MasterCustomerItem {
  customerName: string;
  currentBalance: number;
  dueDate: string;
  notes: string;
}

export interface CashFlowSummary {
  reportDate: string;
  weekStart: string;
  weekEnd: string;
  weekLabel: string;
  weeklyGoal: number;
  totalExpected: number;
  totalCollected: number;
  collectedFromSheet: number;
  collectedFromTreasury: number;
  collectedCash: number;
  collectedBank: number;
  collectionRate: number;
  remainingToTarget: number;
  customerCount: number;
  overdueCount: number;
  customers: CashFlowCustomer[];
  unmatchedTreasuryTx: TreasuryIncomingTx[];
  weeklyTreasuryTransactions?: TreasuryIncomingTx[];
  comparison?: CashFlowWeeklyComparison;
  masterCustomerNames?: string[];
  masterCustomers?: MasterCustomerItem[];
}

export interface CashFlowConfig {
  weeklyGoal: number;
  fixedAmounts: Record<string, number>;
  notes: Record<string, string>;
  customExpected?: Record<string, number>;
  pinnedCustomers?: Record<string, boolean>;
  previousWeek?: Partial<CashFlowComparisonMetrics> | null;
  updatedAt?: string;
}

const LOCAL_STORAGE_KEY = "cashflow_user_overrides_v1";

const ARABIC_MONTH_NAMES = [
  "يناير", "فبراير", "مارس", "أبريل", "مايو", "يونيو",
  "يوليو", "أغسطس", "سبتمبر", "أكتوبر", "نوفمبر", "ديسمبر"
];

/**
 * Returns true only when static rawData belongs to the active cycle window
 * (prevents stale prior-week collectedFromSheet values from leaking after End Week).
 */
export function isRawDataMatchingCycle(
  rawData: { weekStart?: string; weekEnd?: string } | null | undefined,
  weekStart: string,
  weekEnd: string
): boolean {
  if (!rawData?.weekStart || !rawData?.weekEnd) return true;
  return rawData.weekStart === weekStart && rawData.weekEnd === weekEnd;
}

/**
 * Formats an Arabic Wednesday-to-Tuesday cycle label from Dates or YYYY-MM-DD strings.
 */
export function formatCashFlowWeekLabel(
  startInput: Date | string,
  endInput: Date | string
): string {
  const startDate =
    typeof startInput === "string"
      ? new Date(`${startInput.slice(0, 10)}T12:00:00`)
      : new Date(startInput);
  const endDate =
    typeof endInput === "string"
      ? new Date(`${endInput.slice(0, 10)}T12:00:00`)
      : new Date(endInput);
  const startStr = `${startDate.getDate()} ${ARABIC_MONTH_NAMES[startDate.getMonth()]}`;
  const endStr = `${endDate.getDate()} ${ARABIC_MONTH_NAMES[endDate.getMonth()]} ${endDate.getFullYear()}`;
  return `دورة الأسبوع: من الأربعاء (${startStr}) إلى الثلاثاء (${endStr})`;
}

/**
 * Calculates Wednesday to Tuesday week window for any given reference date.
 */
export function getCurrentCashFlowWeekWindow(refDate: Date | string = new Date()): {
  weekStart: string;
  weekEnd: string;
  weekLabel: string;
} {
  const d = typeof refDate === "string" ? new Date(refDate) : new Date(refDate);
  const day = d.getDay(); // 0: Sun, 1: Mon, 2: Tue, 3: Wed, 4: Thu, 5: Fri, 6: Sat

  let daysToWed = 0;
  if (day >= 3) {
    // Wed (3), Thu (4), Fri (5), Sat (6) -> started this week's Wednesday
    daysToWed = day - 3;
  } else {
    // Sun (0), Mon (1), Tue (2) -> started previous Wednesday (No automatic 7 PM shift - manual button only)
    daysToWed = day + 4;
  }

  const startDate = new Date(d);
  startDate.setDate(d.getDate() - daysToWed);
  startDate.setHours(0, 0, 0, 0);

  const endDate = new Date(startDate);
  endDate.setDate(startDate.getDate() + 6); // ends following Tuesday
  endDate.setHours(23, 59, 59, 999);

  const fmt = (date: Date) => {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const dayNum = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${dayNum}`;
  };

  return {
    weekStart: fmt(startDate),
    weekEnd: fmt(endDate),
    weekLabel: formatCashFlowWeekLabel(startDate, endDate),
  };
}

// Pure treasury name-matching functions live in ./treasury-matching.ts
// (dependency-free extraction of the flexible-matching fix, commit 48cd13a)
// so the agent can reuse the exact same scoring without firebase/zod/xlsx.
export {
  cleanCustomerMatchingName,
  expandFusedTokens,
  isCashNorm,
  matchTreasuryDescriptionToCustomer,
  resolveTreasuryCustomerAlias,
  scoreTreasuryMatch,
  splitFusedToken,
  TREASURY_CUSTOMER_ALIASES,
  treasuryEvidenceScore,
} from "./treasury-matching";

/**
 * Fetch incoming transactions from live Treasury Dashboard.
 */
export async function fetchLiveTreasuryIncoming(): Promise<TreasuryIncomingTx[]> {
  try {
    const res = await fetch(
      `https://cowshedelnour-glitch.github.io/treasury-dashboard/data.json?t=${Date.now()}`,
      { cache: "no-store", signal: AbortSignal.timeout(3000) }
    );
    if (!res.ok) return [];
    const data = await res.json();
    const reportDate = String(data?.reportDate || "").trim();
    if (data?.transactions?.incoming && Array.isArray(data.transactions.incoming)) {
      return data.transactions.incoming.map((tx: any, idx: number) => ({
        amount: Number(tx.amount) || 0,
        description: String(tx.description || ""),
        type: String(tx.type || ""),
        date: String(tx.date || reportDate || ""),
        receipt: String(tx.receipt || tx.id || `live_${reportDate || "tx"}_${idx}`),
      }));
    }
    return [];
  } catch (err) {
    console.warn("Could not fetch live treasury feed:", err);
    return [];
  }
}

export interface CashFlowEditMeta {
  deviceId: string;
  deviceLabel: string;
  action: string;
  detail?: string;
  at: string;
}

export interface UserOverrides {
  fixedAmounts: Record<string, number>;
  fixedCycleIds?: Record<string, string>;
  notes: Record<string, string>;
  pinnedStatus: Record<string, boolean>;
  deletedCustomers?: string[];
  deletedCycleIds?: Record<string, string>;
  addedCustomers?: CashFlowCustomer[];
  updatedAt?: string;
  itemTimestamps?: Record<string, number>;
  deletedTimestamps?: Record<string, number>;
  addedTimestamps?: Record<string, number>;
  lastEdit?: CashFlowEditMeta | null;
}

export interface ActiveCashFlowCycleState {
  cycleId: string;
  weekStart: string;
  weekEnd: string;
  weekLabel: string;
  weeklyGoal: number;
  customers: CashFlowCustomer[];
  archivedTxSignatures?: string[];
  weeklyTreasuryTransactions?: TreasuryIncomingTx[];
  updatedAt: string;
  source?: string;
  lastEdit?: CashFlowEditMeta | null;
}

export const ACTIVE_CYCLE_STORAGE_KEY = "cashflow_active_cycle_state_v12";
export const DIRTY_OVERRIDES_STORAGE_KEY = "cashflow_dirty_overrides_v1";
const DEVICE_ID_STORAGE_KEY = "cashflow_device_id_v1";
const DISMISSED_EDIT_AT_STORAGE_KEY = "cashflow_dismissed_remote_edit_at_v1";
export const FIRESTORE_CF_COLLECTION = "cashflow_settings";
export const FIRESTORE_CF_CYCLE_DOC = "active_cycle";
export const FIRESTORE_CF_OVERRIDES_DOC = "user_overrides";

export type CloudSyncStatus = "idle" | "syncing" | "synced" | "error";

let currentCloudSyncStatus: CloudSyncStatus = "idle";
const syncStatusListeners = new Set<(status: CloudSyncStatus) => void>();
let pendingCycleWrites = 0;
let pendingOverrideWrites = 0;
let overridesWriteChain: Promise<void> = Promise.resolve();
let cycleWriteChain: Promise<void> = Promise.resolve();

function hasDirtyLocalOverrides(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(DIRTY_OVERRIDES_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function setDirtyLocalOverrides(dirty: boolean) {
  if (typeof window === "undefined") return;
  try {
    if (dirty) localStorage.setItem(DIRTY_OVERRIDES_STORAGE_KEY, "1");
    else localStorage.removeItem(DIRTY_OVERRIDES_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function getClientDeviceInfo(): { deviceId: string; deviceLabel: string } {
  if (typeof window === "undefined") {
    return { deviceId: "local_watcher", deviceLabel: "المزامنة التلقائية" };
  }
  let deviceId = "";
  try {
    deviceId = localStorage.getItem(DEVICE_ID_STORAGE_KEY) || "";
    if (!deviceId) {
      deviceId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, deviceId);
    }
  } catch {
    deviceId = "browser_session";
  }

  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  let deviceLabel = "جهاز آخر (كمبيوتر)";
  if (/iPhone|iPad|iPod/i.test(ua)) deviceLabel = "موبايل (آيفون)";
  else if (/Android/i.test(ua)) deviceLabel = "موبايل (أندرويد)";
  else if (/Mobile/i.test(ua)) deviceLabel = "موبايل";

  return { deviceId, deviceLabel };
}

export function buildClientEditMeta(action: string, detail?: string): CashFlowEditMeta {
  const { deviceId, deviceLabel } = getClientDeviceInfo();
  return {
    deviceId,
    deviceLabel,
    action,
    ...(detail ? { detail } : {}),
    at: new Date().toISOString(),
  };
}

export function isForeignEditMeta(meta?: CashFlowEditMeta | null): meta is CashFlowEditMeta {
  if (!meta || !meta.deviceId || !meta.at) return false;
  if (meta.deviceId === "local_watcher") return false;
  const { deviceId } = getClientDeviceInfo();
  return meta.deviceId !== deviceId;
}

export function getDismissedRemoteEditAt(): string {
  if (typeof window === "undefined") return "";
  try {
    return localStorage.getItem(DISMISSED_EDIT_AT_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function dismissRemoteEditAlert(at: string): void {
  if (typeof window === "undefined" || !at) return;
  try {
    localStorage.setItem(DISMISSED_EDIT_AT_STORAGE_KEY, at);
  } catch {
    // ignore storage errors
  }
}

function emitCloudSyncStatus(next: CloudSyncStatus) {
  currentCloudSyncStatus = next;
  syncStatusListeners.forEach((cb) => {
    try {
      cb(next);
    } catch {
      // ignore listener errors
    }
  });
}

export function subscribeCloudSyncStatus(cb: (status: CloudSyncStatus) => void): () => void {
  syncStatusListeners.add(cb);
  cb(currentCloudSyncStatus);
  return () => {
    syncStatusListeners.delete(cb);
  };
}

export function hasPendingLocalCycleWrite(): boolean {
  return pendingCycleWrites > 0 || pendingOverrideWrites > 0;
}

async function fetchDocServerFirst(docRef: any, timeoutMs = 8000) {
  const withTimeout = <T>(p: Promise<T>) =>
    Promise.race<T>([
      p,
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error("Firestore timeout")), timeoutMs)
      ),
    ]);

  try {
    return await withTimeout(getDocFromServer(docRef));
  } catch {
    return await withTimeout(getDoc(docRef));
  }
}

/**
 * Fetch remote active cycle state directly from Firestore server (bypassing stale local SDK cache).
 * Enables 100% real-time synchronization across Mobile, PC, and Incognito browsers.
 */
export async function fetchRemoteCycleState(): Promise<ActiveCashFlowCycleState | null> {
  try {
    const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_CYCLE_DOC);
    const snap = await fetchDocServerFirst(docRef, 8000);
    if (snap && snap.exists()) {
      const data = snap.data() as ActiveCashFlowCycleState;
      if (data && data.cycleId && Array.isArray(data.customers) && data.customers.length > 0) {
        return data;
      }
    }
    return null;
  } catch (e) {
    console.warn("Could not fetch remote cycle state from Firestore:", e);
    return null;
  }
}

/**
 * Save active cycle state to Firestore cloud database sequentially so all devices stay identical.
 */
export async function saveRemoteCycleState(state: ActiveCashFlowCycleState): Promise<void> {
  if (!state) return;
  pendingCycleWrites++;
  emitCloudSyncStatus("syncing");
  const runWrite = async () => {
    try {
      const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_CYCLE_DOC);
      const cleanState = JSON.parse(JSON.stringify(state));
      await Promise.race([
        setDoc(docRef, cleanState),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Firestore save timeout")), 8000)),
      ]);
      pendingCycleWrites = Math.max(0, pendingCycleWrites - 1);
      if (!hasPendingLocalCycleWrite()) emitCloudSyncStatus("synced");
    } catch (e) {
      pendingCycleWrites = Math.max(0, pendingCycleWrites - 1);
      emitCloudSyncStatus("error");
      console.warn("Could not save remote cycle state to Firestore:", e);
    }
  };
  cycleWriteChain = cycleWriteChain.then(runWrite, runWrite);
  return cycleWriteChain;
}

/**
 * Fetch remote user overrides directly from Firestore server (bypassing stale local SDK cache).
 */
export async function fetchRemoteUserOverrides(): Promise<UserOverrides | null> {
  try {
    const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_OVERRIDES_DOC);
    const snap = await fetchDocServerFirst(docRef, 8000);
    if (snap && snap.exists()) {
      return snap.data() as UserOverrides;
    }
    return null;
  } catch (e) {
    console.warn("Could not fetch remote overrides from Firestore:", e);
    return null;
  }
}

/**
 * Save user overrides to Firestore cloud database sequentially so notes and expected amounts stay in sync.
 */
export async function saveRemoteUserOverrides(overrides: UserOverrides): Promise<void> {
  if (!overrides) return;
  pendingOverrideWrites++;
  emitCloudSyncStatus("syncing");
  const runWrite = async () => {
    try {
      const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_OVERRIDES_DOC);
      const cleanOverrides = JSON.parse(JSON.stringify(overrides));
      await Promise.race([
        setDoc(docRef, cleanOverrides),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Firestore save timeout")), 8000)),
      ]);
      setDirtyLocalOverrides(false);
      pendingOverrideWrites = Math.max(0, pendingOverrideWrites - 1);
      if (!hasPendingLocalCycleWrite()) emitCloudSyncStatus("synced");
    } catch (e) {
      setDirtyLocalOverrides(true);
      pendingOverrideWrites = Math.max(0, pendingOverrideWrites - 1);
      emitCloudSyncStatus("error");
      console.warn("Could not save remote overrides to Firestore:", e);
    }
  };
  overridesWriteChain = overridesWriteChain.then(runWrite, runWrite);
  return overridesWriteChain;
}

export const FIRESTORE_CF_PREV_WEEK_DOC = "previous_week";

/**
 * Fetch remote previous week comparison metrics directly from Firestore server.
 */
export async function fetchRemotePreviousWeek(): Promise<CashFlowComparisonMetrics | null> {
  try {
    const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_PREV_WEEK_DOC);
    const snap = await fetchDocServerFirst(docRef, 8000);
    if (snap && snap.exists()) {
      return snap.data() as CashFlowComparisonMetrics;
    }
    return null;
  } catch (e) {
    console.warn("Could not fetch remote previous week from Firestore:", e);
    return null;
  }
}

/**
 * Save previous week comparison metrics to Firestore so all devices stay in sync.
 */
export async function saveRemotePreviousWeek(metrics: CashFlowComparisonMetrics): Promise<void> {
  if (!metrics) return;
  try {
    const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_PREV_WEEK_DOC);
    const cleanData = JSON.parse(JSON.stringify(metrics));
    await Promise.race([
      setDoc(docRef, cleanData, { merge: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Firestore save timeout")), 3000)),
    ]);
  } catch (e) {
    console.warn("Could not save remote previous week to Firestore:", e);
  }
}

export function getActiveCycleState(): ActiveCashFlowCycleState | null {
  if (typeof window === "undefined") return null;
  try {
    // Purge old cached state versions to enforce clean bank vs cash transaction breakdown and restore all weekly customers
    localStorage.removeItem("cashflow_active_cycle_state_v11");
    localStorage.removeItem("cashflow_active_cycle_state_v10");
    localStorage.removeItem("cashflow_active_cycle_state_v9");
    localStorage.removeItem("cashflow_active_cycle_state_v8");
    localStorage.removeItem("cashflow_active_cycle_state_v7");
    localStorage.removeItem("cashflow_active_cycle_state_v6");
    localStorage.removeItem("cashflow_active_cycle_state_v5");
    localStorage.removeItem("cashflow_active_cycle_state_v4");
    localStorage.removeItem("cashflow_active_cycle_state_v3");
    localStorage.removeItem("cashflow_active_cycle_state_v2");
    localStorage.removeItem("cashflow_active_cycle_state_v1");
    localStorage.removeItem("cashflow_active_cycle_state");

    const raw = localStorage.getItem(ACTIVE_CYCLE_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    console.error("Failed to read active cycle state:", e);
    return null;
  }
}

export function saveActiveCycleState(
  state: ActiveCashFlowCycleState,
  options?: { skipRemote?: boolean }
): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  try {
    localStorage.setItem(ACTIVE_CYCLE_STORAGE_KEY, JSON.stringify(state));
    if (!options?.skipRemote) {
      // Asynchronously push to cloud Firestore only on explicit user edits or cycle creation
      return saveRemoteCycleState(state).catch(() => {});
    }
  } catch (e) {
    console.error("Failed to save active cycle state:", e);
  }
  return Promise.resolve();
}

/**
 * Remove non-pinned temporary expectedAmount overrides and cycle-scoped deletions/additions from past cycles.
 * Ensures stale deletions or non-pinned edits from prior weeks never leak into the active cycle.
 */
export function pruneExpiredNonPinnedOverrides(
  overrides: UserOverrides,
  currentCycleId: string,
  rawConfig?: any
): { cleaned: UserOverrides; changed: boolean } {
  let changed = false;
  const nextFixed: Record<string, number> = {};
  const nextCycleIds: Record<string, string> = { ...(overrides.fixedCycleIds || {}) };

  for (const [name, val] of Object.entries(overrides.fixedAmounts || {})) {
    const norm = normalizeArabicName(name);
    const isPinned = Boolean(getOverridePinned(overrides, name, rawConfig));
    const boundCycle = nextCycleIds[norm];
    if (isPinned || (boundCycle && boundCycle === currentCycleId)) {
      nextFixed[name] = val;
    } else {
      delete nextCycleIds[norm];
      changed = true;
    }
  }

  // Also strip any orphaned cycle bindings
  for (const normKey of Object.keys(nextCycleIds)) {
    if (nextCycleIds[normKey] !== currentCycleId) {
      delete nextCycleIds[normKey];
      changed = true;
    }
  }

  // Also strip stale manual additions from prior weeks unless pinned
  const nextAdded = (overrides.addedCustomers || []).filter((ac: any) => {
    const isPinned = Boolean(getOverridePinned(overrides, ac.customerName, rawConfig) ?? ac.isPinned);
    if (isPinned) return true;
    if (ac.addedCycleId === currentCycleId) return true;
    changed = true;
    return false;
  });

  // Scope deletions strictly to the current cycle so past-week deletions never resurrect
  const weekMatch = /^week_(\d{4}-\d{2}-\d{2})_to_/.exec(currentCycleId);
  const cycleStartMs = weekMatch ? new Date(`${weekMatch[1]}T00:00:00`).getTime() : 0;
  const prevDeleted = overrides.deletedCustomers || [];
  const prevDelCycles = overrides.deletedCycleIds || {};
  const prevDelTs = overrides.deletedTimestamps || {};
  const nextDeleted: string[] = [];
  const nextDelCycles: Record<string, string> = {};
  const nextDelTs: Record<string, number> = {};

  for (const name of prevDeleted) {
    const norm = normalizeArabicName(name);
    const boundDelCycle = prevDelCycles[norm];
    const delTs = prevDelTs[norm] || 0;
    const belongsToCurrent =
      boundDelCycle === currentCycleId ||
      (!boundDelCycle && cycleStartMs > 0 && delTs >= cycleStartMs);
    if (belongsToCurrent) {
      nextDeleted.push(name);
      nextDelCycles[norm] = currentCycleId;
      if (delTs > 0) nextDelTs[norm] = delTs;
    } else {
      changed = true;
    }
  }

  if (
    Object.keys(prevDelTs).length !== Object.keys(nextDelTs).length ||
    Object.keys(prevDelCycles).length !== Object.keys(nextDelCycles).length
  ) {
    changed = true;
  }

  const activeAddedNorms = new Set(
    nextAdded.map((ac) => ac.normalizedName || normalizeArabicName(ac.customerName))
  );
  const prevAddTs = overrides.addedTimestamps || {};
  const nextAddTs: Record<string, number> = {};
  for (const [norm, ts] of Object.entries(prevAddTs)) {
    if (activeAddedNorms.has(norm)) {
      nextAddTs[norm] = ts;
    } else {
      changed = true;
    }
  }

  return {
    cleaned: {
      ...overrides,
      fixedAmounts: nextFixed,
      fixedCycleIds: nextCycleIds,
      addedCustomers: nextAdded,
      deletedCustomers: nextDeleted,
      deletedCycleIds: nextDelCycles,
      deletedTimestamps: nextDelTs,
      addedTimestamps: nextAddTs,
    },
    changed,
  };
}

/**
 * Helper to match and retrieve fixed amounts across exact and normalized Arabic variants.
 * Non-pinned edits apply strictly within their bound active cycle and never carry over to future weeks.
 */
export function getOverrideFixedAmount(
  overrides?: UserOverrides | null,
  customerName?: string,
  rawConfig?: any,
  currentCycleId?: string,
  isPinned?: boolean
): number | undefined {
  if (!customerName) return undefined;
  const norm = normalizeArabicName(customerName);
  const effectivePinned =
    isPinned !== undefined
      ? isPinned
      : Boolean(getOverridePinned(overrides, customerName, rawConfig));

  const findInMap = (map?: Record<string, number>, enforceCycle = true): number | undefined => {
    if (!map) return undefined;
    for (const [key, val] of Object.entries(map)) {
      if (key === customerName || normalizeArabicName(key) === norm) {
        if (!effectivePinned && enforceCycle) {
          const boundCycle = overrides?.fixedCycleIds?.[norm];
          if (!currentCycleId || boundCycle !== currentCycleId) {
            return undefined;
          }
        }
        return Number(val);
      }
    }
    return undefined;
  };

  const fromOverrides = findInMap(overrides?.fixedAmounts, true);
  if (fromOverrides !== undefined) return fromOverrides;

  if (effectivePinned) {
    const fromCfg = findInMap(rawConfig?.fixedAmounts, false);
    if (fromCfg !== undefined) return fromCfg;
  }

  return undefined;
}

/**
 * Helper to match and retrieve notes across exact and normalized Arabic variants.
 */
export function getOverrideNote(
  overrides?: UserOverrides | null,
  customerName?: string,
  rawConfig?: any
): string | undefined {
  if (!customerName) return undefined;
  const norm = normalizeArabicName(customerName);

  if (overrides?.notes?.[customerName] !== undefined) {
    return overrides.notes[customerName];
  }
  if (overrides?.notes) {
    for (const [key, val] of Object.entries(overrides.notes)) {
      if (normalizeArabicName(key) === norm) return val;
    }
  }
  if (rawConfig?.notes?.[customerName] !== undefined) {
    return rawConfig.notes[customerName];
  }
  if (rawConfig?.notes) {
    for (const [key, val] of Object.entries(rawConfig.notes)) {
      if (normalizeArabicName(key) === norm) {
        return typeof val === "string"
          ? val
          : val != null
            ? String(val)
            : undefined;
      }
    }
  }
  return undefined;
}

/**
 * Helper to match and retrieve pinned status across exact and normalized Arabic variants.
 */
export function getOverridePinned(
  overrides?: UserOverrides | null,
  customerName?: string,
  rawConfig?: any
): boolean | undefined {
  if (!customerName) return undefined;
  const norm = normalizeArabicName(customerName);

  if (overrides?.pinnedStatus?.[customerName] !== undefined) {
    return overrides.pinnedStatus[customerName];
  }
  if (overrides?.pinnedStatus) {
    for (const [key, val] of Object.entries(overrides.pinnedStatus)) {
      if (normalizeArabicName(key) === norm) return val;
    }
  }
  if (rawConfig?.pinnedCustomers?.[customerName] !== undefined) {
    return Boolean(rawConfig.pinnedCustomers[customerName]);
  }
  if (rawConfig?.pinnedCustomers) {
    for (const [key, val] of Object.entries(rawConfig.pinnedCustomers)) {
      if (normalizeArabicName(key) === norm) return Boolean(val);
    }
  }
  return undefined;
}

function normalizeUserOverrides(parsed?: Partial<UserOverrides> | null): UserOverrides {
  return {
    fixedAmounts:
      parsed && typeof parsed.fixedAmounts === "object" && parsed.fixedAmounts !== null
        ? parsed.fixedAmounts
        : {},
    fixedCycleIds:
      parsed && typeof parsed.fixedCycleIds === "object" && parsed.fixedCycleIds !== null
        ? parsed.fixedCycleIds
        : {},
    notes:
      parsed && typeof parsed.notes === "object" && parsed.notes !== null
        ? parsed.notes
        : {},
    pinnedStatus:
      parsed && typeof parsed.pinnedStatus === "object" && parsed.pinnedStatus !== null
        ? parsed.pinnedStatus
        : {},
    deletedCustomers: Array.isArray(parsed?.deletedCustomers) ? parsed.deletedCustomers : [],
    deletedCycleIds:
      parsed && typeof parsed.deletedCycleIds === "object" && parsed.deletedCycleIds !== null
        ? parsed.deletedCycleIds
        : {},
    addedCustomers: Array.isArray(parsed?.addedCustomers) ? parsed.addedCustomers : [],
    updatedAt: parsed?.updatedAt,
    itemTimestamps:
      parsed && typeof parsed.itemTimestamps === "object" && parsed.itemTimestamps !== null
        ? parsed.itemTimestamps
        : {},
    deletedTimestamps:
      parsed && typeof parsed.deletedTimestamps === "object" && parsed.deletedTimestamps !== null
        ? parsed.deletedTimestamps
        : {},
    addedTimestamps:
      parsed && typeof parsed.addedTimestamps === "object" && parsed.addedTimestamps !== null
        ? parsed.addedTimestamps
        : {},
    lastEdit: parsed?.lastEdit ?? null,
  };
}

/**
 * Load user local overrides from LocalStorage.
 */
export function getUserOverrides(): UserOverrides {
  if (typeof window === "undefined") {
    return normalizeUserOverrides(null);
  }
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
    if (!raw) return normalizeUserOverrides(null);
    return normalizeUserOverrides(JSON.parse(raw));
  } catch {
    return normalizeUserOverrides(null);
  }
}

/**
 * Synchronize remote Firestore overrides into LocalStorage cache.
 * Cloud Firestore is authoritative for all readers; local cache only merges back
 * when this browser has an explicit in-flight or offline-pending user edit.
 */
export function syncRemoteOverridesToLocal(
  remote: UserOverrides,
  currentCycleId?: string
): UserOverrides {
  if (!remote) return getUserOverrides();
  const normalizedRemote = normalizeUserOverrides(remote);
  if (typeof window === "undefined") {
    return normalizedRemote;
  }
  try {
    const hasUnsyncedLocalEdit = hasPendingLocalCycleWrite() || hasDirtyLocalOverrides();
    if (!hasUnsyncedLocalEdit) {
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(normalizedRemote));
      return normalizedRemote;
    }

    const local = getUserOverrides();
    const localTime = local.updatedAt ? new Date(local.updatedAt).getTime() : 0;
    const remoteTime = normalizedRemote.updatedAt ? new Date(normalizedRemote.updatedAt).getTime() : 0;
    let hasLocalWins = false;

    const mergedFixed: Record<string, number> = { ...normalizedRemote.fixedAmounts };
    const mergedFixedCycles: Record<string, string> = { ...(normalizedRemote.fixedCycleIds || {}) };
    const mergedTimestamps: Record<string, number> = { ...(normalizedRemote.itemTimestamps || {}) };

    for (const [name, amt] of Object.entries(local.fixedAmounts)) {
      const norm = normalizeArabicName(name);
      const lTime = local.itemTimestamps?.[norm] || 0;
      const rTime = normalizedRemote.itemTimestamps?.[norm] || remoteTime;
      if (lTime > rTime || (lTime >= rTime && lTime > 0)) {
        hasLocalWins = true;
        for (const remKey of Object.keys(mergedFixed)) {
          if (normalizeArabicName(remKey) === norm) {
            delete mergedFixed[remKey];
          }
        }
        mergedFixed[name] = amt;
        if (local.fixedCycleIds?.[norm]) {
          mergedFixedCycles[norm] = local.fixedCycleIds[norm];
        } else {
          delete mergedFixedCycles[norm];
        }
        mergedTimestamps[norm] = lTime;
      }
    }

    const mergedNotes: Record<string, string> = { ...normalizedRemote.notes };
    for (const [name, note] of Object.entries(local.notes)) {
      const norm = normalizeArabicName(name);
      const lTime = local.itemTimestamps?.[norm] || 0;
      const rTime = normalizedRemote.itemTimestamps?.[norm] || remoteTime;
      if (lTime > rTime || (lTime >= rTime && lTime > 0)) {
        hasLocalWins = true;
        for (const remKey of Object.keys(mergedNotes)) {
          if (normalizeArabicName(remKey) === norm) {
            delete mergedNotes[remKey];
          }
        }
        mergedNotes[name] = note;
        mergedTimestamps[norm] = lTime;
      }
    }

    const mergedPinned: Record<string, boolean> = { ...normalizedRemote.pinnedStatus };
    for (const [name, pin] of Object.entries(local.pinnedStatus)) {
      const norm = normalizeArabicName(name);
      const lTime = local.itemTimestamps?.[norm] || 0;
      const rTime = normalizedRemote.itemTimestamps?.[norm] || remoteTime;
      if (lTime > rTime || (lTime >= rTime && lTime > 0)) {
        hasLocalWins = true;
        for (const remKey of Object.keys(mergedPinned)) {
          if (normalizeArabicName(remKey) === norm) {
            delete mergedPinned[remKey];
          }
        }
        mergedPinned[name] = pin;
        mergedTimestamps[norm] = lTime;
      }
    }

    const fallbackCycle = typeof window !== "undefined" ? getActiveCycleState() : null;
    const wInfo = getCurrentCashFlowWeekWindow();
    const activeCycleId = currentCycleId || fallbackCycle?.cycleId || `week_${wInfo.weekStart}_to_${wInfo.weekEnd}`;
    const cycleStartMatch = /^week_(\d{4}-\d{2}-\d{2})_to_/.exec(activeCycleId);
    const cycleStartStr = cycleStartMatch?.[1] || fallbackCycle?.weekStart || wInfo.weekStart;
    const cycleStartMs = new Date(`${cycleStartStr}T00:00:00`).getTime();

    const deletedTsMap: Record<string, number> = { ...(normalizedRemote.deletedTimestamps || {}) };
    const deletedCycleMap: Record<string, string> = { ...(normalizedRemote.deletedCycleIds || {}) };
    const deletedNameByNorm = new Map<string, string>();
    for (const name of normalizedRemote.deletedCustomers || []) {
      const norm = normalizeArabicName(name);
      deletedNameByNorm.set(norm, name);
      if (!deletedTsMap[norm]) deletedTsMap[norm] = remoteTime || 1;
    }
    for (const name of local.deletedCustomers || []) {
      const norm = normalizeArabicName(name);
      const lDelTs = local.deletedTimestamps?.[norm] || 0;
      const rDelTs = normalizedRemote.deletedTimestamps?.[norm] || 0;
      const lDelCycle = local.deletedCycleIds?.[norm];
      const isCurrentCycleDel =
        lDelCycle === activeCycleId || (!lDelCycle && lDelTs >= cycleStartMs);
      if (isCurrentCycleDel && lDelTs > rDelTs) {
        deletedNameByNorm.set(norm, name);
        deletedTsMap[norm] = lDelTs;
        deletedCycleMap[norm] = activeCycleId;
        hasLocalWins = true;
      }
    }

    const addedTsMap: Record<string, number> = { ...(normalizedRemote.addedTimestamps || {}) };
    const addedByNorm = new Map<string, CashFlowCustomer>();
    for (const cust of normalizedRemote.addedCustomers || []) {
      if (!cust?.customerName) continue;
      const norm = normalizeArabicName(cust.customerName);
      addedByNorm.set(norm, cust);
      if (!addedTsMap[norm]) addedTsMap[norm] = remoteTime || 1;
    }
    for (const cust of local.addedCustomers || []) {
      if (!cust?.customerName) continue;
      const norm = normalizeArabicName(cust.customerName);
      const lAddTs = local.addedTimestamps?.[norm] || 0;
      const rAddTs = addedTsMap[norm] || 0;
      if (!addedByNorm.has(norm) ? lAddTs > remoteTime : lAddTs > rAddTs) {
        addedByNorm.set(norm, cust);
        addedTsMap[norm] = lAddTs;
        hasLocalWins = true;
      }
    }

    for (const norm of new Set([...deletedNameByNorm.keys(), ...addedByNorm.keys()])) {
      const delTs = deletedTsMap[norm] || 0;
      const addTs = addedTsMap[norm] || 0;
      if (deletedNameByNorm.has(norm) && addedByNorm.has(norm)) {
        if (addTs > delTs) {
          deletedNameByNorm.delete(norm);
        } else {
          addedByNorm.delete(norm);
        }
      }
    }

    const effectiveTimestamp = hasLocalWins
      ? Math.max(localTime, remoteTime, Date.now())
      : Math.max(remoteTime, ...Object.values(mergedTimestamps), 0);

    const merged: UserOverrides = {
      fixedAmounts: mergedFixed,
      fixedCycleIds: mergedFixedCycles,
      notes: mergedNotes,
      pinnedStatus: mergedPinned,
      deletedCustomers: Array.from(deletedNameByNorm.values()),
      deletedCycleIds: deletedCycleMap,
      addedCustomers: Array.from(addedByNorm.values()),
      updatedAt: effectiveTimestamp > 0 ? new Date(effectiveTimestamp).toISOString() : normalizedRemote.updatedAt,
      itemTimestamps: mergedTimestamps,
      deletedTimestamps: deletedTsMap,
      addedTimestamps: addedTsMap,
    };
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(merged));

    if (hasLocalWins) {
      saveRemoteUserOverrides(merged).catch(() => {});
    }
    return merged;
  } catch (e) {
    console.warn("Failed to sync remote overrides to local:", e);
    return getUserOverrides();
  }
}

/**
 * Apply an explicit user override mutation locally (0ms UI) and atomically on top of
 * the latest Firestore server document so concurrent devices never overwrite unrelated edits.
 */
function applyUserOverrideMutation(
  mutator: (target: UserOverrides, nowMs: number, activeCycleId: string) => void,
  editInfo?: { action: string; detail?: string }
): void {
  if (typeof window === "undefined") return;
  const nowMs = Date.now();
  const cycle = getActiveCycleState();
  const wInfo = getCurrentCashFlowWeekWindow();
  const activeCycleId = cycle?.cycleId || `week_${wInfo.weekStart}_to_${wInfo.weekEnd}`;
  const editMeta = editInfo ? buildClientEditMeta(editInfo.action, editInfo.detail) : null;

  const localCurrent = getUserOverrides();
  mutator(localCurrent, nowMs, activeCycleId);
  if (editMeta) localCurrent.lastEdit = editMeta;
  localCurrent.updatedAt = new Date(nowMs).toISOString();
  localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(localCurrent));

  pendingOverrideWrites++;
  emitCloudSyncStatus("syncing");
  const runAtomicWrite = async () => {
    try {
      const docRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_OVERRIDES_DOC);
      const snap = await fetchDocServerFirst(docRef, 8000);
      const remoteBase =
        snap && snap.exists() ? normalizeUserOverrides(snap.data() as UserOverrides) : getUserOverrides();
      mutator(remoteBase, nowMs, activeCycleId);
      const { cleaned } = pruneExpiredNonPinnedOverrides(remoteBase, activeCycleId);
      if (editMeta) cleaned.lastEdit = editMeta;
      cleaned.updatedAt = new Date(nowMs).toISOString();
      localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(cleaned));
      await Promise.race([
        setDoc(docRef, JSON.parse(JSON.stringify(cleaned))),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Firestore save timeout")), 8000)),
      ]);
      setDirtyLocalOverrides(false);
      pendingOverrideWrites = Math.max(0, pendingOverrideWrites - 1);
      if (!hasPendingLocalCycleWrite()) emitCloudSyncStatus("synced");
    } catch (e) {
      setDirtyLocalOverrides(true);
      pendingOverrideWrites = Math.max(0, pendingOverrideWrites - 1);
      emitCloudSyncStatus("error");
      console.warn("Could not save atomic user override mutation to Firestore:", e);
    }
  };
  overridesWriteChain = overridesWriteChain.then(runAtomicWrite, runAtomicWrite);
}

/**
 * Mark a customer as deleted by user for this cycle.
 */
export function markCustomerAsDeleted(customerName: string) {
  if (typeof window === "undefined" || !customerName) return;
  try {
    markMultipleCustomersAsDeleted([customerName]);
  } catch (err) {
    console.error("Failed to mark customer as deleted:", err);
  }
}

/**
 * Mark multiple customers as deleted by user for this cycle in a single atomic operation.
 */
export function markMultipleCustomersAsDeleted(customerNames: string[]) {
  if (typeof window === "undefined" || !customerNames || customerNames.length === 0) return;
  try {
    const editInfo = {
      action: customerNames.length === 1 ? "حذف عميل" : "حذف عدة عملاء",
      detail: customerNames.length === 1 ? customerNames[0] : `${customerNames.length} عملاء`,
    };
    applyUserOverrideMutation((current, nowMs, activeCycleId) => {
      const deleted = new Set(current.deletedCustomers || []);
      const deletedTimestamps = { ...(current.deletedTimestamps || {}) };
      const deletedCycleIds = { ...(current.deletedCycleIds || {}) };
      const itemTimestamps = { ...(current.itemTimestamps || {}) };
      const addedTimestamps = { ...(current.addedTimestamps || {}) };
      const namesSet = new Set(customerNames);
      const normsSet = new Set(customerNames.map((n) => normalizeArabicName(n)));

      customerNames.forEach((n) => {
        if (n) {
          deleted.add(n);
          const norm = normalizeArabicName(n);
          deletedTimestamps[norm] = nowMs;
          deletedCycleIds[norm] = activeCycleId;
          itemTimestamps[norm] = nowMs;
          delete addedTimestamps[norm];
        }
      });

      current.deletedCustomers = Array.from(deleted);
      current.deletedTimestamps = deletedTimestamps;
      current.deletedCycleIds = deletedCycleIds;
      current.itemTimestamps = itemTimestamps;
      current.addedTimestamps = addedTimestamps;
      if (current.addedCustomers) {
        current.addedCustomers = current.addedCustomers.filter(
          (c) => !namesSet.has(c.customerName) && !normsSet.has(normalizeArabicName(c.customerName))
        );
      }
    }, editInfo);
  } catch (err) {
    console.error("Failed to mark multiple customers as deleted:", err);
  }
}

/**
 * Save customer added manually by user.
 */
export function saveManuallyAddedCustomer(customer: CashFlowCustomer) {
  if (typeof window === "undefined" || !customer.customerName) return;
  try {
    const norm = normalizeArabicName(customer.customerName);
    applyUserOverrideMutation(
      (current, nowMs, activeCycleId) => {
        if (current.deletedCustomers) {
          current.deletedCustomers = current.deletedCustomers.filter(
            (n) => n !== customer.customerName && normalizeArabicName(n) !== norm
          );
        }
        if (current.deletedTimestamps) delete current.deletedTimestamps[norm];
        if (current.deletedCycleIds) delete current.deletedCycleIds[norm];
        current.addedTimestamps = { ...(current.addedTimestamps || {}), [norm]: nowMs };
        current.itemTimestamps = { ...(current.itemTimestamps || {}), [norm]: nowMs };

        const filtered = (current.addedCustomers || []).filter(
          (c) =>
            c.customerName !== customer.customerName &&
            normalizeArabicName(c.customerName) !== norm
        );
        filtered.push({ ...customer, addedCycleId: activeCycleId } as any);
        current.addedCustomers = filtered;
      },
      { action: "إضافة عميل", detail: customer.customerName }
    );
  } catch (err) {
    console.error("Failed to save manually added customer:", err);
  }
}

/**
 * Save customer override to LocalStorage and cloud Firestore safely.
 */
export function saveCustomerOverride(
  customerName: string,
  updates: { expectedAmount?: number; notes?: string; isPinned?: boolean }
) {
  if (typeof window === "undefined" || !customerName) return;
  try {
    const normTarget = normalizeArabicName(customerName);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    applyUserOverrideMutation(
      (current, ts, activeCycleId) => {
        current.itemTimestamps = current.itemTimestamps || {};
        current.fixedCycleIds = current.fixedCycleIds || {};
        current.itemTimestamps[normTarget] = ts;

        if (updates.expectedAmount !== undefined) {
          for (const key of Object.keys(current.fixedAmounts)) {
            if (normalizeArabicName(key) === normTarget) {
              delete current.fixedAmounts[key];
            }
          }
          current.fixedAmounts[customerName] = updates.expectedAmount;
        }

        if (updates.notes !== undefined) {
          for (const key of Object.keys(current.notes)) {
            if (normalizeArabicName(key) === normTarget) {
              delete current.notes[key];
            }
          }
          current.notes[customerName] = updates.notes;
        }

        if (updates.isPinned !== undefined) {
          for (const key of Object.keys(current.pinnedStatus)) {
            if (normalizeArabicName(key) === normTarget) {
              delete current.pinnedStatus[key];
            }
          }
          current.pinnedStatus[customerName] = updates.isPinned;
        }

        const effectivePinned =
          updates.isPinned !== undefined
            ? updates.isPinned
            : Boolean(getOverridePinned(current, customerName));

        if (effectivePinned) {
          delete current.fixedCycleIds[normTarget];
        } else if (updates.expectedAmount !== undefined || updates.isPinned === false) {
          current.fixedCycleIds[normTarget] = activeCycleId;
        }
      },
      { action: "تعديل عميل", detail: customerName }
    );

    // Also update customer in active cycle state if present
    const cycle = getActiveCycleState();
    if (cycle && Array.isArray(cycle.customers)) {
      const target = cycle.customers.find(
        (c) =>
          c.customerName === customerName ||
          (c.normalizedName && c.normalizedName === normTarget) ||
          normalizeArabicName(c.customerName) === normTarget
      );
      if (target) {
        if (updates.expectedAmount !== undefined) target.expectedAmount = updates.expectedAmount;
        if (updates.notes !== undefined) target.notes = updates.notes;
        if (updates.isPinned !== undefined) target.isPinned = updates.isPinned;
        target.remaining = Math.max(0, (target.expectedAmount || 0) - (target.totalCollected || 0));
        target.rate =
          target.expectedAmount > 0
            ? target.totalCollected / target.expectedAmount
            : target.totalCollected > 0
            ? 1
            : 0;
        if (target.expectedAmount === 0) {
          target.status = target.totalCollected > 0 ? "مكتمل" : "لا يوجد استحقاق";
        } else if (target.remaining === 0) {
          target.status = "مكتمل";
        } else if (target.totalCollected > 0) {
          target.status = "جزئي";
        } else {
          target.status = "لم يسدد";
        }
        cycle.updatedAt = nowIso;
        cycle.lastEdit = buildClientEditMeta("تعديل عميل", customerName);
        saveActiveCycleState(cycle);
      }
    }
  } catch (err) {
    console.error("Failed to save cashflow override:", err);
  }
}

/**
 * Fallback to identify clients who pay via bank transfers if their transaction type was not captured.
 */
export function isBankCustomer(customerName: string, notes?: string): boolean {
  const normName = normalizeArabicName(customerName || "").toLowerCase();
  const normNotes = String(notes || "").toLowerCase();

  return (
    normName.includes("يونس") ||
    normName.includes("عبدالتواب") ||
    normName.includes("عبد التواب") ||
    normName.includes("عيد التواب") ||
    normName.includes("ميدوم") ||
    normName.includes("ايه بي ديري") ||
    normName.includes("ديري") ||
    normName.includes("الخيرات") ||
    normName.includes("بنك") ||
    normNotes.includes("بنك") ||
    normNotes.includes("تحويل")
  );
}

/**
 * Determines whether a transaction payment type or description indicates a bank deposit/transfer vs pure physical cash in treasury.
 * In this system:
 * - Pure cash types are strictly: "كاش", "نقدي", "نقدية", "خزينة" (or English "cash").
 * - Any bank account name ("ب مصر", "تنمية", "زراعي", "اهلي", "cib", "qnb", etc.) or anything with "بنك" / "تحويل" is BANK!
 * - If customer is a known bank payer (e.g. عبدالتواب احمد, ايه بي ديري, الخيرات, يونس), payment is ALWAYS BANK!
 * - Any payment type that is NOT pure cash is treated as a bank deposit.
 */
export function isBankPayment(typeOrDesc?: string, description?: string): boolean {
  const normType = String(typeOrDesc || "").trim().toLowerCase();
  const normDesc = String(description || "").trim().toLowerCase();

  // 1. Explicit cash keywords on transaction type take highest precedence:
  // If the transaction is recorded as pure cash (كاش, نقدي, خزينة), and does not mention a bank account/transfer, it IS cash!
  const isPureCash =
    /^(كاش|نقدي|نقدى|نقدية|نقديه|خزينة|خزينه|cash)$/i.test(normType) &&
    !/بنك|bank|تحويل|ايداع|إيداع|شيك|سويفت|swift|انستاباي|instapay|ب[\s_.]?مصر|تنمي[ةه]|زراع[يى]|[أا]هل[يى]|قاهر[ةه]|cib|qnb/i.test(normDesc);
  if (isPureCash) return false;

  // 2. Known bank names, abbreviations, or banking instruments
  const bankPatterns = [
    /بنك/,
    /bank/i,
    /ب[\s_.]?مصر/,         // ب مصر / بنك مصر
    /تنمي[ةه]/,            // تنمية / تنميه (بنك التنمية)
    /زراع[يى]/,            // زراعي (البنك الزراعي)
    /[أا]هل[يى]/,          // أهلي / اهلي (البنك الأهلي)
    /قاهر[ةه]/,            // قاهرة (بنك القاهرة)
    /[إا]سكندري[ةه]/,      // إسكندرية (بنك الإسكندرية)
    /cib/i,                // CIB
    /تجار[يى]/,            // تجاري دولي
    /qnb/i,                // QNB
    /قطر/,                 // قطر الوطني
    /فيصل/,                // بنك فيصل
    /برك[ةه]/,             // بنك البركة
    /[أا]بو[\s_.]?ظب[يى]/, // أبو ظبي
    /adib/i,
    /عرب[يى][\s_.]?[أا]فريق[يى]/,
    /aaib/i,
    /تحويل/,
    /[إا]يداع/,
    /شيك/,
    /سويفت|swift/i,
    /انستاباي|instapay/i,
    /حساب/
  ];

  for (const pat of bankPatterns) {
    if (pat.test(normType) || pat.test(normDesc)) {
      return true;
    }
  }

  // 3. Fallback: if type is present and is NOT any form of cash, it is a bank deposit
  if (normType && !/^(كاش|نقدي|نقدى|نقدية|نقديه|خزينة|خزينه|cash)$/i.test(normType)) {
    return true;
  }

  return false;
}

/**
 * Helper to calculate cumulative breakdown of collected amounts into pure cash and bank transfers.
 */
export function calculateCashAndBankBreakdown(customers: CashFlowCustomer[]): {
  collectedCash: number;
  collectedBank: number;
} {
  let collectedCash = 0;
  let collectedBank = 0;

  for (const cust of customers) {
    let cCash = 0;
    let cBank = 0;

    if (Array.isArray(cust.treasuryTransactions) && cust.treasuryTransactions.length > 0) {
      for (const tx of cust.treasuryTransactions) {
        if (isBankPayment(tx.type, tx.description)) {
          cBank += tx.amount || 0;
        } else {
          cCash += tx.amount || 0;
        }
      }
    } else if (cust.collectedFromTreasury > 0) {
      if (isBankCustomer(cust.customerName, cust.notes)) {
        cBank += cust.collectedFromTreasury;
      } else {
        cCash += cust.collectedFromTreasury;
      }
    }

    const uncoveredSheet = Math.max(
      0,
      (cust.collectedFromSheet || 0) - (cust.collectedFromTreasury || 0)
    );
    if (uncoveredSheet > 0) {
      if (isBankCustomer(cust.customerName, cust.notes)) {
        cBank += uncoveredSheet;
      } else {
        cCash += uncoveredSheet;
      }
    }

    collectedCash += cCash;
    collectedBank += cBank;
  }

  return { collectedCash, collectedBank };
}

/**
 * Delete customer from summary and update state instantly in-memory.
 */
export function deleteCustomerFromSummary(
  summary: CashFlowSummary,
  customerName: string
): CashFlowSummary {
  return deleteMultipleCustomersFromSummary(summary, customerName ? [customerName] : []);
}

/**
 * Delete multiple customers from summary and update state instantly in-memory in one batch.
 */
export function deleteMultipleCustomersFromSummary(
  summary: CashFlowSummary,
  customerNames: string[]
): CashFlowSummary {
  if (!customerNames || customerNames.length === 0) return summary;
  markMultipleCustomersAsDeleted(customerNames);

  const toDeleteSet = new Set(customerNames);
  const remainingCusts = summary.customers
    .filter((c) => !toDeleteSet.has(c.customerName))
    .map((c, idx) => ({ ...c, index: idx + 1 }));

  let totalExpected = 0;
  let totalCollected = 0;
  let collectedFromSheet = 0;
  let collectedFromTreasury = 0;
  let overdueCount = 0;
  const todayStr = new Date().toISOString().split("T")[0];

  for (const c of remainingCusts) {
    totalExpected += c.expectedAmount;
    totalCollected += c.totalCollected;
    collectedFromSheet += c.collectedFromSheet;
    collectedFromTreasury += c.collectedFromTreasury;
    if (c.dueDate && c.dueDate < todayStr && c.remaining > 0 && (c.rate || 0) < 0.9) {
      overdueCount++;
    }
  }

  const { collectedCash, collectedBank } = calculateCashAndBankBreakdown(remainingCusts);

  const weeklyGoal = summary.weeklyGoal || 4000000;
  const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
  const collectionRate = totalExpected > 0 ? totalCollected / totalExpected : 0;

  let comparison = summary.comparison;
  if (comparison) {
    const currentWeekRate = weeklyGoal > 0 ? (totalCollected / weeklyGoal) * 100 : 0;
    const growthRate =
      comparison.lastWeek.collected > 0
        ? ((totalCollected - comparison.lastWeek.collected) / comparison.lastWeek.collected) * 100
        : 0;
    comparison = {
      ...comparison,
      currentWeek: {
        ...comparison.currentWeek,
        target: weeklyGoal,
        collected: totalCollected,
        remainingToTarget,
        achievementRate: currentWeekRate,
        overdueCount,
        expected: totalExpected,
        remainingExpected: Math.max(0, totalExpected - totalCollected),
        collectionRate: totalExpected > 0 ? (totalCollected / totalExpected) * 100 : 0,
      },
      growthRate,
    };
  }

  try {
    const delEdit = buildClientEditMeta(
      customerNames.length === 1 ? "حذف عميل" : "حذف عدة عملاء",
      customerNames.length === 1 ? customerNames[0] : `${customerNames.length} عملاء`
    );
    let cycle = getActiveCycleState();
    if (!cycle) {
      cycle = {
        cycleId: `week_${summary.weekStart}_to_${summary.weekEnd}`,
        weekStart: summary.weekStart,
        weekEnd: summary.weekEnd,
        weekLabel: summary.weekLabel,
        weeklyGoal: summary.weeklyGoal || 4000000,
        customers: remainingCusts,
        updatedAt: new Date().toISOString(),
        lastEdit: delEdit,
      };
    } else {
      cycle.customers = remainingCusts;
      cycle.updatedAt = new Date().toISOString();
      cycle.lastEdit = delEdit;
    }
    saveActiveCycleState(cycle);
  } catch (e) {}

  return {
    ...summary,
    totalExpected,
    totalCollected,
    collectedFromSheet,
    collectedFromTreasury,
    collectedCash,
    collectedBank,
    collectionRate,
    remainingToTarget,
    customerCount: remainingCusts.length,
    overdueCount,
    customers: remainingCusts,
    comparison,
  };
}

/**
 * Add customer manually to summary and update state instantly in-memory.
 */
export function addCustomerToSummary(
  summary: CashFlowSummary,
  newCust: {
    customerName: string;
    expectedAmount: number;
    currentBalance?: number;
    dueDate?: string;
    notes?: string;
    isPinned?: boolean;
  }
): CashFlowSummary {
  const name = newCust.customerName.trim();
  const expectedAmount = Number(newCust.expectedAmount) || 0;
  const currentBalance = Number(newCust.currentBalance) || 0;
  const dueDate = newCust.dueDate || "";
  const notes = (newCust.notes || "").trim();
  const isPinned = Boolean(newCust.isPinned);

  const existingIdx = summary.customers.findIndex((c) => c.customerName === name);

  const custObj: CashFlowCustomer = {
    index: existingIdx >= 0 ? summary.customers[existingIdx].index : summary.customers.length + 1,
    customerName: name,
    normalizedName: normalizeArabicName(name),
    currentBalance,
    expectedAmount,
    collectedFromSheet: 0,
    collectedFromTreasury: 0,
    totalCollected: 0,
    dueDate,
    rate: expectedAmount > 0 ? 0 : 1,
    status: expectedAmount > 0 ? "لم يسدد" : "لا يوجد استحقاق",
    remaining: expectedAmount,
    notes,
    isPinned,
    treasuryTransactions: [],
  };

  saveManuallyAddedCustomer(custObj);
  if (isPinned) {
    saveCustomerOverride(name, { expectedAmount, isPinned: true, notes });
  }

  let updatedCusts: CashFlowCustomer[];
  if (existingIdx >= 0) {
    updatedCusts = summary.customers.map((c, i) => (i === existingIdx ? custObj : c));
  } else {
    updatedCusts = [...summary.customers, custObj];
  }
  updatedCusts = updatedCusts.map((c, idx) => ({ ...c, index: idx + 1 }));

  let totalExpected = 0;
  let totalCollected = 0;
  let collectedFromSheet = 0;
  let collectedFromTreasury = 0;
  let overdueCount = 0;
  const todayStr = new Date().toISOString().split("T")[0];

  for (const c of updatedCusts) {
    totalExpected += c.expectedAmount;
    totalCollected += c.totalCollected;
    collectedFromSheet += c.collectedFromSheet;
    collectedFromTreasury += c.collectedFromTreasury;
    if (c.dueDate && c.dueDate < todayStr && c.remaining > 0 && (c.rate || 0) < 0.9) {
      overdueCount++;
    }
  }

  const { collectedCash, collectedBank } = calculateCashAndBankBreakdown(updatedCusts);

  const weeklyGoal = summary.weeklyGoal || 4000000;
  const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
  const collectionRate = totalExpected > 0 ? totalCollected / totalExpected : 0;

  let comparison = summary.comparison;
  if (comparison) {
    const currentWeekRate = weeklyGoal > 0 ? (totalCollected / weeklyGoal) * 100 : 0;
    const growthRate =
      comparison.lastWeek.collected > 0
        ? ((totalCollected - comparison.lastWeek.collected) / comparison.lastWeek.collected) * 100
        : 0;
    comparison = {
      ...comparison,
      currentWeek: {
        ...comparison.currentWeek,
        target: weeklyGoal,
        collected: totalCollected,
        remainingToTarget,
        achievementRate: currentWeekRate,
        overdueCount,
        expected: totalExpected,
        remainingExpected: Math.max(0, totalExpected - totalCollected),
        collectionRate: totalExpected > 0 ? (totalCollected / totalExpected) * 100 : 0,
      },
      growthRate,
    };
  }

  try {
    const cycle = getActiveCycleState();
    if (cycle) {
      cycle.customers = updatedCusts;
      cycle.updatedAt = new Date().toISOString();
      cycle.lastEdit = buildClientEditMeta("إضافة عميل", name);
      saveActiveCycleState(cycle);
    }
  } catch (e) {}

  return {
    ...summary,
    totalExpected,
    totalCollected,
    collectedFromSheet,
    collectedFromTreasury,
    collectedCash,
    collectedBank,
    collectionRate,
    remainingToTarget,
    customerCount: updatedCusts.length,
    overdueCount,
    customers: updatedCusts,
    comparison,
  };
}

/**
 * Recalculates cashflow summary completely in-memory (0ms, zero network requests).
 */
export function recalculateCashFlowSummary(
  currentSummary: CashFlowSummary,
  customerName: string,
  updates: { expectedAmount: number; isPinned: boolean; notes?: string },
  options?: { skipSaveCycle?: boolean }
): CashFlowSummary {
  const todayStr = new Date().toISOString().split("T")[0];
  const normTarget = normalizeArabicName(customerName);

  const updatedCustomers = currentSummary.customers.map((c) => {
    if (c.customerName !== customerName && (c.normalizedName || normalizeArabicName(c.customerName)) !== normTarget) {
      return c;
    }

    let expectedAmount = Number(updates.expectedAmount) || 0;
    const isPinned = Boolean(updates.isPinned);
    const notes = updates.notes !== undefined ? String(updates.notes) : (c.notes || "");
    const totalCollected =
      c.totalCollected !== undefined
        ? c.totalCollected
        : c.collectedFromSheet + c.collectedFromTreasury;

    const isCashCust =
      c.customerName === "عميل نقدي (كاش)" ||
      c.customerName === "نقدي كاش" ||
      c.customerName.includes("نقدي");

    if (isCashCust) {
      expectedAmount = Math.max(expectedAmount, totalCollected);
    }

    const remaining = Math.max(0, expectedAmount - totalCollected);
    const rate =
      expectedAmount > 0 ? totalCollected / expectedAmount : totalCollected > 0 ? 1 : 0;

    let status: CashFlowCustomer["status"] = "لم يسدد";
    if (expectedAmount === 0) {
      status = totalCollected > 0 ? "مكتمل" : "لا يوجد استحقاق";
    } else if (totalCollected >= expectedAmount) {
      status = "مكتمل";
    } else if (totalCollected > 0) {
      status = "جزئي";
    } else {
      status = "لم يسدد";
    }

    return {
      ...c,
      expectedAmount,
      isPinned,
      notes,
      totalCollected,
      remaining,
      rate,
      status,
    };
  });

  let totalExpected = 0;
  let totalCollected = 0;
  let collectedFromSheet = 0;
  let collectedFromTreasury = 0;
  let overdueCount = 0;

  for (const c of updatedCustomers) {
    totalExpected += c.expectedAmount;
    totalCollected += c.totalCollected;
    collectedFromSheet += c.collectedFromSheet;
    collectedFromTreasury += c.collectedFromTreasury;

    if (c.dueDate && c.dueDate < todayStr && c.remaining > 0 && (c.rate || 0) < 0.9) {
      overdueCount++;
    }
  }

  const { collectedCash, collectedBank } = calculateCashAndBankBreakdown(updatedCustomers);

  const weeklyGoal = currentSummary.weeklyGoal || 4000000;
  const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
  const collectionRate = totalExpected > 0 ? totalCollected / totalExpected : 0;

  let comparison = currentSummary.comparison;
  if (comparison) {
    const currentWeekRate = weeklyGoal > 0 ? (totalCollected / weeklyGoal) * 100 : 0;
    const growthRate =
      comparison.lastWeek.collected > 0
        ? ((totalCollected - comparison.lastWeek.collected) / comparison.lastWeek.collected) * 100
        : 0;
    comparison = {
      ...comparison,
      currentWeek: {
        ...comparison.currentWeek,
        target: weeklyGoal,
        collected: totalCollected,
        remainingToTarget,
        achievementRate: currentWeekRate,
        overdueCount,
      },
      growthRate,
    };
  }

  if (!options?.skipSaveCycle) {
    try {
      const cycle = getActiveCycleState();
      if (cycle) {
        cycle.customers = updatedCustomers;
        cycle.updatedAt = new Date().toISOString();
        cycle.lastEdit = buildClientEditMeta("تعديل عميل", customerName);
        saveActiveCycleState(cycle);
      }
    } catch (e) {}
  }

  return {
    ...currentSummary,
    totalExpected,
    totalCollected,
    collectedFromSheet,
    collectedFromTreasury,
    collectedCash,
    collectedBank,
    collectionRate,
    remainingToTarget,
    overdueCount,
    customers: updatedCustomers,
    comparison,
  };
}

export async function updateWeeklyGoalOverride(
  newGoal: number,
  reason?: string
): Promise<CashflowGoalOverride> {
  const saved = await saveCashflowGoalOverride(newGoal, reason);
  if (typeof window !== "undefined") {
    try {
      const cycle = getActiveCycleState();
      if (cycle) {
        cycle.weeklyGoal = saved.weeklyGoal;
        cycle.updatedAt = new Date().toISOString();
        cycle.lastEdit = buildClientEditMeta(
          "تعديل المستهدف الأسبوعي",
          `${Math.round(saved.weeklyGoal).toLocaleString("en-US")} ج.م`
        );
        saveActiveCycleState(cycle);
      }
    } catch {
      // ignore active cycle cache update failure
    }
  }
  return saved;
}

/**
 * Fetch base Cash Flow data from static file, then enhance with live Treasury & overrides.
 */
export async function getLiveCashFlowData(options?: {
  referenceDate?: string;
  forceRefreshNonPinnedBaseline?: boolean;
}): Promise<CashFlowSummary> {
  const basePath =
    typeof window !== "undefined" &&
    window.location.pathname.includes("/sales-report")
      ? "/sales-report/"
      : "./";

  let rawData: any = null;
  let rawConfig: any = null;
  let liveTreasuryTx: TreasuryIncomingTx[] = [];
  let remoteCycle: any = null;
  let remoteOverrides: any = null;
  let remotePrevWeek: any = null;
  let goalOverride: CashflowGoalOverride | null = getLocalCashflowGoalOverride();

  if (typeof window === "undefined") {
    try {
      const fs = await import("fs");
      const path = await import("path");
      const pubPath = path.resolve(process.cwd(), "public");
      const distPath = path.resolve(process.cwd(), "dist");
      const targetDir = fs.existsSync(pubPath) ? pubPath : distPath;

      if (fs.existsSync(path.join(targetDir, "cashflow_data.json"))) {
        rawData = JSON.parse(
          fs.readFileSync(path.join(targetDir, "cashflow_data.json"), "utf8")
        );
      }
      if (fs.existsSync(path.join(targetDir, "cashflow_config.json"))) {
        rawConfig = JSON.parse(
          fs.readFileSync(path.join(targetDir, "cashflow_config.json"), "utf8")
        );
      }
    } catch (e) {
      // ignore
    }
  } else {
    // Parallelize all initial fetches concurrently (cashflow_data, config, live treasury, remote cycle/overrides)
    const fetchCashflowData = async () => {
      try {
        return await fetchStaticJson("cashflow_data.json", { baseUrl: basePath });
      } catch (e) {
        console.warn("Failed to fetch cashflow_data.json:", e);
      }
      return null;
    };

    const fetchCashflowConfig = async () => {
      try {
        return await fetchStaticJson("cashflow_config.json", { baseUrl: basePath });
      } catch (e) {
        console.warn("Failed to fetch cashflow_config.json:", e);
      }
      return null;
    };

    try {
      const [fetchedData, fetchedConfig, liveTx, rCycle, rOverrides, rPrevWeek, fetchedGoalOverride] =
        await Promise.all([
          fetchCashflowData(),
          fetchCashflowConfig(),
          fetchLiveTreasuryIncoming(),
          fetchRemoteCycleState(),
          fetchRemoteUserOverrides(),
          fetchRemotePreviousWeek(),
          fetchCashflowGoalOverride(),
        ]);
      if (fetchedData) rawData = fetchedData;
      if (fetchedConfig) rawConfig = fetchedConfig;
      liveTreasuryTx = liveTx;
      remoteCycle = rCycle;
      remoteOverrides = rOverrides;
      remotePrevWeek = rPrevWeek;
      if (fetchedGoalOverride) goalOverride = fetchedGoalOverride;
    } catch (e) {
      console.warn("Error in parallel cashflow initial fetches:", e);
    }
  }

  try {
    if (typeof window === "undefined") {
      const [liveTx, rCycle, rOverrides, rPrevWeek] = await Promise.all([
        fetchLiveTreasuryIncoming(),
        fetchRemoteCycleState(),
        fetchRemoteUserOverrides(),
        fetchRemotePreviousWeek(),
      ]);
      liveTreasuryTx = liveTx;
      remoteCycle = rCycle;
      remoteOverrides = rOverrides;
      remotePrevWeek = rPrevWeek;
    }

    const hasExplicitRefDate = Boolean(options?.referenceDate);
    const requestedWeekInfo = getCurrentCashFlowWeekWindow(
      options?.referenceDate || rawData?.reportDate || new Date()
    );
    const requestedCycleId = `week_${requestedWeekInfo.weekStart}_to_${requestedWeekInfo.weekEnd}`;

    const isCycleCandidateValid = (cycle: ActiveCashFlowCycleState | null | undefined): cycle is ActiveCashFlowCycleState => {
      if (!cycle || !cycle.weekStart || !cycle.weekEnd) return false;
      if (!Array.isArray(cycle.customers) || cycle.customers.length === 0) return false;
      if (hasExplicitRefDate) {
        return cycle.cycleId === requestedCycleId || cycle.weekEnd >= requestedWeekInfo.weekStart;
      }
      // Without an explicit referenceDate, NEVER auto-expire an open cycle just because Wednesday passed.
      // Weekly rollover happens strictly when the user clicks "إنهاء وبدء أسبوع جديد".
      return true;
    };

    const localSavedCycle = getActiveCycleState();
    const isRemoteValid = isCycleCandidateValid(remoteCycle);

    const isLocalNewerOrSameAsRaw =
      !rawData?.weekStart ||
      !localSavedCycle?.weekEnd ||
      localSavedCycle.weekEnd >= String(rawData.weekStart);
    let savedCycle: ActiveCashFlowCycleState | null =
      isCycleCandidateValid(localSavedCycle) && (isRemoteValid || isLocalNewerOrSameAsRaw)
        ? localSavedCycle
        : null;
    if (isRemoteValid && remoteCycle) {
      const remoteTime = remoteCycle.updatedAt ? new Date(remoteCycle.updatedAt).getTime() : 0;
      const localTime = localSavedCycle?.updatedAt ? new Date(localSavedCycle.updatedAt).getTime() : 0;
      const isRemoteFreshSeed = Boolean(remoteCycle.source && remoteCycle.source.includes("seed_sync_v12"));
      // Cloud Firestore is authoritative across devices unless this browser has an un-flushed local edit in flight
      if (!localSavedCycle || !hasPendingLocalCycleWrite() || isRemoteFreshSeed || remoteTime >= localTime) {
        savedCycle = remoteCycle;
        if (typeof window !== "undefined") {
          try {
            localStorage.setItem(ACTIVE_CYCLE_STORAGE_KEY, JSON.stringify(remoteCycle));
          } catch (e) {}
        }
      }
    }

    const isSavedCycleValid = Boolean(
      !options?.forceRefreshNonPinnedBaseline &&
      isCycleCandidateValid(savedCycle)
    );

    // Resolve authoritative week window from the open cycle (Firestore / localStorage / rawData) BEFORE pruning overrides
    const openCycleForWindow = !hasExplicitRefDate ? (savedCycle || (isRemoteValid ? remoteCycle : null)) : null;
    const weekInfo =
      openCycleForWindow?.weekStart && openCycleForWindow?.weekEnd
        ? {
            weekStart: openCycleForWindow.weekStart,
            weekEnd: openCycleForWindow.weekEnd,
            weekLabel:
              openCycleForWindow.weekLabel ||
              formatCashFlowWeekLabel(openCycleForWindow.weekStart, openCycleForWindow.weekEnd),
          }
        : !hasExplicitRefDate && rawData?.weekStart && rawData?.weekEnd
        ? {
            weekStart: String(rawData.weekStart),
            weekEnd: String(rawData.weekEnd),
            weekLabel: formatCashFlowWeekLabel(String(rawData.weekStart), String(rawData.weekEnd)),
          }
        : requestedWeekInfo;
    const currentCycleId =
      openCycleForWindow?.cycleId || `week_${weekInfo.weekStart}_to_${weekInfo.weekEnd}`;
    const todayCairoStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Cairo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    // Never pull live treasury entries into an unclosed previous week (e.g. Wednesday before "إنهاء وبدء أسبوع جديد")
    if (!hasExplicitRefDate && weekInfo.weekEnd && todayCairoStr > weekInfo.weekEnd) {
      liveTreasuryTx = [];
    }
    const rawMatchesActiveWeek = isRawDataMatchingCycle(
      rawData,
      weekInfo.weekStart,
      weekInfo.weekEnd
    );

    const rawOverrides = remoteOverrides
      ? syncRemoteOverridesToLocal(remoteOverrides, currentCycleId)
      : getUserOverrides();
    const { cleaned: overrides, changed: overridesPruned } = pruneExpiredNonPinnedOverrides(
      rawOverrides,
      currentCycleId,
      rawConfig
    );
    if (overridesPruned && typeof window !== "undefined") {
      try {
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(overrides));
      } catch (e) {}
    }

    const CASH_NAME = "عميل نقدي (كاش)";
    const rawCashCust = (rawData?.customers || []).find(
      (c: any) => c.customerName === CASH_NAME || String(c.customerName || "").includes("نقدي")
    );
    const rawCashSheet = rawMatchesActiveWeek
      ? (Number(rawCashCust?.collectedFromSheet) || 0)
      : 0;
    let baseCustomers: CashFlowCustomer[] = [];

    // Index master customer names from raw base data
    const masterNamesSet = new Set<string>();
    if (rawData?.masterCustomerNames && Array.isArray(rawData.masterCustomerNames)) {
      for (const name of rawData.masterCustomerNames) {
        masterNamesSet.add(normalizeArabicName(name));
      }
    }

    if (isSavedCycleValid && savedCycle) {
      // 1. REUSE ACTIVE CYCLE BASELINE - DO NOT RE-EXTRACT FROM RAW DATA!
      // This strictly enforces user rule:
      // "التحديث التلقائي قولت يحصل مرة واحدة بس بالنسبة للعملاء والمتوقع منهم وده لما نبدأ ف الاسبوع الجديد"
      // Expected amounts, pinned status, notes, added customers, and deleted customers remain strictly frozen!
      let hasAutoCorrected = false;
      baseCustomers = savedCycle.customers.map((c) => {
        const norm = c.normalizedName || normalizeArabicName(c.customerName);
        const masterCust = (rawData?.masterCustomers || []).find(
          (mc: any) =>
            mc.customerName === c.customerName ||
            normalizeArabicName(mc.customerName) === norm
        ) || (rawData?.customers || []).find(
          (rc: any) =>
            rc.customerName === c.customerName ||
            rc.normalizedName === norm
        );

        const liveDueDate = masterCust?.dueDate !== undefined ? masterCust.dueDate : (c.dueDate || "");
        const liveBalance = masterCust?.currentBalance !== undefined ? masterCust.currentBalance : c.currentBalance;

        const isPinned =
          getOverridePinned(overrides, c.customerName, rawConfig) ?? Boolean(c.isPinned);

        const overrideAmt = getOverrideFixedAmount(overrides, c.customerName, rawConfig, currentCycleId, isPinned);

        let expectedAmount =
          overrideAmt !== undefined
            ? overrideAmt
            : c.expectedAmount;

        const isCurrentWeekDue = Boolean(liveDueDate && liveDueDate >= weekInfo.weekStart && liveDueDate <= weekInfo.weekEnd);
        const isUnexpected = isCurrentWeekDue ? false : Boolean(c.isUnexpectedInflow);

        // Strict User Rule: If customer is due in a future week (> weekInfo.weekEnd) or is an unexpected inflow,
        // and is not pinned: expected amount MUST BE ZERO (0)!
        if (
          c.customerName !== CASH_NAME &&
          !c.customerName.includes("نقدي") &&
          !isPinned &&
          ((liveDueDate && liveDueDate > weekInfo.weekEnd) || isUnexpected)
        ) {
          expectedAmount = 0;
        }

        // Notes: Compare Excel sheet timestamp (generatedAt) vs explicit browser note edit timestamp
        // Whichever was updated more recently (Excel Master_Data vs manual browser edit) wins!
        const overrideNote = getOverrideNote(overrides, c.customerName);
        const noteEditTs = overrides.itemTimestamps?.[norm] || 0;
        const sheetGenTs = rawData?.generatedAt ? new Date(rawData.generatedAt).getTime() : 0;
        const useSheetOverOverride =
          masterCust?.notes !== undefined &&
          (overrideNote === undefined || (sheetGenTs > 0 && sheetGenTs > noteEditTs));
        let notes = useSheetOverOverride
          ? (masterCust.notes || "")
          : overrideNote !== undefined
          ? overrideNote
          : masterCust?.notes !== undefined
          ? masterCust.notes
          : c.notes || getOverrideNote(undefined, c.customerName, rawConfig) || "";

        // Strictly remove synthetic "سداد وارد غير متوقع" note as instructed by user!
        if (notes && notes.includes("سداد وارد غير متوقع")) {
          notes = "";
        }

        const isCashRow =
          c.customerName === CASH_NAME || String(c.customerName || "").includes("نقدي");
        const collectedFromSheet =
          isCashRow && rawMatchesActiveWeek && rawData && rawCashSheet === 0
            ? 0
            : rawMatchesActiveWeek
            ? Math.max(
                Number(c.collectedFromSheet) || 0,
                Number(masterCust?.collectedFromSheet) || 0
              )
            : Number(c.collectedFromSheet) || 0;

        return {
          ...c,
          currentBalance: liveBalance,
          dueDate: liveDueDate,
          expectedAmount,
          collectedFromSheet,
          notes,
          isPinned,
          collectedFromTreasury: 0,
          treasuryTransactions: [] as TreasuryIncomingTx[],
        };
      });

      if (hasAutoCorrected) {
        savedCycle.updatedAt = new Date().toISOString();
        saveActiveCycleState(savedCycle);
      }

      // Clean up any stale/erroneous unexpected customer that was falsely matched before (e.g. "مزرعة المهندس" instead of "مزرعه السلام")
      baseCustomers = baseCustomers.filter((c) => {
        if (
          c.customerName === "مزرعة المهندس" &&
          (c.isUnexpectedInflow || c.notes?.includes("سداد وارد غير متوقع"))
        ) {
          return false;
        }
        return true;
      });

      // User Rule (استثناء التواريخ): If customer's dueDate is postponed outside active week (> weekInfo.weekEnd) and has not paid:
      // They EXIT the active cycle completely!
      baseCustomers = baseCustomers.filter((c) => {
        if (c.customerName === CASH_NAME || c.customerName.includes("نقدي")) return true;
        if (c.isPinned) return true;
        const hasPaid = (c.collectedFromSheet > 0 || c.collectedFromTreasury > 0);
        if (c.dueDate && c.dueDate > weekInfo.weekEnd && !hasPaid) {
          return false; // POSTPONED TO FUTURE WEEK -> EXITS CURRENT CYCLE!
        }
        return true;
      });

      // Two-way sync: If any customer in Master_Data had their dueDate advanced INTO this active week (<= weekInfo.weekEnd),
      // OR they made an actual collection payment in sheet 'قبض' this week:
      // They ENTER the active cycle list immediately UNLESS explicitly deleted by user for this active week!
      const activeDeletedNormSet = new Set(
        (overrides.deletedCustomers || []).map((n) => normalizeArabicName(n))
      );
      for (const mc of rawData?.masterCustomers || []) {
        if (!mc.customerName) continue;
        const mcSheet = rawMatchesActiveWeek ? (Number(mc.collectedFromSheet) || 0) : 0;
        const hasPaidInSheet = mcSheet > 0;
        const isSettled = Boolean(mc.notes?.includes("عميل خالص") || mc.notes?.includes("تم التصفية") || mc.isKhalis);
        if (isSettled && !hasPaidInSheet) continue;
        if (mc.currentBalance < 5000 && !hasPaidInSheet) continue;

        const norm = normalizeArabicName(mc.customerName);
        if (
          activeDeletedNormSet.has(norm) ||
          (overrides.deletedCustomers || []).includes(mc.customerName)
        ) {
          continue; // User explicitly deleted this customer for this active week! DO NOT RE-ADD!
        }
        if (norm.includes("ريع نقل") || /^(ريع|نقل|سولار|مصاريف|مرتبات|كهرباء|مياه|صيانة|بوفيه|ادوات|ايجار|ايراد|ايرادات)$/.test(norm)) {
          continue;
        }
        const isAlreadyInBase = baseCustomers.some(
          (bc) => bc.customerName === mc.customerName || normalizeArabicName(bc.customerName) === norm
        );
        const qualifiesByDate = Boolean(mc.dueDate && mc.dueDate <= weekInfo.weekEnd);
        if (!isAlreadyInBase && (qualifiesByDate || hasPaidInSheet)) {
          const isCustPinned = Boolean(getOverridePinned(overrides, mc.customerName, rawConfig));
          const overrideAmt = getOverrideFixedAmount(overrides, mc.customerName, rawConfig, currentCycleId, isCustPinned);
          // If customer entered solely because they paid (unexpected / future due date), expectedAmount is strictly 0!
          const expAmt =
            overrideAmt !== undefined
              ? overrideAmt
              : (!qualifiesByDate && hasPaidInSheet ? 0 : mc.currentBalance);
          baseCustomers.push({
            index: baseCustomers.length + 1,
            customerName: mc.customerName,
            normalizedName: norm,
            currentBalance: mc.currentBalance,
            expectedAmount: Number(expAmt) || 0,
            collectedFromSheet: mcSheet,
            collectedFromTreasury: 0,
            totalCollected: mcSheet,
            dueDate: mc.dueDate,
            rate: 0,
            status: "لم يسدد",
            remaining: Number(expAmt) || 0,
            notes: mc.notes !== undefined ? mc.notes : (getOverrideNote(overrides, mc.customerName, rawConfig) || ""),
            isPinned: isCustPinned,
            isUnexpectedInflow: !qualifiesByDate && hasPaidInSheet,
            treasuryTransactions: [],
          });
        }
      }
    } else {
      // 2. INITIALIZE FRESH BASELINE FOR THE CYCLE (ONCE AT CYCLE START / RESET)
      baseCustomers = (rawData?.customers || []).map((c: any, idx: number) => {
        const name = c.customerName || "";
        const isPinned =
          getOverridePinned(overrides, name, rawConfig) ?? Boolean(c.isPinned ?? false);

        const overrideAmt = getOverrideFixedAmount(overrides, name, rawConfig, currentCycleId, isPinned);
        const masterCust = (rawData?.masterCustomers || []).find(
          (mc: any) =>
            mc.customerName === name ||
            normalizeArabicName(mc.customerName) === (c.normalizedName || normalizeArabicName(name))
        );
        const liveBal = masterCust?.currentBalance !== undefined ? Number(masterCust.currentBalance) : (Number(c.currentBalance) || 0);
        const expectedAmount =
          overrideAmt !== undefined
            ? overrideAmt
            : isPinned && c.expectedAmount !== undefined
            ? c.expectedAmount
            : c.expectedAmount !== undefined
            ? c.expectedAmount
            : liveBal;

        const overrideNote = getOverrideNote(overrides, name, rawConfig);
        const notes =
          masterCust?.notes !== undefined
            ? masterCust.notes
            : overrideNote !== undefined
            ? overrideNote
            : c.notes || "";

        return {
          index: idx + 1,
          customerName: name,
          normalizedName: c.normalizedName || normalizeArabicName(name),
          currentBalance: liveBal,
          expectedAmount: Number(expectedAmount) || 0,
          collectedFromSheet: rawMatchesActiveWeek ? (Number(c.collectedFromSheet) || 0) : 0,
          collectedFromTreasury: 0,
          totalCollected: rawMatchesActiveWeek ? (Number(c.collectedFromSheet) || 0) : 0,
          dueDate: masterCust?.dueDate !== undefined ? masterCust.dueDate : (c.dueDate || ""),
          rate: 0,
          status: "لم يسدد" as const,
          remaining: 0,
          notes,
          isPinned,
          treasuryTransactions: [] as TreasuryIncomingTx[],
        };
      });

      // Strict validation: Filter out < 5000, settled, and next-week unpaid customers
      baseCustomers = baseCustomers.filter((c) => {
        if (c.customerName === CASH_NAME || c.customerName.includes("نقدي")) return true;
        const hasPaid = ((c.collectedFromSheet || 0) > 0 || (c.collectedFromTreasury || 0) > 0);
        if (c.currentBalance < 5000 && !hasPaid && !c.isPinned) return false;
        if ((c.notes?.includes("عميل خالص") || c.notes?.includes("تم التصفية")) && !hasPaid && !c.isPinned) return false;
        const norm = normalizeArabicName(c.customerName);
        if (norm.includes("ريع نقل") || /^(ريع|نقل|سولار|مصاريف|مرتبات|كهرباء|مياه|صيانة|بوفيه|ادوات|ايجار|ايراد|ايرادات)$/.test(norm)) {
          return false;
        }
        if (masterNamesSet.size > 0 && !masterNamesSet.has(norm)) {
          return false;
        }

        const isDueThisWeekOrPast = !c.dueDate || c.dueDate <= weekInfo.weekEnd;

        if (!isSavedCycleValid && !isDueThisWeekOrPast && !hasPaid && !c.isPinned) {
          return false;
        }

        if (!isDueThisWeekOrPast && hasPaid && !c.isPinned) {
          const overrideAmt = getOverrideFixedAmount(overrides, c.customerName, rawConfig, currentCycleId, c.isPinned);
          if (overrideAmt !== undefined) {
            c.expectedAmount = overrideAmt;
          } else {
            c.expectedAmount = 0;
          }
        }

        return true;
      });

      // Rollover unpaid customers from genuinely previous cycle using their ACTUAL live Master_Data balance
      if (
        !options?.forceRefreshNonPinnedBaseline &&
        savedCycle &&
        savedCycle.weekEnd &&
        savedCycle.weekEnd < weekInfo.weekStart &&
        Array.isArray(savedCycle.customers)
      ) {
        const masterMap = new Map<string, any>();
        for (const mc of rawData?.masterCustomers || []) {
          if (mc.customerName) masterMap.set(normalizeArabicName(mc.customerName), mc);
        }
        for (const prevCust of savedCycle.customers) {
          const norm = prevCust.normalizedName || normalizeArabicName(prevCust.customerName);
          const alreadyIn = baseCustomers.some(
            (b) => b.customerName === prevCust.customerName || normalizeArabicName(b.customerName) === norm
          );
          if (alreadyIn) continue;

          const liveMaster = masterMap.get(norm);
          const actualBal = liveMaster?.currentBalance !== undefined
            ? Number(liveMaster.currentBalance)
            : (Number(prevCust.currentBalance) || 0);
          const actualDue = liveMaster?.dueDate !== undefined ? liveMaster.dueDate : (prevCust.dueDate || "");
          const actualNotes = liveMaster?.notes !== undefined ? liveMaster.notes : (prevCust.notes || "");
          const isKhalis = Boolean(liveMaster?.isKhalis || actualNotes.includes("عميل خالص") || actualNotes.includes("تم التصفية"));
          const isCustPinned = Boolean(getOverridePinned(overrides, prevCust.customerName, rawConfig) ?? prevCust.isPinned);

          if (isKhalis && !isCustPinned) continue;
          if (actualBal < 5000 && !isCustPinned) continue;
          if (actualDue && actualDue > weekInfo.weekEnd && !isCustPinned) continue;

          const remAmt = prevCust.remaining !== undefined ? prevCust.remaining : prevCust.expectedAmount;
          if (remAmt > 0 || isCustPinned) {
            const overrideAmt = getOverrideFixedAmount(overrides, prevCust.customerName, rawConfig, currentCycleId, isCustPinned);
            const carriedExpected =
              isCustPinned && overrideAmt !== undefined
                ? overrideAmt
                : isCustPinned
                ? prevCust.expectedAmount
                : Math.max(0, actualBal);

            baseCustomers.push({
              ...prevCust,
              index: baseCustomers.length + 1,
              currentBalance: actualBal,
              dueDate: actualDue,
              notes: getOverrideNote(overrides, prevCust.customerName, rawConfig) || actualNotes,
              isPinned: isCustPinned,
              expectedAmount: carriedExpected,
              collectedFromSheet: 0,
              collectedFromTreasury: 0,
              totalCollected: 0,
              remaining: carriedExpected,
              rate: carriedExpected > 0 ? 0 : 1,
              status: carriedExpected > 0 ? "لم يسدد" : "لا يوجد استحقاق",
              treasuryTransactions: [],
            });
          }
        }
      }
    }

    // Append user-added customers for this active week (updating live balance/due date from Master_Data)
    if (overrides.addedCustomers && overrides.addedCustomers.length > 0) {
      for (const ac of overrides.addedCustomers) {
        const norm = ac.normalizedName || normalizeArabicName(ac.customerName);
        if (
          !baseCustomers.some(
            (c) => c.customerName === ac.customerName || normalizeArabicName(c.customerName) === norm
          )
        ) {
          const masterCust = (rawData?.masterCustomers || []).find(
            (mc: any) =>
              mc.customerName === ac.customerName || normalizeArabicName(mc.customerName) === norm
          );
          const isCustPinned = Boolean(getOverridePinned(overrides, ac.customerName, rawConfig) ?? ac.isPinned);
          const overrideAmt = getOverrideFixedAmount(overrides, ac.customerName, rawConfig, currentCycleId, isCustPinned);
          const liveBal = masterCust?.currentBalance !== undefined ? Number(masterCust.currentBalance) : ac.currentBalance;
          baseCustomers.push({
            ...ac,
            index: baseCustomers.length + 1,
            currentBalance: liveBal,
            dueDate: masterCust?.dueDate !== undefined ? masterCust.dueDate : ac.dueDate,
            isPinned: isCustPinned,
            expectedAmount: overrideAmt !== undefined ? overrideAmt : ac.expectedAmount,
          });
        }
      }
    }

    // Filter out user-deleted customers for this active week (applied AFTER all additions so deleted customers never respawn)
    if (overrides.deletedCustomers && overrides.deletedCustomers.length > 0) {
      const deletedSet = new Set(
        overrides.deletedCustomers.map((n) => normalizeArabicName(n))
      );
      baseCustomers = baseCustomers.filter((c) => {
        const norm = c.normalizedName || normalizeArabicName(c.customerName);
        return !deletedSet.has(norm) && !overrides.deletedCustomers!.includes(c.customerName);
      });
    }
    // Ensure permanent Cash Customer exists and is pinned weekly
    let cashCust = baseCustomers.find(
      (c) => c.customerName === CASH_NAME || c.customerName.includes("نقدي")
    );
    if (!cashCust) {
      const expectedAmount =
        overrides.fixedAmounts?.[CASH_NAME] !== undefined
          ? overrides.fixedAmounts[CASH_NAME]
          : rawConfig?.fixedAmounts?.[CASH_NAME] !== undefined
          ? rawConfig.fixedAmounts[CASH_NAME]
          : 0;

      const notes =
        overrides.notes?.[CASH_NAME] !== undefined
          ? overrides.notes[CASH_NAME]
          : rawConfig?.notes?.[CASH_NAME] || "مبيعات وتحصيلات نقدية أسبوعية (كاش)";

      cashCust = {
        index: baseCustomers.length + 1,
        customerName: CASH_NAME,
        normalizedName: normalizeArabicName(CASH_NAME),
        currentBalance: 0,
        expectedAmount: Number(expectedAmount) || 0,
        collectedFromSheet: rawCashSheet,
        collectedFromTreasury: 0,
        totalCollected: rawCashSheet,
        dueDate: "",
        rate: expectedAmount > 0 ? 0 : 1,
        status: expectedAmount > 0 ? "لم يسدد" : "مكتمل",
        remaining: 0,
        notes,
        isPinned: true,
        treasuryTransactions: [],
      };
      baseCustomers.push(cashCust);
    } else {
      cashCust.isPinned = true;
      if (rawCashSheet > 0) {
        cashCust.collectedFromSheet = Math.max(cashCust.collectedFromSheet || 0, rawCashSheet);
      }
    }

    // Determine active week cycle boundaries for treasury transaction isolation
    const effectiveWeekStart = (isSavedCycleValid && savedCycle?.weekStart) ? savedCycle.weekStart : weekInfo.weekStart;
    const effectiveWeekEnd = (isSavedCycleValid && savedCycle?.weekEnd) ? savedCycle.weekEnd : weekInfo.weekEnd;

    // Track signatures of treasury transactions from genuinely previous/archived cycles
    const archivedTxSet = new Set<string>(
      Array.isArray(savedCycle?.archivedTxSignatures) ? savedCycle.archivedTxSignatures : []
    );
    if (savedCycle && savedCycle.weekEnd && savedCycle.weekEnd < weekInfo.weekStart) {
      // ONLY seal transactions that genuinely belong to an old, archived past week!
      for (const c of savedCycle.customers || []) {
        for (const tx of c.treasuryTransactions || []) {
          const txDate = tx.date || savedCycle.weekEnd;
          if (txDate < weekInfo.weekStart) {
            const sig = `${txDate}_${tx.description}_${tx.amount}_${tx.type}`;
            archivedTxSet.add(sig);
          }
        }
      }
    }

    // Build multi-day cumulative weekly treasury transactions pool for this active cycle
    // (Accumulates transactions across Wednesday through Tuesday so daily rollover never wipes previous days!)
    const weeklyTxMap = new Map<string, TreasuryIncomingTx>();
    const weeklyTxSources = new Map<string, "raw" | "live">();
    const usedReceipts = new Set<string>();
    const isSyntheticReceipt = (r: string) =>
      !r || r.startsWith("live_") || r.startsWith("raw_");

    const addTxToWeeklyPool = (tx: TreasuryIncomingTx, sourceTag: "raw" | "live") => {
      if (!tx) return;
      let amt = Number(tx.amount) || 0;
      if (amt <= 0) return;
      const desc = String(tx.description || "").trim();
      if (!desc) return;
      const typ = String(tx.type || "").trim();
      let d = String(tx.date || "").trim();

      // Ensure transaction belongs strictly to this active week window if date is present
      if (d) {
        if (d < effectiveWeekStart || d > effectiveWeekEnd) return;
      }

      const receiptNo = String(tx.receipt || "").trim();
      const isNormCash = /^(نقدي|نقدى|كاش|عميل نقدي|عميل نقدى)$/.test(desc);
      const resolvedDesc = resolveTreasuryCustomerAlias(desc);
      const normDesc = isNormCash ? "نقدي" : normalizeArabicName(resolvedDesc);

      // Strictly exclude non-customer internal transactions like "النور نقدية" / "النور نقديه"
      if (
        normDesc.includes("النور نقد") ||
        normDesc.includes("نقديه النور") ||
        normDesc.includes("نقدية النور") ||
        normDesc.includes("نقدي النور") ||
        normDesc === "النور" ||
        normDesc === "معلف النور"
      ) {
        return;
      }

      // Only deduplicate across DIFFERENT sources (or exact identical authentic system receipts).
      // Two distinct rows in the same source (e.g. same customer paying 50,000 twice in one day)
      // must BOTH be kept!
      for (const [existingSig, existing] of weeklyTxMap.entries()) {
        if (
          receiptNo &&
          !isSyntheticReceipt(receiptNo) &&
          existing.receipt === receiptNo
        ) {
          if (isBankPayment(typ, desc)) {
            existing.type = typ || "بنك";
          }
          return;
        }
        if (weeklyTxSources.get(existingSig) === sourceTag) {
          continue;
        }
        const existDate = (existing.date || effectiveWeekStart).trim();
        const curDate = (d || effectiveWeekStart).trim();
        if (existDate !== curDate) continue;

        const existIsCash = /^(نقدي|نقدى|كاش|عميل نقدي|عميل نقدى)$/.test(existing.description);
        const existResolved = resolveTreasuryCustomerAlias(existing.description);
        const existNormDesc = existIsCash ? "نقدي" : normalizeArabicName(existResolved);
        const isSameCustomer = (isNormCash && existIsCash) || (existNormDesc === normDesc);

        if (isSameCustomer && Math.abs(existing.amount - amt) < 1) {
          if (existing.receipt && receiptNo && existing.receipt !== receiptNo) {
            if (isNormCash) continue;
            if (!isSyntheticReceipt(existing.receipt) && !isSyntheticReceipt(receiptNo)) {
              continue;
            }
          }
          if (receiptNo && !existing.receipt) {
            existing.receipt = receiptNo;
          }
          if (isBankPayment(typ, desc)) {
            existing.type = typ || "بنك";
          }
          return;
        }
      }

      const useAuthenticKey = Boolean(receiptNo && !isSyntheticReceipt(receiptNo));
      const sig = useAuthenticKey
        ? `rcpt_${receiptNo}`
        : `${d || effectiveWeekStart}_${normDesc}_${amt}_${weeklyTxMap.size}`;

      // A transaction belonging to the current active week can NEVER be dropped by archivedTxSet!
      const isCurrentWeek = (!d || (d >= effectiveWeekStart && d <= effectiveWeekEnd));
      if (!isCurrentWeek && archivedTxSet.has(sig)) return;

      const txObj: TreasuryIncomingTx = {
        amount: amt,
        description: desc,
        type: typ,
        date: d || effectiveWeekStart,
      };
      if (receiptNo) {
        txObj.receipt =
          !useAuthenticKey && usedReceipts.has(receiptNo)
            ? `${receiptNo}__${weeklyTxMap.size}`
            : receiptNo;
        usedReceipts.add(txObj.receipt);
      }
      weeklyTxMap.set(sig, txObj);
      weeklyTxSources.set(sig, sourceTag);
    };

    // 1. Determine date(s) of live feed if present
    const liveReportDate = (liveTreasuryTx && liveTreasuryTx.length > 0 && liveTreasuryTx[0].date)
      ? liveTreasuryTx[0].date.trim()
      : "";
    const liveDatesSet = new Set<string>(
      (liveTreasuryTx || []).map((t) => String(t?.date || "").trim()).filter(Boolean)
    );
    if (liveReportDate) liveDatesSet.add(liveReportDate);

    // 1a. Rule (ب) تجميد الأيام السابقة: From cashflow_data.json, load past days of the active week (frozen)
    if (Array.isArray(rawData?.weeklyTreasuryTransactions)) {
      rawData.weeklyTreasuryTransactions.forEach((tx: any, idx: number) => {
        const txDate = String(tx.date || "").trim();
        // Rule (أ) Fresh Snapshot لليوم الحالي: If live feed is active for liveReportDate, skip cached copy of that day
        if (liveTreasuryTx && liveTreasuryTx.length > 0 && txDate && liveDatesSet.has(txDate)) {
          return;
        }
        const txCopy = { ...tx };
        if (!txCopy.receipt) {
          txCopy.receipt = `raw_${txCopy.date || "tx"}_${idx}`;
        }
        addTxToWeeklyPool(txCopy, "raw");
      });
    }

    // 1b. Rule (أ) Fresh Snapshot لليوم الحالي: Take current live incoming transactions,
    // dropping ONLY carried-over copies (multiset prefix / previous-day budget) so a new
    // same-day payment with identical (name, amount) is NEVER dropped.
    if (Array.isArray(liveTreasuryTx) && liveTreasuryTx.length > 0) {
      const isGenericCashTx = (rawDesc: string) =>
        /^(نقدي|نقدى|كاش|عميل نقدي|عميل نقدى)$/.test(rawDesc.trim());
      const carryoverKey = (tx: { description?: unknown; amount?: unknown }) => {
        const rawDesc = String(tx.description || "").trim();
        const isCash = isGenericCashTx(rawDesc);
        const norm = isCash
          ? "نقدي"
          : normalizeArabicName(resolveTreasuryCustomerAlias(rawDesc));
        return `${norm}_${Math.round((Number(tx.amount) || 0) * 100)}`;
      };

      const earlierCounts = new Map<string, number>();
      let prevDate = "";
      for (const existing of weeklyTxMap.values()) {
        const exDate = String(existing.date || "").trim();
        if (!liveReportDate || !exDate || exDate < liveReportDate) {
          const k = carryoverKey(existing);
          earlierCounts.set(k, (earlierCounts.get(k) || 0) + 1);
          if (exDate && (!liveReportDate || exDate < liveReportDate) && exDate > prevDate) {
            prevDate = exDate;
          }
        }
      }
      const prevDateCounts = new Map<string, number>();
      if (prevDate) {
        for (const existing of weeklyTxMap.values()) {
          if (String(existing.date || "").trim() === prevDate) {
            const k = carryoverKey(existing);
            prevDateCounts.set(k, (prevDateCounts.get(k) || 0) + 1);
          }
        }
      }

      const liveKeys = liveTreasuryTx.map((tx) => carryoverKey(tx));
      const skipIndices = new Set<number>();

      // Check 1: contiguous carried-over prefix at start of sheet
      const prefixRem = new Map(earlierCounts);
      let prefixEnd = 0;
      let prefixNonCash = 0;
      for (let i = 0; i < liveTreasuryTx.length; i++) {
        const k = liveKeys[i];
        const rem = prefixRem.get(k) || 0;
        if (rem > 0) {
          prefixRem.set(k, rem - 1);
          prefixEnd = i + 1;
          if (!isGenericCashTx(String(liveTreasuryTx[i]?.description || ""))) {
            prefixNonCash++;
          }
        } else {
          break;
        }
      }
      if (prefixEnd >= 3 || (prefixEnd >= 2 && prefixNonCash >= 1)) {
        for (let i = 0; i < prefixEnd; i++) {
          skipIndices.add(i);
        }
      } else if (prevDateCounts.size > 0) {
        // Check 2: non-prefix majority carry-over from immediately preceding date (budgeted per key)
        const prevRem = new Map(prevDateCounts);
        const matchedIndices: number[] = [];
        let matchedNonCash = 0;
        for (let i = 0; i < liveTreasuryTx.length; i++) {
          const k = liveKeys[i];
          const rem = prevRem.get(k) || 0;
          if (rem > 0) {
            prevRem.set(k, rem - 1);
            matchedIndices.push(i);
            if (!isGenericCashTx(String(liveTreasuryTx[i]?.description || ""))) {
              matchedNonCash++;
            }
          }
        }
        if (
          matchedIndices.length >= 2 &&
          matchedIndices.length / liveTreasuryTx.length > 0.5 &&
          (matchedNonCash >= 1 || matchedIndices.length >= 3)
        ) {
          for (const idx of matchedIndices) {
            skipIndices.add(idx);
          }
        }
      }

      liveTreasuryTx.forEach((tx: any, idx: number) => {
        if (skipIndices.has(idx)) {
          return;
        }
        const txCopy = { ...tx };
        if (!txCopy.receipt) {
          txCopy.receipt = `live_${txCopy.date || "tx"}_${idx}`;
        }
        addTxToWeeklyPool(txCopy, "live");
      });
    }

    const cycleTreasuryTx = Array.from(weeklyTxMap.values());

    // Match live Treasury incoming transactions with customers
    const unmatchedTreasuryTx: TreasuryIncomingTx[] = [];

    // Pre-sort Tier 1 customers ONCE before the matching loop (prioritizing customers with expected amounts)
    const tier1Customers = [...baseCustomers].sort((a, b) => {
      const aExp = (a.expectedAmount || 0) > 0 ? 1 : 0;
      const bExp = (b.expectedAmount || 0) > 0 ? 1 : 0;
      return bExp - aExp;
    });

    // Pre-build fast O(1) exact normalized index for Master Data names
    const masterExactNormMap = new Map<string, string>();
    if (rawData?.masterCustomerNames && Array.isArray(rawData.masterCustomerNames)) {
      for (const mName of rawData.masterCustomerNames) {
        const n = normalizeArabicName(mName);
        if (n && !masterExactNormMap.has(n)) {
          masterExactNormMap.set(n, mName);
        }
      }
    }

    const todayStr = new Date().toISOString().split("T")[0];

    const masterListAll = Array.isArray(rawData?.masterCustomers) && rawData.masterCustomers.length > 0
      ? rawData.masterCustomers
      : (rawData?.masterCustomerNames || []).map((n: string) => ({ customerName: n }));

    const masterMetaMap = new Map<string, any>();
    for (const mc of masterListAll) {
      if (mc?.customerName) {
        masterMetaMap.set(normalizeArabicName(mc.customerName), mc);
      }
    }

    const getDateDiffMs = (dStr: string | undefined, refDate: string) => {
      if (!dStr || dStr.length < 10) return Number.MAX_SAFE_INTEGER;
      const d = new Date(dStr.slice(0, 10)).getTime();
      const t = new Date(refDate.slice(0, 10)).getTime();
      return isNaN(d) || isNaN(t) ? Number.MAX_SAFE_INTEGER : Math.abs(d - t);
    };

    const isActiveDebtor = (bal: number, exp: number, notes?: string, isKhalis?: boolean) => {
      const settled = Boolean(isKhalis || notes?.includes("عميل خالص") || notes?.includes("تم التصفية"));
      return !settled && (exp > 0 || bal > 0);
    };

    for (const tx of cycleTreasuryTx) {
      let matched = false;
      const txDate = tx.date || liveReportDate || todayStr;

      // Evaluate match confidence globally across BOTH Tier 1 (active week) and Tier 2 (Master_Data)
      // so a weaker partial/prefix match in Tier 1 can never steal a payment from a stronger exact match in Tier 2!
      const tier1Scored = tier1Customers
        .map((c) => ({ cust: c, score: scoreTreasuryMatch(tx.description, c.customerName) }))
        .filter((item) => item.score > 0);
      const bestTier1Score = tier1Scored.reduce((m, item) => Math.max(m, item.score), 0);

      let bestTier2Score = 0;
      const tier2Scored: Array<{ mc: any; score: number }> = [];
      for (const mc of masterListAll) {
        if (!mc?.customerName) continue;
        const s = scoreTreasuryMatch(tx.description, mc.customerName);
        if (s > 0) {
          tier2Scored.push({ mc, score: s });
          if (s > bestTier2Score) bestTier2Score = s;
        }
      }

      const bestGlobalScore = Math.max(bestTier1Score, bestTier2Score);

      // Ambiguity Guard (FLEXIBLE): a partial/weak match (score < 85) tied between
      // 2+ distinct active debtors used to be dropped to unmatched — that is how
      // real payments kept disappearing from "المحصل" while staying in "وارد الخزينة".
      // Now the tie is broken with amount/due-date evidence first; only a tie that
      // evidence CANNOT break stays unmatched, and it keeps the best candidate as
      // a suggestion (tx.suggestedCustomer) for a human to confirm — never a
      // silent assignment to a possibly wrong customer.
      let guardWinnerNorm: string | null = null;
      if (bestGlobalScore > 0 && bestGlobalScore < 85) {
        const tiedCandidates = new Map<
          string,
          { active: boolean; sheetMatch: boolean; evidence: number; name: string }
        >();
        for (const item of tier1Scored) {
          if (item.score !== bestGlobalScore) continue;
          const normK = normalizeArabicName(item.cust.customerName);
          const meta = masterMetaMap.get(normK);
          const active = isActiveDebtor(
            Number(item.cust.currentBalance) || 0,
            Number(item.cust.expectedAmount) || 0,
            item.cust.notes,
            meta?.isKhalis
          );
          const sheetMatch = Math.abs((item.cust.collectedFromSheet || 0) - tx.amount) < 1;
          const evidence = treasuryEvidenceScore(tx.amount, txDate, item.cust, weekInfo.weekStart, weekInfo.weekEnd);
          tiedCandidates.set(normK, { active, sheetMatch, evidence, name: item.cust.customerName });
        }
        for (const item of tier2Scored) {
          if (item.score !== bestGlobalScore) continue;
          const normK = normalizeArabicName(item.mc.customerName);
          if (tiedCandidates.has(normK)) continue;
          const active = isActiveDebtor(
            Number(item.mc.currentBalance) || 0,
            0,
            item.mc.notes,
            item.mc.isKhalis
          );
          const sheetMatch = Math.abs((Number(item.mc.collectedFromSheet) || 0) - tx.amount) < 1;
          const evidence = treasuryEvidenceScore(
            tx.amount,
            txDate,
            { ...item.mc, expectedAmount: Number(item.mc.currentBalance) || 0 },
            weekInfo.weekStart,
            weekInfo.weekEnd
          );
          tiedCandidates.set(normK, { active, sheetMatch, evidence, name: item.mc.customerName });
        }

        const hasUniqueSheetMatch = Array.from(tiedCandidates.values()).filter((v) => v.sheetMatch).length === 1;
        const activeCount = Array.from(tiedCandidates.values()).filter((v) => v.active).length;
        if (!hasUniqueSheetMatch && (activeCount >= 2 || (activeCount === 0 && tiedCandidates.size >= 2))) {
          const ranked = Array.from(tiedCandidates.entries())
            .map(([key, v]) => ({ key, ...v }))
            .sort((a, b) => b.evidence - a.evidence || Number(b.sheetMatch) - Number(a.sheetMatch));
          const top = ranked[0];
          const second = ranked[1];
          if (top && second && top.evidence - second.evidence >= 5) {
            // Evidence breaks the tie: restrict the assignment below to this winner.
            guardWinnerNorm = top.key;
          } else {
            // Evidence cannot break the tie: keep the best candidate as a SUGGESTION
            // on the unmatched transaction instead of silently assigning it.
            tx.suggestedCustomer = top?.name;
            tx.matchConfidence = bestGlobalScore;
            tx.matchSource = "suggested";
            unmatchedTreasuryTx.push(tx);
            continue;
          }
        }
      }

      // Only allow Tier 1 to claim the payment when no Master_Data customer has a strictly higher match score,
      // and for partial/weak matches (< 85), don't let an inactive Tier 1 ghost block an active Tier 2 debtor.
      let candidateCusts =
        bestTier1Score > 0 && bestTier1Score >= bestTier2Score
          ? tier1Scored.filter((item) => item.score === bestTier1Score).map((item) => item.cust)
          : [];

      // FLEXIBLE: if the Ambiguity Guard's evidence tiebreak picked a winner,
      // restrict Tier 1 claiming to that winner only.
      if (guardWinnerNorm) {
        candidateCusts = candidateCusts.filter(
          (c) => normalizeArabicName(c.customerName) === guardWinnerNorm
        );
      }

      if (bestTier1Score < 85 && candidateCusts.length > 0) {
        const tier1HasActive = candidateCusts.some((c) => {
          const meta = masterMetaMap.get(normalizeArabicName(c.customerName));
          return isActiveDebtor(Number(c.currentBalance) || 0, Number(c.expectedAmount) || 0, c.notes, meta?.isKhalis);
        });
        const tier2HasActive = tier2Scored.some(
          (item) =>
            item.score === bestTier1Score &&
            isActiveDebtor(Number(item.mc.currentBalance) || 0, 0, item.mc.notes, item.mc.isKhalis)
        );
        if (!tier1HasActive && tier2HasActive) {
          candidateCusts = [];
        }
      }

      let prioritizedCandidates = candidateCusts;
      if (candidateCusts.length > 1) {
        prioritizedCandidates = [...candidateCusts].sort((a, b) => {
          const cleanDesc = cleanCustomerMatchingName(resolveTreasuryCustomerAlias(tx.description));
          const cleanA = cleanCustomerMatchingName(a.customerName);
          const cleanB = cleanCustomerMatchingName(b.customerName);
          const aExact = (cleanA === cleanDesc || a.customerName === resolveTreasuryCustomerAlias(tx.description)) ? 1 : 0;
          const bExact = (cleanB === cleanDesc || b.customerName === resolveTreasuryCustomerAlias(tx.description)) ? 1 : 0;
          if (bExact !== aExact) return bExact - aExact;

          // FLEXIBLE: amount/due-date evidence outranks the remaining tiebreaks.
          const aEv = treasuryEvidenceScore(tx.amount, txDate, a, weekInfo.weekStart, weekInfo.weekEnd);
          const bEv = treasuryEvidenceScore(tx.amount, txDate, b, weekInfo.weekStart, weekInfo.weekEnd);
          if (bEv !== aEv) return bEv - aEv;

          const aSheetMatch = Math.abs((a.collectedFromSheet || 0) - tx.amount) < 1 ? 1 : 0;
          const bSheetMatch = Math.abs((b.collectedFromSheet || 0) - tx.amount) < 1 ? 1 : 0;
          if (bSheetMatch !== aSheetMatch) return bSheetMatch - aSheetMatch;

          const aExp = (a.expectedAmount || 0) > 0 ? 1 : 0;
          const bExp = (b.expectedAmount || 0) > 0 ? 1 : 0;
          if (bExp !== aExp) return bExp - aExp;

          const aMeta = masterMetaMap.get(normalizeArabicName(a.customerName));
          const bMeta = masterMetaMap.get(normalizeArabicName(b.customerName));
          const aActive = isActiveDebtor(Number(a.currentBalance) || 0, 0, a.notes, aMeta?.isKhalis) ? 1 : 0;
          const bActive = isActiveDebtor(Number(b.currentBalance) || 0, 0, b.notes, bMeta?.isKhalis) ? 1 : 0;
          if (bActive !== aActive) return bActive - aActive;

          const aDiff = getDateDiffMs(a.dueDate, txDate);
          const bDiff = getDateDiffMs(b.dueDate, txDate);
          if (aDiff !== bDiff) return aDiff - bDiff;

          return (Number(b.currentBalance) || 0) - (Number(a.currentBalance) || 0);
        });
      }

      for (const cust of prioritizedCandidates) {
        // Prevent attaching duplicate transaction with same amount and date to the same customer
        const isCash = isCashNorm(normalizeArabicName(cust.customerName));
        const alreadyHasTx = (cust.treasuryTransactions || []).some((t) => {
          if (t.receipt && tx.receipt) {
            return t.receipt === tx.receipt;
          }
          if (isCash) {
            return false;
          }
          return (
            (t.date === tx.date || !t.date || !tx.date) &&
            Math.abs(t.amount - tx.amount) < 1
          );
        });
        if (alreadyHasTx) {
          matched = true;
          break;
        }
        cust.collectedFromTreasury += tx.amount;
        cust.treasuryTransactions = cust.treasuryTransactions || [];
        cust.treasuryTransactions.push(tx);
        tx.matchedCustomer = cust.customerName;
        tx.matchConfidence = bestGlobalScore;
        tx.matchSource =
          bestGlobalScore >= 85 ? "exact" : guardWinnerNorm ? "evidence" : "flexible";
        matched = true;
        break;
      }

      // Tier 2: Highest-scoring Master_Data match
      if (!matched) {
        const resolvedTxDesc = resolveTreasuryCustomerAlias(tx.description);
        const normTxDesc = normalizeArabicName(resolvedTxDesc);
        let matchedMasterName = masterExactNormMap.get(normTxDesc) || "";

        if (!matchedMasterName && tier2Scored.length > 0) {
          const sortedTier2 = [...tier2Scored].sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            // FLEXIBLE: amount/due-date evidence outranks balance when scores tie.
            // A guard winner (evidence tiebreak) is preferred above all else.
            if (guardWinnerNorm) {
              const aW = normalizeArabicName(a.mc.customerName) === guardWinnerNorm ? 1 : 0;
              const bW = normalizeArabicName(b.mc.customerName) === guardWinnerNorm ? 1 : 0;
              if (bW !== aW) return bW - aW;
            }
            const aEv = treasuryEvidenceScore(
              tx.amount, txDate,
              { ...a.mc, expectedAmount: Number(a.mc.currentBalance) || 0 },
              weekInfo.weekStart, weekInfo.weekEnd
            );
            const bEv = treasuryEvidenceScore(
              tx.amount, txDate,
              { ...b.mc, expectedAmount: Number(b.mc.currentBalance) || 0 },
              weekInfo.weekStart, weekInfo.weekEnd
            );
            if (bEv !== aEv) return bEv - aEv;
            const aBal = Number(a.mc.currentBalance) || 0;
            const bBal = Number(b.mc.currentBalance) || 0;
            const aActive = isActiveDebtor(aBal, 0, a.mc.notes, a.mc.isKhalis) ? 1 : 0;
            const bActive = isActiveDebtor(bBal, 0, b.mc.notes, b.mc.isKhalis) ? 1 : 0;
            if (bActive !== aActive) return bActive - aActive;

            const aDiff = getDateDiffMs(a.mc.dueDate, txDate);
            const bDiff = getDateDiffMs(b.mc.dueDate, txDate);
            if (aDiff !== bDiff) return aDiff - bDiff;

            return bBal - aBal;
          });

          matchedMasterName = sortedTier2[0].mc.customerName;
        }

        const validCustName = matchedMasterName;
        const normValid = normalizeArabicName(validCustName);

        // STRICT REQUIREMENT: Only accept if it is an authentic customer from Master Data!
        // Never convert accounting entries or non-customer descriptions (like "ريع نقل", "سولار", "مصاريف") into customers!
        const isMasterCustomer =
          validCustName &&
          !normValid.includes("ريع نقل") &&
          !/^(ريع|ريع نقل|نقل|سولار|مصاريف|مرتبات|كهرباء|مياه|صيانة|بوفيه|ادوات|ايجار|ايراد|ايرادات)$/.test(normValid) &&
          (masterNamesSet.size === 0 || masterNamesSet.has(normValid));

        if (isMasterCustomer) {
          const existingInBase = baseCustomers.find(
            (c) => normalizeArabicName(c.customerName) === normValid
          );
          if (existingInBase) {
            const alreadyHasTx = (existingInBase.treasuryTransactions || []).some((t) => {
              if (t.receipt && tx.receipt) {
                return t.receipt === tx.receipt;
              }
              return (
                (t.date === tx.date || !t.date || !tx.date) &&
                Math.abs(t.amount - tx.amount) < 1
              );
            });
            if (!alreadyHasTx) {
              existingInBase.collectedFromTreasury += tx.amount;
              existingInBase.treasuryTransactions = existingInBase.treasuryTransactions || [];
              existingInBase.treasuryTransactions.push(tx);
            }
            tx.matchedCustomer = existingInBase.customerName;
            tx.matchConfidence = bestGlobalScore;
            tx.matchSource =
              bestGlobalScore >= 85 ? "exact" : guardWinnerNorm ? "evidence" : "flexible";
            matched = true;
          } else {
            const custName = validCustName;
            const matchedMasterCust = rawData?.masterCustomers?.find(
              (m: any) => normalizeArabicName(m.customerName) === normValid
            );
            const currentBal = matchedMasterCust?.currentBalance !== undefined
              ? Number(matchedMasterCust.currentBalance)
              : 0;
            const dueDate = matchedMasterCust?.dueDate || "";

            // STRICT USER REQUIREMENT:
            // "المفروض العميل النقدي ف قايمة الكاش فلو يستقل بذاته زي مهو بنفس طريقة عرضه
            // لكن لما عملاء تيجي وهي مكنتش ف الكاش فلو تدخل ب اسمها عادي ولكن بمتوقع صفر"
            const isCustPinned = Boolean(
              getOverridePinned(overrides, custName, rawConfig) ?? false
            );
            const overrideAmt = getOverrideFixedAmount(overrides, custName, rawConfig, currentCycleId, isCustPinned);
            const expectedAmount = isCustPinned
              ? (overrideAmt ?? 0)
              : 0; // Strictly 0 for unexpected inflow!

            let notes =
              matchedMasterCust?.notes !== undefined
                ? matchedMasterCust.notes
                : overrides.notes?.[custName] !== undefined
                ? overrides.notes[custName]
                : rawConfig?.notes?.[custName] || "";
            if (notes.includes("سداد وارد غير متوقع")) {
              notes = "";
            }

            const newCust: CashFlowCustomer = {
              index: baseCustomers.length + 1,
              customerName: custName,
              normalizedName: normValid,
              currentBalance: currentBal,
              expectedAmount,
              collectedFromSheet: 0,
              collectedFromTreasury: tx.amount,
              totalCollected: tx.amount,
              dueDate,
              rate: 1,
              status: "مكتمل",
              remaining: 0,
              notes,
              isPinned: Boolean(
                overrides.pinnedStatus?.[custName] !== undefined
                  ? overrides.pinnedStatus[custName]
                  : rawConfig?.pinnedCustomers?.[custName] ?? false
              ),
              isUnexpectedInflow: !(dueDate && dueDate >= weekInfo.weekStart && dueDate <= weekInfo.weekEnd),
              treasuryTransactions: [tx],
            };

            baseCustomers.push(newCust);
            tx.matchedCustomer = custName;
            tx.matchConfidence = bestGlobalScore;
            tx.matchSource =
              bestGlobalScore >= 85 ? "exact" : guardWinnerNorm ? "evidence" : "flexible";
            matched = true;
          }
        } else {
          // ONLY if it does not match ANY authentic customer, check if it's purely generic cash:
          // e.g. "نقدي", "نقدى", "كاش", "عميل نقدي", "عميل نقدى"
          const isGenericCash = /^(نقدي|نقدى|كاش|عميل نقدي|عميل نقدى|عميل كاش|مبيعات نقدية|مبيعات نقدي)$/.test(normTxDesc);

          if (isGenericCash) {
            cashCust.collectedFromTreasury += tx.amount;
            cashCust.treasuryTransactions = cashCust.treasuryTransactions || [];
            cashCust.treasuryTransactions.push(tx);
            tx.matchedCustomer = cashCust.customerName;
            tx.matchConfidence = bestGlobalScore;
            tx.matchSource = "cash";
            matched = true;
          }
        }
      }

      if (!matched) {
        unmatchedTreasuryTx.push(tx);
      }
    }

    // Remove stale zero-expected, sub-5000/settled unpaid rows that only existed in savedCycle from prior mis-matches
    const manualAddedNormSet = new Set(
      (overrides.addedCustomers || []).map((ac) => ac.normalizedName || normalizeArabicName(ac.customerName))
    );
    baseCustomers = baseCustomers.filter((c) => {
      if (c.customerName === CASH_NAME || c.customerName.includes("نقدي")) return true;
      if (c.isPinned) return true;
      const normC = c.normalizedName || normalizeArabicName(c.customerName);
      if (manualAddedNormSet.has(normC)) return true;
      const hasPaid = (c.collectedFromTreasury || 0) > 0 || (c.collectedFromSheet || 0) > 0;
      if (hasPaid) return true;
      const meta = masterMetaMap.get(normC);
      const isSettled = Boolean(meta?.isKhalis || c.notes?.includes("عميل خالص") || c.notes?.includes("تم التصفية"));
      if (isSettled) return false;
      if ((c.expectedAmount || 0) === 0 && (Number(c.currentBalance) || 0) < 5000) return false;
      if ((c.expectedAmount || 0) === 0 && c.isUnexpectedInflow) return false;
      return true;
    });

    // Re-index remaining customers 1..N
    baseCustomers.forEach((c, idx) => {
      c.index = idx + 1;
    });

    // Recalculate each customer's final status & remaining
    let totalExpected = 0;
    let totalCollected = 0;
    let collectedFromSheet = 0;
    let collectedFromTreasury = 0;
    let overdueCount = 0;

    for (const cust of baseCustomers) {
      // Avoid double-counting when treasury transactions already represent the sheet collection
      // (single matching tx, total treasAmt equal to sheetAmt, any single day's sum equal to sheetAmt, or Cash customer cumulative receipts)
      const sheetAmt = Number(cust.collectedFromSheet) || 0;
      const treasAmt = Number(cust.collectedFromTreasury) || 0;
      const treasTxs = cust.treasuryTransactions || [];

      const isCashCust =
        cust.customerName === "عميل نقدي (كاش)" ||
        cust.customerName === "نقدي كاش" ||
        cust.customerName.includes("نقدي");

      const hasMatchingTreasTx =
        Math.abs(treasAmt - sheetAmt) < 1 ||
        treasTxs.some((tx) => Math.abs((Number(tx.amount) || 0) - sheetAmt) < 1) ||
        (() => {
          const byDate = new Map<string, number>();
          for (const tx of treasTxs) {
            const d = tx.date || "";
            byDate.set(d, (byDate.get(d) || 0) + (Number(tx.amount) || 0));
          }
          for (const daySum of byDate.values()) {
            if (Math.abs(daySum - sheetAmt) < 1) return true;
          }
          return false;
        })();

      if (sheetAmt > 0 && treasAmt > 0) {
        if (isCashCust) {
          cust.totalCollected = Math.max(treasAmt, sheetAmt);
        } else if (hasMatchingTreasTx) {
          cust.totalCollected = treasAmt;
        } else {
          cust.totalCollected = treasAmt + sheetAmt;
        }
      } else {
        cust.totalCollected = sheetAmt + treasAmt;
      }

      // Special rule for Cash customer: always increase expectedAmount so incoming is exactly identical to expected!

      if (isCashCust) {
        cust.expectedAmount = Math.max(cust.expectedAmount || 0, cust.totalCollected);
      }

      const isCurrentWeek = Boolean(cust.dueDate && cust.dueDate >= weekInfo.weekStart && cust.dueDate <= weekInfo.weekEnd);
      const isUnexpected = isCurrentWeek ? false : Boolean(cust.isUnexpectedInflow);

      // Strict User Rule: "لو عميل كان مش ف القائمة وسدد فلوس نازلها ف القائمة باسمه ولكن المتوقع بتاعه يكون صفر"
      // If customer is due in a future week (> weekInfo.weekEnd) or is an unexpected inflow, their expectedAmount MUST BE 0!
      if (
        !isCashCust &&
        !cust.isPinned &&
        ((cust.dueDate && cust.dueDate > weekInfo.weekEnd) || isUnexpected)
      ) {
        cust.expectedAmount = 0;
      }

      cust.remaining = Math.max(0, cust.expectedAmount - cust.totalCollected);
      cust.rate =
        cust.expectedAmount > 0
          ? cust.totalCollected / cust.expectedAmount
          : cust.totalCollected > 0
          ? 1
          : 0;

      if (cust.expectedAmount === 0) {
        cust.status = cust.totalCollected > 0 ? "مكتمل" : "لا يوجد استحقاق";
      } else if (cust.totalCollected >= cust.expectedAmount) {
        cust.status = "مكتمل";
      } else if (cust.totalCollected > 0) {
        cust.status = "جزئي";
      } else {
        cust.status = "لم يسدد";
      }

      if (cust.dueDate && cust.dueDate < todayStr && cust.remaining > 0 && (cust.rate || 0) < 0.9) {
        overdueCount++;
      }

      totalExpected += cust.expectedAmount;
      totalCollected += cust.totalCollected;
      collectedFromSheet += cust.collectedFromSheet;
      collectedFromTreasury += cust.collectedFromTreasury;
    }

    const weeklyGoal =
      (goalOverride?.weeklyGoal && goalOverride.weeklyGoal > 0
        ? goalOverride.weeklyGoal
        : null) ??
      (rawConfig?.weeklyGoal || rawData?.weeklyGoal || 4000000);
    const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
    const collectionRate = totalExpected > 0 ? totalCollected / totalExpected : 0;
    const { collectedCash, collectedBank } = calculateCashAndBankBreakdown(baseCustomers);

    // Cache active cycle locally on read only; never overwrite Firestore active_cycle from a read
    // (especially when remote fetch failed and localStorage may hold a stale previous week).
    saveActiveCycleState(
      {
        cycleId: currentCycleId,
        weekStart: weekInfo.weekStart,
        weekEnd: weekInfo.weekEnd,
        weekLabel: weekInfo.weekLabel,
        weeklyGoal,
        customers: baseCustomers,
        archivedTxSignatures: Array.from(archivedTxSet),
        weeklyTreasuryTransactions: cycleTreasuryTx,
        updatedAt: new Date().toISOString(),
        source: "browser_sync",
        lastEdit: remoteCycle?.lastEdit ?? null,
      },
      { skipRemote: true }
    );

    // Build Weekly Comparison Metrics (Executive Totals)
    const prevOverrideRaw =
      typeof window !== "undefined"
        ? localStorage.getItem("cashflow_previous_week_override")
        : null;
    let storedPreviousWeek: CashFlowComparisonMetrics | null = null;
    if (prevOverrideRaw) {
      try {
        storedPreviousWeek = JSON.parse(prevOverrideRaw);
      } catch (e) {}
    }

    const activePreviousWeek = remotePrevWeek || storedPreviousWeek || rawConfig?.previousWeek;
    if (!remotePrevWeek && storedPreviousWeek) {
      saveRemotePreviousWeek(storedPreviousWeek).catch(() => {});
    }
    const hasGenuinePreviousSnapshot = Boolean(
      activePreviousWeek &&
      typeof activePreviousWeek.collected === "number" &&
      activePreviousWeek.collected > 0
    );

    let comparison: CashFlowWeeklyComparison | undefined = undefined;
    if (hasGenuinePreviousSnapshot && activePreviousWeek) {
      const lastWeekCollected = Number(activePreviousWeek.collected) || 0;
      const lastWeekTarget = Number(activePreviousWeek.target) || weeklyGoal;
      const lastWeekOverdue = Number(activePreviousWeek.overdueCount) || 0;
      const lastWeekTitle = activePreviousWeek.title || "الأسبوع السابق";
      const lastWeekExpected = Number(activePreviousWeek.expected) || lastWeekCollected;
      const lastWeekRemainingExpected = Math.max(0, lastWeekExpected - lastWeekCollected);
      const lastWeekCollectionRate =
        Number(activePreviousWeek.collectionRate) ||
        (lastWeekExpected > 0 ? (lastWeekCollected / lastWeekExpected) * 100 : 0);

      const lastWeekRemaining = Math.max(0, lastWeekTarget - lastWeekCollected);
      const lastWeekRate =
        lastWeekTarget > 0 ? (lastWeekCollected / lastWeekTarget) * 100 : 0;
      const currentWeekRate =
        weeklyGoal > 0 ? (totalCollected / weeklyGoal) * 100 : 0;
      const growthRate =
        lastWeekCollected > 0
          ? ((totalCollected - lastWeekCollected) / lastWeekCollected) * 100
          : 0;

      comparison = {
        hasGenuinePreviousSnapshot: true,
        lastWeek: {
          title: lastWeekTitle,
          target: lastWeekTarget,
          collected: lastWeekCollected,
          remainingToTarget: lastWeekRemaining,
          achievementRate: lastWeekRate,
          overdueCount: lastWeekOverdue,
          expected: lastWeekExpected,
          remainingExpected: lastWeekRemainingExpected,
          collectionRate: lastWeekCollectionRate,
        },
        currentWeek: {
          title: weekInfo.weekLabel || "هذا الأسبوع",
          target: weeklyGoal,
          collected: totalCollected,
          remainingToTarget,
          achievementRate: currentWeekRate,
          overdueCount,
          expected: totalExpected,
          remainingExpected: Math.max(0, totalExpected - totalCollected),
          collectionRate: totalExpected > 0 ? (totalCollected / totalExpected) * 100 : 0,
        },
        growthRate,
      };
    } else {
      const currentWeekRate =
        weeklyGoal > 0 ? (totalCollected / weeklyGoal) * 100 : 0;
      comparison = {
        hasGenuinePreviousSnapshot: false,
        lastWeek: {
          title: "الأسبوع التأسيسي الأول (لا توجد دورة سابقة)",
          target: 0,
          collected: 0,
          remainingToTarget: 0,
          achievementRate: 0,
          overdueCount: 0,
          expected: 0,
          remainingExpected: 0,
          collectionRate: 0,
        },
        currentWeek: {
          title: weekInfo.weekLabel || "هذا الأسبوع",
          target: weeklyGoal,
          collected: totalCollected,
          remainingToTarget,
          achievementRate: currentWeekRate,
          overdueCount,
          expected: totalExpected,
          remainingExpected: Math.max(0, totalExpected - totalCollected),
          collectionRate: totalExpected > 0 ? (totalCollected / totalExpected) * 100 : 0,
        },
        growthRate: 0,
      };
    }

    return {
      reportDate: rawData?.reportDate || todayStr,
      weekStart: weekInfo.weekStart,
      weekEnd: weekInfo.weekEnd,
      weekLabel: weekInfo.weekLabel,
      weeklyGoal,
      totalExpected,
      totalCollected,
      collectedFromSheet,
      collectedFromTreasury,
      collectedCash,
      collectedBank,
      collectionRate,
      remainingToTarget,
      customerCount: baseCustomers.length,
      overdueCount,
      customers: baseCustomers,
      unmatchedTreasuryTx,
      weeklyTreasuryTransactions: cycleTreasuryTx,
      comparison,
      masterCustomerNames: rawData?.masterCustomerNames || [],
      masterCustomers: rawData?.masterCustomers || [],
    };
  } catch (err) {
    console.error("Critical error in getLiveCashFlowData processing:", err);
    const weekInfo =
      !options?.referenceDate && rawData?.weekStart && rawData?.weekEnd
        ? {
            weekStart: String(rawData.weekStart),
            weekEnd: String(rawData.weekEnd),
            weekLabel: formatCashFlowWeekLabel(String(rawData.weekStart), String(rawData.weekEnd)),
          }
        : getCurrentCashFlowWeekWindow(options?.referenceDate || rawData?.reportDate || new Date());
    const fallbackCustomers: CashFlowCustomer[] = (rawData?.customers || []).map((c: any, idx: number) => ({
      index: idx + 1,
      customerName: c.customerName || `عميل ${idx + 1}`,
      normalizedName: c.normalizedName || "",
      currentBalance: Number(c.currentBalance) || 0,
      expectedAmount: Number(c.expectedAmount) || 0,
      collectedFromSheet: Number(c.collectedFromSheet) || 0,
      collectedFromTreasury: 0,
      totalCollected: Number(c.collectedFromSheet) || 0,
      dueDate: c.dueDate || "",
      rate: c.rate || 0,
      status: c.status || "لم يسدد",
      remaining: Number(c.remaining) || 0,
      notes: c.notes || "",
      isPinned: Boolean(c.isPinned),
      treasuryTransactions: [],
    }));
    return {
      reportDate: rawData?.reportDate || new Date().toISOString().split("T")[0],
      weekStart: weekInfo.weekStart,
      weekEnd: weekInfo.weekEnd,
      weekLabel: weekInfo.weekLabel,
      weeklyGoal:
        goalOverride?.weeklyGoal ||
        rawConfig?.weeklyGoal ||
        rawData?.weeklyGoal ||
        4000000,
      totalExpected: rawData?.totalExpected || 0,
      totalCollected: rawData?.totalCollected || 0,
      collectedFromSheet: rawData?.totalCollected || 0,
      collectedFromTreasury: 0,
      collectedCash: rawData?.totalCollected || 0,
      collectedBank: 0,
      collectionRate: rawData?.collectionRate || 0,
      remainingToTarget: rawData?.remainingToTarget || 4000000,
      customerCount: fallbackCustomers.length,
      overdueCount: rawData?.overdueCount || 0,
      customers: fallbackCustomers,
      unmatchedTreasuryTx: [],
    };
  }
}

const CF_ARCHIVE_PREFIX = "cf_archive_";

/**
 * Fetch all archived Cash Flow weeks from static JSON, IndexedDB, and Firestore.
 */
export async function getArchivedCashFlowWeeks(): Promise<ArchivedCashFlowWeek[]> {
  const archivesMap = new Map<string, ArchivedCashFlowWeek>();

  // 1. Static fallback from public/cashflow_history.json
  if (typeof window !== "undefined") {
    try {
      const basePath = window.location.pathname.includes("/sales-report")
        ? "/sales-report/"
        : "./";
      const list = await fetchStaticJson("cashflow_history.json", {
        baseUrl: basePath,
      });
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.id) archivesMap.set(item.id, item);
        }
      }
    } catch (e) {
      console.warn("Could not load static cashflow history:", e);
    }
  }

  // 2. Load from IndexedDB (instant offline storage)
  if (typeof window !== "undefined") {
    try {
      const allKeys = await keys();
      const archiveKeys = allKeys.filter(
        (k) => typeof k === "string" && k.startsWith(CF_ARCHIVE_PREFIX)
      );
      for (const k of archiveKeys) {
        const item = await get<ArchivedCashFlowWeek>(k);
        if (item && item.id) {
          archivesMap.set(item.id, item);
        }
      }
    } catch (e) {
      console.warn("Could not load IndexedDB archives:", e);
    }
  }

  // 3. Load from Firestore (cross-device cloud sync)
  if (typeof window !== "undefined") {
    try {
      const colRef = collection(db, "cashflow_archives");
      const snap = await getDocs(colRef);
      snap.forEach((d) => {
        const data = d.data() as ArchivedCashFlowWeek;
        if (data && data.id) {
          archivesMap.set(data.id, data);
        }
      });
    } catch (e) {
      // Offline fallback
    }
  }

  const list = Array.from(archivesMap.values());
  list.sort((a, b) =>
    (b.endDate || b.archivedAt || "").localeCompare(a.endDate || a.archivedAt || "")
  );
  return list;
}

/**
 * Archive the current ending week, update previous snapshot baseline,
 * and initialize a frozen fresh week with pinned customers carried over.
 */
export async function archiveCurrentWeekAndStartNew(
  currentSummary: CashFlowSummary
): Promise<{ newSummary: CashFlowSummary; archivedWeek: ArchivedCashFlowWeek }> {
  const weekId = `week_${currentSummary.weekStart}_to_${currentSummary.weekEnd}`;
  const nowIso = new Date().toISOString();

  const archivedWeek: ArchivedCashFlowWeek = {
    id: weekId,
    weekLabel:
      currentSummary.weekLabel ||
      `دورة ${currentSummary.weekStart} إلى ${currentSummary.weekEnd}`,
    startDate: currentSummary.weekStart,
    endDate: currentSummary.weekEnd,
    archivedAt: nowIso,
    weeklyGoal: currentSummary.weeklyGoal,
    totalExpected: currentSummary.totalExpected,
    totalCollected: currentSummary.totalCollected,
    collectedFromSheet: currentSummary.collectedFromSheet,
    collectedFromTreasury: currentSummary.collectedFromTreasury,
    collectedCash: currentSummary.collectedCash ?? currentSummary.collectedFromTreasury,
    collectedBank: currentSummary.collectedBank ?? 0,
    collectionRate: currentSummary.collectionRate,
    remainingToTarget: currentSummary.remainingToTarget,
    customerCount: currentSummary.customerCount,
    overdueCount: currentSummary.overdueCount,
    customers: currentSummary.customers || [],
  };

  // 1. Save to IndexedDB (with safety timeout)
  if (typeof window !== "undefined") {
    try {
      await Promise.race([
        set(`${CF_ARCHIVE_PREFIX}${weekId}`, archivedWeek),
        new Promise((_, reject) => setTimeout(() => reject(new Error("IDB timeout")), 2000)),
      ]);
    } catch (e) {
      console.warn("Failed to save to IndexedDB:", e);
    }
  }

  // 2. Save to Firestore (with safety timeout)
  if (typeof window !== "undefined") {
    try {
      const docRef = doc(db, "cashflow_archives", weekId);
      await Promise.race([
        setDoc(docRef, archivedWeek),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Firestore timeout")), 2500)),
      ]);
    } catch (e) {
      console.warn("Failed to sync archive to Firestore:", e);
    }
  }

  // 3. Set the ending week's figures as the new baseline for "Previous Snapshot"
  const overrides = getUserOverrides();
  const newPreviousWeek: CashFlowComparisonMetrics = {
    title: archivedWeek.weekLabel,
    target: archivedWeek.weeklyGoal,
    collected: archivedWeek.totalCollected,
    remainingToTarget: archivedWeek.remainingToTarget,
    achievementRate:
      archivedWeek.weeklyGoal > 0
        ? (archivedWeek.totalCollected / archivedWeek.weeklyGoal) * 100
        : 0,
    overdueCount: archivedWeek.overdueCount,
    expected: archivedWeek.totalExpected,
    remainingExpected: Math.max(
      0,
      archivedWeek.totalExpected - archivedWeek.totalCollected
    ),
    collectionRate:
      archivedWeek.totalExpected > 0
        ? (archivedWeek.totalCollected / archivedWeek.totalExpected) * 100
        : 0,
  };

    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(
          "cashflow_previous_week_override",
          JSON.stringify(newPreviousWeek)
        );
      } catch (e) {}
    }
    await saveRemotePreviousWeek(newPreviousWeek);

  // 4. Compute next week window (advancing forward from ended weekEnd safely at local noon)
  const currentEnd = new Date(`${String(currentSummary.weekEnd).slice(0, 10)}T12:00:00`);
  const nextStart = new Date(currentEnd);
  nextStart.setDate(currentEnd.getDate() + 1);
  nextStart.setHours(12, 0, 0, 0);

  const nextWeekInfo = getCurrentCashFlowWeekWindow(nextStart);
  const nextCycleId = `week_${nextWeekInfo.weekStart}_to_${nextWeekInfo.weekEnd}`;

  // 5. Build clean customers list for the new week from Master Data + Pinned Accounts
  // User Criteria:
  // - "يجيب كل الي عليهم مستحقات من شيت الماستر لحد يوم التلات الجي 17/11 وهكذا"
  // - "لازم يكون حسابه مش صفر يعني فيه رصيد"
  // - "الي متثبت له مبلغ متلعبش فيه خالص مش بيتغير ولا مبلغه بيتغير"
  // - Non-pinned customers carrying over from the ended week show their ACTUAL live currentBalance!
  const newCustomersMap = new Map<string, CashFlowCustomer>();
  const masterList = currentSummary.masterCustomers || [];
  const masterMap = new Map<string, MasterCustomerItem>();
  for (const m of masterList) {
    if (m.customerName) masterMap.set(normalizeArabicName(m.customerName), m);
  }

  // A) Carry over all pinned customers (preserving their exact fixed amounts, updating live balance)
  for (const c of currentSummary.customers) {
    const isPinned = c.isPinned || getOverridePinned(overrides, c.customerName) || false;
    if (isPinned) {
      const isCashRow =
        c.customerName === "عميل نقدي (كاش)" ||
        isCashNorm(normalizeArabicName(c.customerName));
      const overrideAmt = getOverrideFixedAmount(overrides, c.customerName, undefined, nextCycleId, true);
      const fixedAmt =
        overrideAmt !== undefined ? overrideAmt : isCashRow ? 0 : c.expectedAmount;
      const liveM = masterMap.get(c.normalizedName || normalizeArabicName(c.customerName));
      const actualBal = liveM?.currentBalance !== undefined ? Number(liveM.currentBalance) : c.currentBalance;
      const actualDue = liveM?.dueDate || c.dueDate;

      newCustomersMap.set(c.customerName, {
        ...c,
        index: newCustomersMap.size + 1,
        currentBalance: actualBal,
        dueDate: actualDue,
        expectedAmount: fixedAmt,
        collectedFromSheet: 0,
        collectedFromTreasury: 0,
        totalCollected: 0,
        remaining: fixedAmt,
        rate: fixedAmt === 0 && isCashRow ? 1 : 0,
        status: fixedAmt > 0 ? "لم يسدد" : isCashRow ? "مكتمل" : "لا يوجد استحقاق",
        treasuryTransactions: [],
        isPinned: true,
      });
    }
  }

  // Ensure Cash Customer is present and pinned
  const CASH_NAME = "عميل نقدي (كاش)";
  if (!newCustomersMap.has(CASH_NAME)) {
    const cashAmt = overrides.fixedAmounts?.[CASH_NAME] ?? 0;
    newCustomersMap.set(CASH_NAME, {
      index: newCustomersMap.size + 1,
      customerName: CASH_NAME,
      normalizedName: normalizeArabicName(CASH_NAME),
      currentBalance: 0,
      expectedAmount: cashAmt,
      collectedFromSheet: 0,
      collectedFromTreasury: 0,
      totalCollected: 0,
      dueDate: "",
      rate: cashAmt > 0 ? 0 : 1,
      status: cashAmt > 0 ? "لم يسدد" : "مكتمل",
      remaining: cashAmt,
      notes: overrides.notes?.[CASH_NAME] || "مبيعات وتحصيلات نقدية أسبوعية (كاش)",
      isPinned: true,
      treasuryTransactions: [],
    });
  }

  // B) Populate eligible customers from Master Data
  // Criteria: currentBalance >= 5000 AND not settled AND (due date <= nextWeekEnd OR dueDate in past/empty)
  for (const m of masterList) {
    if (!m.customerName) continue;
    if (m.currentBalance < 5000) continue; // Minimum balance threshold >= 5000 EGP!
    if (m.notes?.includes("عميل خالص") || m.notes?.includes("تم التصفية")) continue;

    const norm = normalizeArabicName(m.customerName);
    if (norm.includes("ريع نقل") || /^(ريع|نقل|سولار|مصاريف|مرتبات|كهرباء|مياه|صيانة|بوفيه|ادوات|ايجار|ايراد|ايرادات)$/.test(norm)) {
      continue;
    }

    if (newCustomersMap.has(m.customerName)) {
      const existing = newCustomersMap.get(m.customerName)!;
      existing.currentBalance = m.currentBalance;
      if (m.dueDate && !existing.dueDate) existing.dueDate = m.dueDate;
      continue;
    }

    // Check due date limit (up to next Tuesday)
    const isDueInNextWeek = !m.dueDate || m.dueDate <= nextWeekInfo.weekEnd;
    if (isDueInNextWeek) {
      const isCustPinned = Boolean(getOverridePinned(overrides, m.customerName));
      const overrideAmt = getOverrideFixedAmount(overrides, m.customerName, undefined, nextCycleId, isCustPinned);
      const expAmt =
        overrideAmt !== undefined
          ? overrideAmt
          : m.currentBalance;

      const custNotes = getOverrideNote(overrides, m.customerName) || m.notes || "";

      newCustomersMap.set(m.customerName, {
        index: newCustomersMap.size + 1,
        customerName: m.customerName,
        normalizedName: norm,
        currentBalance: m.currentBalance,
        expectedAmount: expAmt,
        collectedFromSheet: 0,
        collectedFromTreasury: 0,
        totalCollected: 0,
        dueDate: m.dueDate || "",
        rate: 0,
        status: expAmt > 0 ? "لم يسدد" : "لا يوجد استحقاق",
        remaining: expAmt,
        notes: custNotes,
        isPinned: isCustPinned,
        treasuryTransactions: [],
      });
    }
  }

  // C) Carry over any non-pinned customer from ending week who still had unpaid remaining,
  // STRICTLY using their ACTUAL live Master_Data balance (so partial payments last week reduce this week's expected!)
  for (const c of currentSummary.customers) {
    if (!newCustomersMap.has(c.customerName) && c.remaining > 0) {
      const norm = c.normalizedName || normalizeArabicName(c.customerName);
      const liveM = masterMap.get(norm);
      const actualBal = liveM?.currentBalance !== undefined ? Number(liveM.currentBalance) : c.currentBalance;
      const actualDue = liveM?.dueDate !== undefined ? liveM.dueDate : c.dueDate;
      const actualNotes = liveM?.notes !== undefined ? liveM.notes : (c.notes || "");

      if (actualBal < 5000) continue;
      if (actualNotes.includes("عميل خالص") || actualNotes.includes("تم التصفية")) continue;
      if (actualDue && actualDue > nextWeekInfo.weekEnd) continue;

      newCustomersMap.set(c.customerName, {
        ...c,
        index: newCustomersMap.size + 1,
        currentBalance: actualBal,
        dueDate: actualDue,
        expectedAmount: actualBal,
        collectedFromSheet: 0,
        collectedFromTreasury: 0,
        totalCollected: 0,
        remaining: actualBal,
        rate: 0,
        status: actualBal > 0 ? "لم يسدد" : "لا يوجد استحقاق",
        notes: getOverrideNote(overrides, c.customerName) || actualNotes,
        isPinned: false,
        treasuryTransactions: [],
      });
    }
  }

  const newCustomers: CashFlowCustomer[] = Array.from(newCustomersMap.values()).map((c, idx) => ({
    ...c,
    index: idx + 1,
  }));

  // Clear cycle-specific temporary customer deletions, additions, timestamps, and non-pinned expected overrides
  try {
    const rawFreshOverrides = getUserOverrides();
    rawFreshOverrides.deletedCustomers = [];
    rawFreshOverrides.deletedCycleIds = {};
    rawFreshOverrides.deletedTimestamps = {};
    rawFreshOverrides.addedCustomers = [];
    rawFreshOverrides.addedTimestamps = {};
    const { cleaned: freshOverrides } = pruneExpiredNonPinnedOverrides(rawFreshOverrides, nextCycleId);
    const pinnedNorms = new Set(
      Object.entries(freshOverrides.pinnedStatus || {})
        .filter(([, v]) => Boolean(v))
        .map(([k]) => normalizeArabicName(k))
    );
    const nextItemTs: Record<string, number> = {};
    for (const [normKey, ts] of Object.entries(freshOverrides.itemTimestamps || {})) {
      if (pinnedNorms.has(normKey)) {
        nextItemTs[normKey] = ts;
      }
    }
    freshOverrides.itemTimestamps = nextItemTs;
    freshOverrides.lastEdit = buildClientEditMeta("إنهاء الأسبوع وبداية أسبوع جديد", nextWeekInfo.weekLabel);
    freshOverrides.updatedAt = new Date().toISOString();
    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(freshOverrides));
    await saveRemoteUserOverrides(freshOverrides).catch(() => {});
  } catch (e) {}

  let totalExpected = 0;
  for (const c of newCustomers) {
    totalExpected += c.expectedAmount;
  }

  const weeklyGoal = currentSummary.weeklyGoal || 4000000;
  const growthRate =
    newPreviousWeek.collected > 0
      ? ((0 - newPreviousWeek.collected) / newPreviousWeek.collected) * 100
      : 0;

  const newSummary: CashFlowSummary = {
    reportDate: new Date().toISOString().split("T")[0],
    weekStart: nextWeekInfo.weekStart,
    weekEnd: nextWeekInfo.weekEnd,
    weekLabel: nextWeekInfo.weekLabel,
    weeklyGoal,
    totalExpected,
    totalCollected: 0,
    collectedFromSheet: 0,
    collectedFromTreasury: 0,
    collectedCash: 0,
    collectedBank: 0,
    collectionRate: 0,
    remainingToTarget: weeklyGoal,
    customerCount: newCustomers.length,
    overdueCount: 0,
    customers: newCustomers,
    unmatchedTreasuryTx: [],
    comparison: {
      lastWeek: newPreviousWeek,
      currentWeek: {
        title: nextWeekInfo.weekLabel,
        target: weeklyGoal,
        collected: 0,
        remainingToTarget: weeklyGoal,
        achievementRate: 0,
        overdueCount: 0,
        expected: totalExpected,
        remainingExpected: totalExpected,
        collectionRate: 0,
      },
      growthRate,
    },
    masterCustomerNames: currentSummary.masterCustomerNames || [],
    masterCustomers: currentSummary.masterCustomers || [],
  };

  // Persist the new active cycle locally
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem("cashflow_active_cycle", JSON.stringify(newSummary));
    } catch (e) {}
  }

  // Collect signatures of all treasury transactions in the week being ended
  // This guarantees that none of them can EVER be counted in the new week
  const currentTreasurySigs: string[] = [];
  for (const c of currentSummary.customers || []) {
    for (const tx of c.treasuryTransactions || []) {
      const sig = `${tx.date || currentSummary.reportDate || ""}_${tx.description}_${tx.amount}_${tx.type}`;
      currentTreasurySigs.push(sig);
    }
  }
  for (const tx of currentSummary.unmatchedTreasuryTx || []) {
    const sig = `${tx.date || currentSummary.reportDate || ""}_${tx.description}_${tx.amount}_${tx.type}`;
    currentTreasurySigs.push(sig);
  }

  await saveActiveCycleState({
    cycleId: `week_${nextWeekInfo.weekStart}_to_${nextWeekInfo.weekEnd}`,
    weekStart: nextWeekInfo.weekStart,
    weekEnd: nextWeekInfo.weekEnd,
    weekLabel: nextWeekInfo.weekLabel,
    weeklyGoal,
    customers: newCustomers,
    archivedTxSignatures: currentTreasurySigs,
    updatedAt: new Date().toISOString(),
    lastEdit: buildClientEditMeta("إنهاء الأسبوع وبداية أسبوع جديد", nextWeekInfo.weekLabel),
  });

  return { newSummary, archivedWeek };
}
