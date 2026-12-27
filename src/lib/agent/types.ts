export type AgentSectionId =
  | "sales"
  | "pricing"
  | "cashflow"
  | "inventory"
  | (string & {});

export type AlertSeverity = "danger" | "warning" | "info";

export type AnomalyCategory =
  | "unit_error"
  | "price_deviation"
  | "market_shift"
  | "stop_supply"
  | "late_customers"
  | "reconciliation"
  | "cashflow"
  | "inventory";

export interface AgentAnomaly {
  id: string;
  section: AgentSectionId;
  category: AnomalyCategory;
  severity: AlertSeverity;
  title: string;
  message: string;
  entityName?: string;
  productName?: string;
  customerName?: string;
  date?: string;
  metricValue?: number;
  baselineValue?: number;
  deviationPct?: number;
  unit?: string;
  route?: string;
  routeQuery?: Record<string, string>;
  meta?: Record<string, unknown>;
  createdAt?: string;
}

export type ExportColumnType =
  | "string"
  | "number"
  | "currency"
  | "percent"
  | "date";

export type ExportCellTone =
  | "default"
  | "danger"
  | "warning"
  | "info"
  | "success"
  | "muted";

export interface ExportColumnSpec {
  key: string;
  header: string;
  type?: ExportColumnType;
  width?: number;
  align?: "right" | "center" | "left";
}

export type ExportRowValue = string | number | boolean | null | undefined;
export type ExportRowRecord = Record<string, ExportRowValue>;

export interface ExportKpiItem {
  label: string;
  value: string | number;
  tone?: ExportCellTone;
}

export interface CashflowDueOverdueRow {
  rank: number;
  customerName: string;
  currentBalance: number;
  expectedAmount: number;
  totalCollected: number;
  collectedCash: number;
  collectedBank: number;
  collectedSheet: number;
  dueDate: string;
  isDueToday: boolean;
  isOverdue: boolean;
  isPinned: boolean;
  rate: number;
  statusLabel: "لم يسدد" | "جزئي" | "مسدد" | "لا يوجد استحقاق";
  remaining: number;
  notes: string;
}

export interface CashflowLateRow {
  rank: number;
  customerName: string;
  currentBalance: number;
  totalSales: number;
  orderCount: number;
  lastPurchaseDate: string;
  daysStopped: number;
  medianGapDays: number;
  daysOverdue: number;
  riskTier: "خطر مزدوج" | "فرصة مبيعات";
  inDueSheet: boolean;
}

export interface CashflowVipRow {
  rank: number;
  customerName: string;
  currentBalance: number;
  totalSales: number;
  avgMonthlySales: number;
  orderCount: number;
  collectionRatio: number;
  lastPurchaseDate: string;
  daysStopped: number;
  recoveryTier: "مهم" | "متوسط" | "أرشيف";
}

export interface ExportTableSpec {
  id?: string;
  title: string;
  subtitle?: string;
  sheetName?: string;
  columns: ExportColumnSpec[];
  rows: ExportRowRecord[];
  rowTones?: Array<ExportCellTone | undefined>;
  totalsRow?: ExportRowRecord;
  kpis?: ExportKpiItem[];
  generatedAt?: string;
  orientation?: "portrait" | "landscape";
  variant?: "default" | "cashflow-due-overdue" | "cashflow-late" | "cashflow-vip" | "cashflow-vip-archive";
  dueOverdueRows?: CashflowDueOverdueRow[];
  lateRows?: CashflowLateRow[];
  vipRows?: CashflowVipRow[];
}

export interface ExportWorkbookSpec {
  filename: string;
  title?: string;
  createdAt?: string;
  tables: ExportTableSpec[];
}

export interface ProductPriceOverride {
  minPrice?: number;
  maxPrice?: number;
  wholesaleMinPrice?: number;
  wholesaleMaxPrice?: number;
  retailMinPrice?: number;
  retailMaxPrice?: number;
  deviationPct?: number;
  note?: string;
}

