import type {
  AgentAnomaly,
  AgentChatHistoryItem,
  AgentQueryResult,
  AgentSectionId,
  AgentToolContext,
  AlertAcksMap,
  CashflowGoalOverride,
  CompactContextDigest,
  PriceRangeConfig,
} from "./types";
import {
  fetchAlertAcks,
  fetchCashflowGoalOverride,
  fetchLongMemory,
  fetchPricingConfig,
  getLocalAlertAcks,
  getLocalCashflowGoalOverride,
  getLocalLongMemorySync,
  getLocalPricingConfig,
  subscribeAlertAcks,
  subscribeCashflowGoalOverride,
  subscribeLongMemory,
  subscribePricingConfig,
} from "./settings-sync";
import type { LongMemoryFact } from "./long-memory";
import {
  createAgentWorkerEngine,
  type WorkerRequestType,
  type WorkerResponseMessage,
} from "./data-worker";
import { wireDefaultAdapters } from "./adapters";
import { getLocalReports } from "../local-db";
import { getLiveCashFlowData } from "../cashflow.functions";

export interface AgentViewContext {
  activeSection?: AgentSectionId;
  selectedReportDate?: string;
}

let latestViewContext: AgentViewContext = {};
const AGENT_AUTO_REFRESH_MS = 60_000;
const AGENT_FOCUS_THROTTLE_MS = 15_000;
let lastAutoRefreshAt = 0;
let refreshInFlight: Promise<void> | null = null;

async function fetchBrowserLocalReportsSafe(): Promise<unknown[] | undefined> {
  if (typeof window === "undefined") return undefined;
  try {
    const res = await Promise.race([
      getLocalReports(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4500)),
    ]);
    return Array.isArray(res) ? res : undefined;
  } catch {
    return undefined;
  }
}

async function fetchBrowserLiveCashflowSafe(): Promise<unknown | undefined> {
  if (typeof window === "undefined") return undefined;
  try {
    const res = await Promise.race([
      getLiveCashFlowData(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
    ]);
    return res && typeof res === "object" ? res : undefined;
  } catch {
    return undefined;
  }
}

type HubListener = () => void;

const listeners = new Set<HubListener>();
const pendingRpc = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (err: Error) => void }
>();

let workerInstance: Worker | null = null;
let inlineEngine: ReturnType<typeof createAgentWorkerEngine> | null = null;
let inlineInitPromise: Promise<void> | null = null;
let initialized = false;
let initPromise: Promise<void> | null = null;
let currentBaseUrl = "./";
let rpcSeq = 0;
let listenersBound = false;

let latestPricingConfig: PriceRangeConfig = getLocalPricingConfig();
let latestAlertAcks: AlertAcksMap = getLocalAlertAcks();
let latestCashflowGoalOverride: CashflowGoalOverride | null =
  getLocalCashflowGoalOverride();
let latestLongMemory: LongMemoryFact[] = getLocalLongMemorySync();

function resolveDefaultBaseUrl(explicit?: string): string {
  if (explicit && explicit.trim()) {
    const s = explicit.trim();
    return s.endsWith("/") ? s : `${s}/`;
  }
  if (
    typeof window !== "undefined" &&
    window.location?.pathname?.includes("/sales-report")
  ) {
    return "/sales-report/";
  }
  return "./";
}

function notifySubscribers(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  }
}

