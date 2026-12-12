import {
  compareAlertsByPriority,
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentAnomaly,
  type AgentChatHistoryItem,
  type AgentQueryResult,
  type AgentSectionId,
  type AgentToolContext,
  type AlertAcksMap,
  type CashflowGoalOverride,
  type CompactContextDigest,
  type PriceRangeConfig,
} from "./types";
import type { LongMemoryFact } from "./long-memory";
import { getRegisteredAdapters } from "./registry";
import { wireDefaultAdapters } from "./adapters";
import { executeDeterministicQuery } from "./query-engine";
import { mergeSalesReportsByDate } from "../report-merge";

export interface WorkerInitPayload {
  baseUrl?: string;
  pricingConfig?: PriceRangeConfig;
  alertAcks?: AlertAcksMap;
  cashflowGoalOverride?: CashflowGoalOverride | null;
  longMemory?: LongMemoryFact[];
  localSalesReports?: unknown[];
  liveCashflow?: unknown;
}

export interface WorkerSettingsPayload {
  pricingConfig?: PriceRangeConfig;
  alertAcks?: AlertAcksMap;
  cashflowGoalOverride?: CashflowGoalOverride | null;
  /** Unified shared long-term memory facts (read-only use in the engine). */
  longMemory?: LongMemoryFact[];
  activeSection?: AgentSectionId;
  selectedReportDate?: string;
  liveCashflow?: unknown;
}

export type WorkerRequestType =
  | "init"
  | "refresh"
  | "updateSettings"
  | "getAnomalies"
  | "getDigest"
  | "getDatasets"
  | "query";

export interface WorkerRequestMessage {
  id: string;
  type: WorkerRequestType;
  payload?: Record<string, unknown>;
}