export interface PriceRangeConfig {
  deviationPct: number;
  shortWindowDays: number;
  longWindowDays: number;
  wholesaleThresholdKg: number;
  marketShiftThresholdPct: number;
  minLineAmount: number;
  overrides: Record<string, ProductPriceOverride>;
  updatedAt?: string;
}

export const DEFAULT_PRICE_RANGE_CONFIG: PriceRangeConfig = {
  deviationPct: 3,
  shortWindowDays: 14,
  longWindowDays: 60,
  wholesaleThresholdKg: 1000,
  marketShiftThresholdPct: 65,
  minLineAmount: 500,
  overrides: {},
};

export type AiProviderId =
  | "auto-cloud"
  | "gemini"
  | "groq"
  | "openrouter"
  | "freellmapi"
  | "openai-compatible";

export interface CloudKeyEntry {
  id: string;
  provider: Exclude<AiProviderId, "auto-cloud">;
  label?: string;
  apiKey: string;
  model?: string;
  baseUrl?: string;
  enabled?: boolean;
}

export interface LocalSecretsVault {
  provider: AiProviderId;
  apiKey: string;
  model: string;
  baseUrl: string;
  cloudKeys?: CloudKeyEntry[];
  telegramBotToken: string;
  telegramChatId: string;
  /**
   * Second recipient for the automatic Telegram messages: management's own
   * personal Telegram account (user decision 2026-12-04). The user enters
   * this Chat ID himself in the bot settings Telegram section; automatic
   * messages go to BOTH telegramChatId and telegramManagementChatId.
   * Stored in the same encrypted device vault as telegramChatId.
   */
  telegramManagementChatId: string;
  dailyTokenCap: number;
  updatedAt?: string;
}

export type AlertAckStatus = "acknowledged" | "snoozed" | "resolved";

export interface AlertAckEntry {
  ackAt: string;
  status: AlertAckStatus;
  note?: string;
  expiresAt?: string;
}

export type AlertAcksMap = Record<string, AlertAckEntry>;

export interface CashflowGoalOverride {
  weeklyGoal: number;
  updatedAt: string;
  reason?: string;
}

export type AgentAction =
  | {
      type: "navigate";
      label: string;
      to: string;
      search?: Record<string, string>;
    }
  | {
      type: "export_excel";
      label: string;
      workbook: ExportWorkbookSpec;
    }
  | {
      type: "export_pdf";
      label: string;
      table: ExportTableSpec;
    }
  | {
      type: "print";
      label: string;
      table?: ExportTableSpec;
      layout?: "pc" | "mobile";
    }
  | {
      type: "mutate_cashflow_goal";
      label: string;
      newGoal: number;
      currentGoal: number;
      reason?: string;
      requiresConfirmation: true;
    }
  | {
      type: "mutate_pricing_config";
      label: string;
      patch: Partial<PriceRangeConfig>;
      requiresConfirmation: true;
    }
  | {
      type: "send_telegram";
      label: string;
      text: string;
      requiresConfirmation?: boolean;
    }
  | {
      type: "copy_whatsapp";
      label: string;
      text: string;
    };

export interface AgentQueryKpi {
  label: string;
  value: string;
  rawValue?: number;
  tone?: AlertSeverity | "success" | "neutral";
}

export interface AgentCitation {
  label: string;
  section: AgentSectionId;
  date?: string;
}

export interface AgentTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type AgentErrorCode =
  | "NO_KEY"
  | "RATE_LIMIT"
  | "TIMEOUT"
  | "BUDGET_EXCEEDED"
  | "NETWORK";

export type InvoiceUnit = "kg" | "ton" | "bag" | "unknown";

export interface AgentImageInput {
  dataUrl: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  caption?: string;
}

export interface ExtractedInvoiceLine {
  rawName: string;
  qty: number | null;
  unit: InvoiceUnit;
  bagWeightKg: number | null;
  unitPrice: number | null;
  priceUnit: InvoiceUnit;
  lineTotal: number | null;
  clarity: "clear" | "unclear";
  clarityNote?: string;
}