async function nodeSafeFetchJson(
  filename: string,
  baseUrl: string,
): Promise<unknown> {
  if (typeof globalThis.fetch === "function" && /^https?:\/\//i.test(baseUrl)) {
    const res = await globalThis.fetch(
      `${baseUrl}${filename}?t=${Date.now()}`,
      {
        cache: "no-store",
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // Try fetch first in case a test runner polyfilled/mocked relative fetch
  if (typeof globalThis.fetch === "function" && typeof window !== "undefined") {
    const res = await globalThis.fetch(
      `${baseUrl}${filename}?t=${Date.now()}`,
      {
        cache: "no-store",
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // Node test fallback: read from public/ or dist/ when running without Worker/DOM
  if (typeof process !== "undefined" && process.versions?.node) {
    try {
      const fsModName = "node:fs/promises";
      const pathModName = "node:path";
      const fs = (await import(
        /* @vite-ignore */ fsModName
      )) as typeof import("node:fs/promises");
      const path = (await import(
        /* @vite-ignore */ pathModName
      )) as typeof import("node:path");
      const pubFile = path.resolve(process.cwd(), "public", filename);
      try {
        const text = await fs.readFile(pubFile, "utf8");
        return JSON.parse(text);
      } catch {
        const distFile = path.resolve(process.cwd(), "dist", filename);
        const text = await fs.readFile(distFile, "utf8");
        return JSON.parse(text);
      }
    } catch {
      // Fall through to fetch if mock fetch was installed globally in Node
    }
  }

  const res = await globalThis.fetch(`${baseUrl}${filename}?t=${Date.now()}`, {
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function ensureInlineEngine() {
  if (!inlineEngine) {
    inlineEngine = createAgentWorkerEngine({
      fetchJson: nodeSafeFetchJson,
    });
  }
  return inlineEngine;
}

function switchToInlineFallback(): void {
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // ignore
    }
    workerInstance = null;
  }
  for (const [, p] of pendingRpc.entries()) {
    p.reject(new Error("Worker restarted in inline mode"));
  }
  pendingRpc.clear();
  ensureInlineEngine();
}

function getOrStartWorker(): Worker | null {
  if (workerInstance) return workerInstance;
  if (inlineEngine) return null;
  if (typeof Worker === "undefined") {
    ensureInlineEngine();
    return null;
  }

  try {
    const w = new Worker(new URL("./data-worker.ts", import.meta.url), {
      type: "module",
    });
    w.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      const msg = event.data;
      if (!msg?.id) return;
      const entry = pendingRpc.get(msg.id);
      if (!entry) return;
      pendingRpc.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.data);
      } else {
        entry.reject(new Error(msg.error || "Agent worker error"));
      }
    };
    w.onerror = () => {
      switchToInlineFallback();
    };
    workerInstance = w;
    return w;
  } catch {
    ensureInlineEngine();
    return null;
  }
}

async function callWorker<T>(
  type: WorkerRequestType,
  payload?: Record<string, unknown>,
): Promise<T> {
  const worker = getOrStartWorker();
  if (!worker) {
    const eng = ensureInlineEngine();
    switch (type) {
      case "init":
        await eng.init(payload as any);
        return { ok: true } as T;
      case "refresh":
        await eng.refresh(
          payload?.section as AgentSectionId | undefined,
          Array.isArray(payload?.localSalesReports)
            ? payload.localSalesReports
            : undefined,
          payload?.liveCashflow,
        );
        return { ok: true } as T;
      case "updateSettings":
        await eng.updateSettings(payload as any);
        return { ok: true } as T;
      case "getAnomalies":
        return (await eng.getAnomalies()) as T;
      case "getDigest":
        return (await eng.getDigest()) as T;
      case "getDatasets":
        return (await eng.getDatasets()) as T;
      case "query":
        return (await eng.query(
          String(payload?.input ?? ""),
          Boolean(payload?.readOnlyMode),
          Array.isArray(payload?.history)
            ? (payload.history as AgentChatHistoryItem[])
            : undefined,
        )) as T;
    }
  }

  const id = `rpc_${++rpcSeq}`;
  const usedWorker = Boolean(worker);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pendingRpc.has(id)) {
        pendingRpc.delete(id);
        reject(new Error(`Worker RPC timeout for ${type}`));
      }
    }, 30_000);

    pendingRpc.set(id, {
      resolve: (val) => {
        clearTimeout(timer);
        resolve(val as T);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });

    worker.postMessage({ id, type, payload });
  }).catch(async (err) => {
    // Graceful inline fallback if Web Worker failed at runtime (even when
    // w.onerror already called switchToInlineFallback() and nulled workerInstance)
    if (usedWorker) {
      console.warn(
        "Agent worker RPC failed, falling back to inline mode:",
        err,
      );
      if (workerInstance || !inlineEngine) {
        switchToInlineFallback();
      }
      const eng = ensureInlineEngine();
      if (!inlineInitPromise) {
        inlineInitPromise = (async () => {
          const [localSalesReports, liveCashflow] = await Promise.all([
            fetchBrowserLocalReportsSafe(),
            fetchBrowserLiveCashflowSafe(),
          ]);
          await eng.init({
            baseUrl: currentBaseUrl,
            pricingConfig: latestPricingConfig,
            alertAcks: latestAlertAcks,
            cashflowGoalOverride: latestCashflowGoalOverride,
            longMemory: latestLongMemory,
            localSalesReports,
            liveCashflow,
          });
        })().catch((initErr) => {
          inlineInitPromise = null;
          throw initErr;
        });
      }
      await inlineInitPromise;
      return type === "init" ? ({ ok: true } as T) : callWorker<T>(type, payload);
    }
    throw err;
  });
}

