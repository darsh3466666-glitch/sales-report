/**
 * Local-only observability log for the agent (point 7).
 *
 * Records one entry per bot query: timestamp, question (truncated), path
 * taken (deterministic / llm / fallback), section, model/provider and token
 * usage when an LLM was used, latency, and error code when it failed.
 *
 * LOCAL ONLY: stored in localStorage, capped at the last 100 entries. Nothing
 * here leaves the device — no Firestore, no network. Use readAgentQueryLog()
 * in the agent settings tab to view it, and clearAgentQueryLog() to wipe it.
 */

export const AGENT_QUERY_LOG_KEY = "agent_query_log_v1";
export const AGENT_QUERY_LOG_MAX_ENTRIES = 100;

export type AgentQueryLogPath = "deterministic" | "llm" | "fallback" | string;

export interface AgentQueryLogEntry {
  /** ISO timestamp of when the query finished. */
  ts: string;
  /** User question, truncated to 80 chars (local only). */
  question: string;
  /** Path taken: result.source — deterministic / llm / fallback. */
  path: AgentQueryLogPath;
  section?: string;
  model?: string;
  provider?: string;
  tokens?: number;
  latencyMs: number;
  errorCode?: string;
}

export function readAgentQueryLog(): AgentQueryLogEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(AGENT_QUERY_LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as AgentQueryLogEntry[];
  } catch {
    return [];
  }
}

export function appendAgentQueryLog(
  entry: Omit<AgentQueryLogEntry, "ts"> & { ts?: string },
): void {
  if (typeof window === "undefined") return;
  try {
    const entries = readAgentQueryLog();
    entries.push({
      ...entry,
      ts: entry.ts || new Date().toISOString(),
    });
    const trimmed = entries.slice(-AGENT_QUERY_LOG_MAX_ENTRIES);
    window.localStorage.setItem(
      AGENT_QUERY_LOG_KEY,
      JSON.stringify(trimmed),
    );
  } catch {
    // Ignore storage/quota errors — logging must never break answering.
  }
}

export function clearAgentQueryLog(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(AGENT_QUERY_LOG_KEY);
  } catch {
    // ignore
  }
}