export interface ExtractedInvoicePayload {
  documentKind?: "invoice" | "quantity_slip";
  invoiceType: "sales" | "purchase" | "unknown";
  partyName: string | null;
  invoiceDate: string | null;
  invoiceNumber: string | null;
  lines: ExtractedInvoiceLine[];
  subtotal: number | null;
  discount: number | null;
  freight: number | null;
  tax: number | null;
  printedTotal: number | null;
  previousBalanceOrReturn: number | null;
  unclearFields: string[];
}

export interface AgentQueryMeta {
  sources?: Array<{
    source: "sales" | "cashflow" | "inventory" | "source";
    asOfDate: string;
  }>;
  candidates?: Array<{
    customerName: string;
    currentBalance?: number;
    dueDate?: string;
  }>;
  productLines?: Array<{
    date: string;
    product: string;
    qty: number;
    unitPrice: number;
    total: number;
  }>;
  unitTotals?: {
    feedKg: {
      count: number;
      totalQtyKg: number;
      recommendedRefillKg?: number;
    };
    piecesOrBags: {
      count: number;
      totalQtyPieces: number;
      recommendedRefillPieces?: number;
    };
  };
  channelTotals?: {
    cash: number;
    wallet: number;
    bank: number;
    other: number;
    total: number;
  };
  slipMatch?: {
    targetDate: string;
    matchedCustomer: string | null;
    sameDayInvoiceCount: number;
    allLinesResolvedKg: boolean;
    slipTotalKg: number;
    reportTotalKg: number;
    matchedLines: number;
    unmatchedLines: number;
    unresolvedBagLines: number;
  };
  [key: string]: unknown;
}

export interface AgentQueryResult {
  answer: string;
  source: "deterministic" | "llm" | "fallback";
  section?: AgentSectionId;
  kpis?: AgentQueryKpi[];
  table?: ExportTableSpec;
  workbook?: ExportWorkbookSpec;
  anomalies?: AgentAnomaly[];
  actions?: AgentAction[];
  citations?: AgentCitation[];
  meta?: AgentQueryMeta;
  tokenUsage?: AgentTokenUsage;
  usedProvider?: AiProviderId;
  usedModel?: string;
  visionModel?: string;
  visionTokens?: number;
  errorCode?: AgentErrorCode;
}

export interface CompactContextDigest {
  generatedAt: string;
  activeSection?: AgentSectionId;
  selectedReportDate?: string;
  sales?: {
    reportDate: string;
    totalSales: number;
    totalCollected: number;
    totalReceivables: number;
    collectionRate: number;
    customerCount: number;
    invoiceCount?: number;
    totalQty: number;
    rawQty: number;
    feedQty: number;
    reportCount112d: number;
    activePriceAlertCount?: number;
    topDebtorsSource?: "cashflow" | "sales";
    topDebtorsAsOfDate?: string;
    topDebtors: Array<{
      name: string;
      outstanding: number;
      dueDate?: string;
    }>;
    topProducts: Array<{
      name: string;
      qty: number;
      amount: number;
    }>;
  };
  cashflow?: {
    asOfDate?: string;
    weekStart: string;
    weekEnd: string;
    weeklyGoal: number;
    totalExpected: number;
    totalCollected: number;
    remainingToTarget: number;
    collectionRate: number;
    overdueCount: number;
    customerCount: number;
    cashAmount?: number;
    walletAmount?: number;
    bankAmount?: number;
    otherAmount?: number;
    unmatchedCount?: number;
    topOverdue?: Array<{
      customerName: string;
      remaining: number;
      dueDate: string;
    }>;
  };
  inventory?: {
    generatedAt: string;
    itemCount: number;
    criticalCount: number;
    lowCount: number;
    shortageAvgKgPerTon?: number;
    alerts: Array<{
      item: string;
      status: string;
      daysCover: number;
      deficitKg?: number;
    }>;
  };
  anomalySummary: {
    danger: number;
    warning: number;
    info: number;
    topAlerts: Array<{
      id: string;
      severity: AlertSeverity;
      category: AnomalyCategory;
      title: string;
    }>;
  };
  sections?: Record<string, unknown>;
}

export interface AgentToolParamProperty {
  type: "string" | "number" | "integer" | "boolean" | "array" | "object";
  description: string;
  enum?: string[];
  items?: AgentToolParamProperty;
}