async function syncSettingsToWorker(): Promise<void> {
  await callWorker("updateSettings", {
    pricingConfig: latestPricingConfig,
    alertAcks: latestAlertAcks,
    cashflowGoalOverride: latestCashflowGoalOverride,
    longMemory: latestLongMemory,
    activeSection: latestViewContext.activeSection,
    selectedReportDate: latestViewContext.selectedReportDate,
  });
  notifySubscribers();
}

export function setActiveViewContext(ctx: AgentViewContext): void {
  const changed =
    ctx.activeSection !== latestViewContext.activeSection ||
    ctx.selectedReportDate !== latestViewContext.selectedReportDate;
  latestViewContext = { ...ctx };
  if (changed && initialized) {
    void callWorker("updateSettings", {
      activeSection: latestViewContext.activeSection,
      selectedReportDate: latestViewContext.selectedReportDate,
    }).catch(() => {});
  }
}

export function getActiveViewContext(): AgentViewContext {
  return { ...latestViewContext };
}

function bindMainThreadListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;

  window.addEventListener("agent:invalidate-section", (event: Event) => {
    const custom = event as CustomEvent<{
      section?: AgentSectionId;
      liveCashflow?: unknown;
    }>;
    if (
      custom.detail?.section === "cashflow" &&
      custom.detail?.liveCashflow !== undefined
    ) {
      void callWorker("updateSettings", {
        liveCashflow: custom.detail.liveCashflow,
      })
        .then(() => notifySubscribers())
        .catch(() => {});
      return;
    }
    void refreshAgentSection(custom.detail?.section);
  });

  const triggerBackgroundRefresh = (minGapMs: number) => {
    if (document.visibilityState === "hidden") return;
    if (Date.now() - lastAutoRefreshAt < minGapMs) return;
    void refreshAgentSection().catch(() => {});
  };

  window.setInterval(() => {
    triggerBackgroundRefresh(AGENT_AUTO_REFRESH_MS - 1000);
  }, AGENT_AUTO_REFRESH_MS);

  const onVisibleOrFocus = () => {
    triggerBackgroundRefresh(AGENT_FOCUS_THROTTLE_MS);
  };
  window.addEventListener("focus", onVisibleOrFocus);
  document.addEventListener("visibilitychange", onVisibleOrFocus);

  subscribePricingConfig((next) => {
    latestPricingConfig = next;
    void syncSettingsToWorker();
  });

  subscribeAlertAcks((next) => {
    latestAlertAcks = next;
    void syncSettingsToWorker();
  });

  subscribeCashflowGoalOverride((next) => {
    latestCashflowGoalOverride = next;
    void syncSettingsToWorker();
  });

  subscribeLongMemory((next) => {
    latestLongMemory = next;
    void syncSettingsToWorker();
  });
}