export interface WorkerResponseMessage {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

function normalizeBaseUrl(raw?: string): string {
  const s = (raw || "./").trim();
  return s.endsWith("/") ? s : `${s}/`;
}

async function defaultFetchJson(
  filename: string,
  baseUrl: string,
): Promise<unknown> {
  const url = `${baseUrl}${filename}?t=${Date.now()}`;
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} loading ${filename}`);
  }
  return res.json();
}

function isAlertActive(alertId: string, acks: AlertAcksMap): boolean {
  const entry = acks[alertId];
  if (!entry) return true;
  if (entry.status === "resolved" || entry.status === "acknowledged") {
    return false;
  }
  if (entry.status === "snoozed" && entry.expiresAt) {
    const exp = Date.parse(entry.expiresAt);
    if (Number.isFinite(exp) && exp > Date.now()) {
      return false;
    }
  }
  return true;
}

/**
 * Pure Web Worker / inline-fallback engine.
 * Runs ONLY JSON fetching, indexing, anomaly scanning, query execution, and digest building.
 * NEVER touches localStorage, Firestore, or DOM.
 */
export function createAgentWorkerEngine(options?: {
  fetchJson?: (filename: string, baseUrl: string) => Promise<unknown>;
}) {
  const fetchJson = options?.fetchJson ?? defaultFetchJson;

  let baseUrl = "./";
  let pricingConfig: PriceRangeConfig = {
    ...DEFAULT_PRICE_RANGE_CONFIG,
    overrides: {},
  };
  let alertAcks: AlertAcksMap = {};
  let cashflowGoalOverride: CashflowGoalOverride | null = null;
  let longMemory: LongMemoryFact[] = [];
  let localSalesReports: unknown[] = [];
  let liveCashflowSummary: unknown = undefined;
  let activeSection: AgentSectionId | undefined;
  let selectedReportDate: string | undefined;
  let datasets: Record<string, unknown> = {};
  let anomalies: AgentAnomaly[] = [];
  let digest: CompactContextDigest = {
    generatedAt: new Date().toISOString(),
    anomalySummary: { danger: 0, warning: 0, info: 0, topAlerts: [] },
  };
  let hasLoadedOnce = false;

  function buildToolContext(
    readOnlyMode = false,
    history?: AgentChatHistoryItem[],
  ): AgentToolContext {
    return {
      datasets: {
        ...datasets,
        ...(cashflowGoalOverride ? { cashflowGoalOverride } : {}),
      },
      pricingConfig,
      alertAcks,
      readOnlyMode,
      baseUrl,
      ...(longMemory.length ? { longMemory } : {}),
      ...(activeSection ? { activeSection } : {}),
      ...(selectedReportDate ? { selectedReportDate } : {}),
      ...(history?.length ? { history } : {}),
    };
  }

  async function recompute(): Promise<void> {
    wireDefaultAdapters();
    const adapters = getRegisteredAdapters();
    const ctx = buildToolContext(false);

    const anomalyResults = await Promise.all(
      adapters.map(async (adapter) => {
        try {
          return await adapter.scanAnomalies(ctx);
        } catch (err) {
          console.warn(`Adapter scanAnomalies failed (${adapter.id}):`, err);
          return [] as AgentAnomaly[];
        }
      }),
    );

    const deduped = new Map<string, AgentAnomaly>();
    for (const list of anomalyResults) {
      for (const item of list) {
        if (item?.id && !deduped.has(item.id)) {
          deduped.set(item.id, item);
        }
      }
    }

    anomalies = Array.from(deduped.values()).sort(compareAlertsByPriority);

    const activeAnomalies = anomalies.filter((a) =>
      isAlertActive(a.id, alertAcks),
    );
    const danger = activeAnomalies.filter(
      (a) => a.severity === "danger",
    ).length;
    const warning = activeAnomalies.filter(
      (a) => a.severity === "warning",
    ).length;
    const info = activeAnomalies.filter((a) => a.severity === "info").length;

    const sections: Record<string, unknown> = {};
    let salesDigest: CompactContextDigest["sales"] | undefined;
    let cashflowDigest: CompactContextDigest["cashflow"] | undefined;
    let inventoryDigest: CompactContextDigest["inventory"] | undefined;

    const digestCtx: AgentToolContext = {
      ...ctx,
      precomputedAnomalies: anomalies,
    };

    for (const adapter of adapters) {
      try {
        const d = adapter.buildDigest(digestCtx);
        if (!d) continue;
        if (adapter.id === "sales") {
          salesDigest = d as unknown as CompactContextDigest["sales"];
        } else if (adapter.id === "cashflow") {
          cashflowDigest = d as unknown as CompactContextDigest["cashflow"];
        } else if (adapter.id === "inventory") {
          inventoryDigest = d as unknown as CompactContextDigest["inventory"];
        } else {
          sections[adapter.id] = d;
        }
      } catch (err) {
        console.warn(`Adapter buildDigest failed (${adapter.id}):`, err);
      }
    }

    digest = {
      generatedAt: new Date().toISOString(),
      ...(activeSection ? { activeSection } : {}),
      ...(selectedReportDate ? { selectedReportDate } : {}),
      sales: salesDigest,
      cashflow: cashflowDigest,
      inventory: inventoryDigest,
      anomalySummary: {
        danger,
        warning,
        info,
        topAlerts: activeAnomalies.slice(0, 8).map((a) => ({
          id: a.id,
          severity: a.severity,
          category: a.category,
          title: a.title,
        })),
      },
      ...(Object.keys(sections).length > 0 ? { sections } : {}),
    };
  }

  async function refresh(
    section?: AgentSectionId,
    incomingLocalSalesReports?: unknown[],
    incomingLiveCashflow?: unknown,
  ): Promise<void> {
    if (Array.isArray(incomingLocalSalesReports)) {
      localSalesReports = incomingLocalSalesReports;
    }
    if (incomingLiveCashflow !== undefined) {
      liveCashflowSummary = incomingLiveCashflow;
    }

    const targets: Array<{ key: string; file: string }> = [];
    if (!section || section === "sales" || section === "pricing") {
      targets.push({ key: "sales", file: "sales_data.json" });
    }
    if (
      !section ||
      section === "cashflow" ||
      (section === "sales" && !datasets.cashflow)
    ) {
      targets.push({ key: "cashflow", file: "cashflow_data.json" });
      targets.push({ key: "cashflowConfig", file: "cashflow_config.json" });
      // Archived cashflow weeks for week-over-week comparison (Q26).
      // The file is empty ([]) on the current snapshot, so the engine
      // answers plainly that no previous cycle is stored until an
      // archive exists (IndexedDB/Firestore archives feed the same key
      // in the cashflow page; the worker only reads the static file).
      targets.push({ key: "cashflowHistory", file: "cashflow_history.json" });
    }
    if (!section || section === "inventory") {
      targets.push({ key: "inventory", file: "inventory_data.json" });
    }

    const results = await Promise.allSettled(
      targets.map(async (t) => ({
        key: t.key,
        data: await fetchJson(t.file, baseUrl),
      })),
    );

    const nextDatasets = { ...datasets };
    for (const res of results) {
      if (res.status === "fulfilled" && res.value.data !== undefined) {
        nextDatasets[res.value.key] = res.value.data;
      }
    }

    if (
      (!section || section === "sales" || section === "pricing") &&
      localSalesReports.length > 0
    ) {
      nextDatasets.sales = mergeSalesReportsByDate(
        nextDatasets.sales,
        localSalesReports,
        false,
      );
    }

    if (
      (!section || section === "cashflow" || section === "sales") &&
      liveCashflowSummary !== undefined
    ) {
      nextDatasets.liveCashflow = liveCashflowSummary;
    }

    datasets = nextDatasets;
    hasLoadedOnce = true;
    await recompute();
  }

  async function init(payload?: WorkerInitPayload): Promise<void> {
    if (payload?.baseUrl) {
      baseUrl = normalizeBaseUrl(payload.baseUrl);
    }
    if (payload?.pricingConfig) {
      pricingConfig = payload.pricingConfig;
    }
    if (payload?.alertAcks) {
      alertAcks = payload.alertAcks;
    }
    if (payload?.cashflowGoalOverride !== undefined) {
      cashflowGoalOverride = payload.cashflowGoalOverride;
    }
    if (Array.isArray(payload?.longMemory)) {
      longMemory = payload.longMemory;
    }
    if (Array.isArray(payload?.localSalesReports)) {
      localSalesReports = payload.localSalesReports;
    }
    if (payload?.liveCashflow !== undefined) {
      liveCashflowSummary = payload.liveCashflow;
    }
    await refresh();
  }

  async function updateSettings(
    payload?: WorkerSettingsPayload,
  ): Promise<void> {
    let needsRecompute = false;
    if (payload?.pricingConfig) {
      pricingConfig = payload.pricingConfig;
      needsRecompute = true;
    }
    if (payload?.alertAcks) {
      alertAcks = payload.alertAcks;
      needsRecompute = true;
    }
    if (payload?.cashflowGoalOverride !== undefined) {
      cashflowGoalOverride = payload.cashflowGoalOverride;
      needsRecompute = true;
    }
    if (Array.isArray(payload?.longMemory)) {
      longMemory = payload.longMemory;
      needsRecompute = true;
    }
    if (payload && "activeSection" in payload) {
      activeSection = payload.activeSection;
      if (hasLoadedOnce) {
        digest = {
          ...digest,
          ...(activeSection ? { activeSection } : { activeSection: undefined }),
        };
        if (!activeSection) delete digest.activeSection;
      }
    }
    if (payload && "selectedReportDate" in payload) {
      selectedReportDate = payload.selectedReportDate;
      if (hasLoadedOnce) {
        digest = {
          ...digest,
          ...(selectedReportDate
            ? { selectedReportDate }
            : { selectedReportDate: undefined }),
        };
        if (!selectedReportDate) delete digest.selectedReportDate;
      }
    }
    if (payload && "liveCashflow" in payload) {
      liveCashflowSummary = payload.liveCashflow;
      if (hasLoadedOnce) {
        datasets = { ...datasets, liveCashflow: payload.liveCashflow };
      }
      needsRecompute = true;
    }
    if (hasLoadedOnce && needsRecompute) {
      await recompute();
    }
  }

  async function ensureLoaded(): Promise<void> {
    if (!hasLoadedOnce) {
      await refresh();
    }
  }

  return {
    init,
    refresh,
    updateSettings,
    async getAnomalies(): Promise<AgentAnomaly[]> {
      await ensureLoaded();
      return anomalies;
    },
    async getDigest(): Promise<CompactContextDigest> {
      await ensureLoaded();
      return digest;
    },
    async getDatasets(): Promise<Record<string, unknown>> {
      await ensureLoaded();
      return {
        ...datasets,
        ...(cashflowGoalOverride ? { cashflowGoalOverride } : {}),
      };
    },
    async query(
      input: string,
      readOnlyMode = false,
      history?: AgentChatHistoryItem[],
    ): Promise<AgentQueryResult | null> {
      await ensureLoaded();
      return executeDeterministicQuery(
        input,
        buildToolContext(readOnlyMode, history),
      );
    },
  };
}

// Attach dedicated Web Worker RPC listener ONLY when running inside a real WorkerGlobalScope.
const workerGlobalCtor = (
  globalThis as unknown as {
    WorkerGlobalScope?: new (...args: unknown[]) => unknown;
  }
).WorkerGlobalScope;

const isDedicatedWorker =
  typeof workerGlobalCtor === "function" &&
  typeof self !== "undefined" &&
  self instanceof workerGlobalCtor;

if (isDedicatedWorker) {
  const engine = createAgentWorkerEngine();
  self.onmessage = async (event: MessageEvent<WorkerRequestMessage>) => {
    const msg = event.data;
    if (!msg || !msg.id) return;
    try {
      let data: unknown;
      switch (msg.type) {
        case "init":
          await engine.init(msg.payload as WorkerInitPayload);
          data = { ok: true };
          break;
        case "refresh":
          await engine.refresh(
            msg.payload?.section as AgentSectionId | undefined,
            Array.isArray(msg.payload?.localSalesReports)
              ? msg.payload.localSalesReports
              : undefined,
            msg.payload?.liveCashflow,
          );
          data = { ok: true };
          break;
        case "updateSettings":
          await engine.updateSettings(msg.payload as WorkerSettingsPayload);
          data = { ok: true };
          break;
        case "getAnomalies":
          data = await engine.getAnomalies();
          break;
        case "getDigest":
          data = await engine.getDigest();
          break;
        case "getDatasets":
          data = await engine.getDatasets();
          break;
        case "query":
          data = await engine.query(
            String(msg.payload?.input ?? ""),
            Boolean(msg.payload?.readOnlyMode),
            Array.isArray(msg.payload?.history)
              ? (msg.payload.history as AgentChatHistoryItem[])
              : undefined,
          );
          break;
        default:
          throw new Error(`Unknown worker message type: ${String(msg.type)}`);
      }
      const response: WorkerResponseMessage = { id: msg.id, ok: true, data };
      self.postMessage(response);
    } catch (err) {
      const response: WorkerResponseMessage = {
        id: msg.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(response);
    }
  };
}