export interface AgentToolParamSchema {
  type: "object";
  properties: Record<string, AgentToolParamProperty>;
  required?: string[];
}

export interface AgentChatHistoryItem {
  role: "user" | "assistant";
  content: string;
}

export interface AgentToolContext {
  datasets: Record<string, unknown>;
  pricingConfig: PriceRangeConfig;
  alertAcks: AlertAcksMap;
  readOnlyMode?: boolean;
  baseUrl?: string;
  activeSection?: AgentSectionId;
  selectedReportDate?: string;
  history?: AgentChatHistoryItem[];
  /**
   * Unified shared long-term memory facts (read-only use: alias lookup
   * and LLM context). Set by the data hub from the shared store; the
   * eval harness passes it directly. Absent = no facts known.
   */
  longMemory?: import("./long-memory").LongMemoryFact[];
  /**
   * Optional precomputed anomalies passed from the worker recompute loop
   * so buildDigest avoids re-running expensive anomaly scans.
   */
  precomputedAnomalies?: AgentAnomaly[];
}

export interface AgentToolDefinition {
  name: string;
  section: AgentSectionId;
  description: string;
  parameters: AgentToolParamSchema;
  readOnly?: boolean;
  requiresConfirmation?: boolean;
  execute: (
    args: Record<string, unknown>,
    context: AgentToolContext,
  ) => Promise<AgentQueryResult> | AgentQueryResult;
}

export interface SectionAdapter {
  id: AgentSectionId;
  label: string;
  description?: string;
  route: string;
  supportsDataRefresh?: boolean;
  scanAnomalies: (
    context: AgentToolContext,
  ) => Promise<AgentAnomaly[]> | AgentAnomaly[];
  buildDigest: (context: AgentToolContext) => Record<string, unknown> | null;
  query?: (
    intent: string,
    context: AgentToolContext,
  ) => Promise<AgentQueryResult | null> | AgentQueryResult | null;
  getTools: () => AgentToolDefinition[];
}

const ALERT_SEVERITY_RANK: Record<AlertSeverity, number> = {
  danger: 0,
  warning: 1,
  info: 2,
};

/**
 * Priority rank for alerts (user decision 2026-12-04 — inventory moved up):
 * 0 = Pricing (`unit_error`, `price_deviation`, `market_shift`, or `section === "pricing"`)
 * 1 = Inventory shortages (`section === "inventory"` or `category === "inventory"`)
 * 2 = Late customers (`late_customers`) — any customer late past his
 *     normal buying time (user decision 2026-12-05; was VIP churn)
 * 3 = All other operational/cashflow alerts
 * Used by BOTH the report ordering (AlertsTab, data-worker) and the
 * Telegram alerts summary ordering (formatAlertsSummaryText) — one
 * comparator, one order everywhere.
 */
export function getAlertPriorityRank(anomaly: AgentAnomaly): number {
  if (
    anomaly.section === "pricing" ||
    anomaly.category === "unit_error" ||
    anomaly.category === "price_deviation" ||
    anomaly.category === "market_shift"
  ) {
    return 0;
  }
  if (
    anomaly.section === "inventory" ||
    anomaly.category === "inventory"
  ) {
    return 1;
  }
  if (anomaly.category === "late_customers") {
    return 2;
  }
  return 3;
}

/**
 * Shared alert comparator: Pricing first -> Inventory second -> Late customers
 * third -> all others, then severity (`danger` -> `warning` -> `info`)
 * and magnitude descending.
 */
export function compareAlertsByPriority(
  a: AgentAnomaly,
  b: AgentAnomaly,
): number {
  const priDiff = getAlertPriorityRank(a) - getAlertPriorityRank(b);
  if (priDiff !== 0) return priDiff;
  const sevDiff =
    (ALERT_SEVERITY_RANK[a.severity] ?? 9) -
    (ALERT_SEVERITY_RANK[b.severity] ?? 9);
  if (sevDiff !== 0) return sevDiff;
  return Math.abs(b.deviationPct ?? 0) - Math.abs(a.deviationPct ?? 0);
}