async function ensureReady(): Promise<void> {
  if (!initialized) {
    initAgentDataHub();
  }
  if (initPromise) {
    await initPromise;
  }
}

export interface NodeLiveStateOverride {
  liveCashflow?: unknown;
  alertAcks?: AlertAcksMap;
  pricingConfig?: PriceRangeConfig;
  cashflowGoalOverride?: CashflowGoalOverride | null;
  longMemory?: LongMemoryFact[];
}

/**
 * Applies live Firestore/local overrides inside Node CLI runners (such as
 * telegram_bot_bridge.ts) without touching browser localStorage or DOM.
 */
export async function applyNodeLiveState(
  state: NodeLiveStateOverride,
): Promise<void> {
  await ensureReady();
  if (state.pricingConfig) latestPricingConfig = state.pricingConfig;
  if (state.alertAcks) latestAlertAcks = state.alertAcks;
  if (state.cashflowGoalOverride !== undefined) {
    latestCashflowGoalOverride = state.cashflowGoalOverride;
  }
  if (Array.isArray(state.longMemory)) latestLongMemory = state.longMemory;

  await callWorker("updateSettings", {
    pricingConfig: latestPricingConfig,
    alertAcks: latestAlertAcks,
    cashflowGoalOverride: latestCashflowGoalOverride,
    longMemory: latestLongMemory,
    ...(state.liveCashflow !== undefined
      ? { liveCashflow: state.liveCashflow }
      : {}),
  });
  notifySubscribers();
}

/**
 * Initializes the main-thread Agent Data Hub and Web Worker (or inline Node fallback).
 */
export function initAgentDataHub(options?: { baseUrl?: string }): void {
  wireDefaultAdapters();
  const nextBaseUrl = resolveDefaultBaseUrl(options?.baseUrl);

  if (initialized && currentBaseUrl === nextBaseUrl) {
    return;
  }

  currentBaseUrl = nextBaseUrl;
  initialized = true;
  latestPricingConfig = getLocalPricingConfig();
  latestAlertAcks = getLocalAlertAcks();
  latestCashflowGoalOverride = getLocalCashflowGoalOverride();
  latestLongMemory = getLocalLongMemorySync();
  bindMainThreadListeners();

  initPromise = (async () => {
    const [localSalesReports, liveCashflow] = await Promise.all([
      fetchBrowserLocalReportsSafe(),
      fetchBrowserLiveCashflowSafe(),
    ]);
    await callWorker("init", {
      baseUrl: currentBaseUrl,
      pricingConfig: latestPricingConfig,
      alertAcks: latestAlertAcks,
      cashflowGoalOverride: latestCashflowGoalOverride,
      longMemory: latestLongMemory,
      localSalesReports,
      liveCashflow,
    });
    lastAutoRefreshAt = Date.now();
    if (
      latestViewContext.activeSection ||
      latestViewContext.selectedReportDate
    ) {
      await callWorker("updateSettings", {
        activeSection: latestViewContext.activeSection,
        selectedReportDate: latestViewContext.selectedReportDate,
      });
    }
    notifySubscribers();

    // Hydrate latest non-secret settings from Firestore in background (browser only)
    if (typeof window !== "undefined") {
      try {
        const [remotePricing, remoteAcks, remoteGoal, remoteMemory] =
          await Promise.all([
            fetchPricingConfig(),
            fetchAlertAcks(),
            fetchCashflowGoalOverride(),
            fetchLongMemory(),
          ]);
        latestPricingConfig = remotePricing;
        latestAlertAcks = remoteAcks;
        latestCashflowGoalOverride = remoteGoal;
        latestLongMemory = remoteMemory;
        await syncSettingsToWorker();
      } catch {
        // Offline/local fallback already loaded
      }
    }
  })();
}

/**
 * Returns all scanned anomalies across Sales/Pricing, CashFlow, and Inventory.
 */
export async function getAgentAnomalies(): Promise<AgentAnomaly[]> {
  await ensureReady();
  return callWorker<AgentAnomaly[]>("getAnomalies");
}

/**
 * Returns the compact cross-section executive context digest for LLM prompting & UI badges.
 */
export async function getAgentDigest(): Promise<CompactContextDigest> {
  await ensureReady();
  return callWorker<CompactContextDigest>("getDigest");
}

/**
 * Returns loaded JSON datasets from the worker cache.
 */
export async function getAgentDatasets(): Promise<Record<string, unknown>> {
  await ensureReady();
  return callWorker<Record<string, unknown>>("getDatasets");
}

/**
 * Refreshes one section (or all sections) in the background worker and notifies subscribers.
 */
export async function refreshAgentSection(
  section?: AgentSectionId,
): Promise<void> {
  if (!section && refreshInFlight) {
    return refreshInFlight;
  }
  const run = (async () => {
    await ensureReady();
    // Also refresh local non-secret settings so any manual save reflects immediately
    latestPricingConfig = getLocalPricingConfig();
    latestAlertAcks = getLocalAlertAcks();
    latestCashflowGoalOverride = getLocalCashflowGoalOverride();
    latestLongMemory = getLocalLongMemorySync();
    await callWorker("updateSettings", {
      pricingConfig: latestPricingConfig,
      alertAcks: latestAlertAcks,
      cashflowGoalOverride: latestCashflowGoalOverride,
      longMemory: latestLongMemory,
      activeSection: latestViewContext.activeSection,
      selectedReportDate: latestViewContext.selectedReportDate,
    });
    const shouldSyncSales =
      !section || section === "sales" || section === "pricing";
    const shouldSyncCashflow = !section || section === "cashflow";
    const [localSalesReports, liveCashflow] = await Promise.all([
      shouldSyncSales ? fetchBrowserLocalReportsSafe() : Promise.resolve(undefined),
      shouldSyncCashflow ? fetchBrowserLiveCashflowSafe() : Promise.resolve(undefined),
    ]);
    await callWorker("refresh", {
      ...(section ? { section } : {}),
      ...(localSalesReports ? { localSalesReports } : {}),
      ...(liveCashflow !== undefined ? { liveCashflow } : {}),
    });
    lastAutoRefreshAt = Date.now();
    notifySubscribers();
  })();

  if (!section) {
    refreshInFlight = run.finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }
  return run;
}

/**
 * Subscribes to data/anomaly/settings updates from the Agent Data Hub.
 */
export function subscribeAgentHub(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Executes a 0-token deterministic query inside the worker (used by hybrid-router).
 */
export async function executeWorkerDeterministicQuery(
  input: string,
  options?: { readOnlyMode?: boolean; history?: AgentChatHistoryItem[] },
): Promise<AgentQueryResult | null> {
  await ensureReady();
  return callWorker<AgentQueryResult | null>("query", {
    input,
    readOnlyMode: Boolean(options?.readOnlyMode),
    ...(options?.history?.length ? { history: options.history } : {}),
  });
}

/**
 * Builds an AgentToolContext on the main thread from cached worker datasets and live settings
 * (used by hybrid-router during AI tool calling).
 */
export async function buildMainThreadToolContext(options?: {
  readOnlyMode?: boolean;
}): Promise<AgentToolContext> {
  const datasets = await getAgentDatasets();
  return {
    datasets,
    pricingConfig: latestPricingConfig,
    alertAcks: latestAlertAcks,
    readOnlyMode: Boolean(options?.readOnlyMode),
    baseUrl: currentBaseUrl,
    ...(latestLongMemory.length ? { longMemory: latestLongMemory } : {}),
    ...(latestViewContext.activeSection
      ? { activeSection: latestViewContext.activeSection }
      : {}),
    ...(latestViewContext.selectedReportDate
      ? { selectedReportDate: latestViewContext.selectedReportDate }
      : {}),
  };
}
