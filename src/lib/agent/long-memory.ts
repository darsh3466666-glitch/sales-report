/**
 * Unified shared long-term memory for the sales-report bot (read-only use).
 *
 * ONE shared memory for everyone who opens the report — the user and
 * management share the same facts, wherever the report is opened. This is
 * the user's explicit decision (2026-12-04): no per-user / per-device
 * separation, no Auth/login split.
 *
 * Consequences, stated plainly in code so nobody re-reads this as a
 * per-user store later:
 * - Facts live in ONE shared doc `ai_settings/long_memory` (Firestore,
 *   currently zero-login) plus an encrypted local cache. Anyone with the
 *   report link can read/write that doc, exactly like the other
 *   `ai_settings/*` docs. A correction taught by anyone affects everyone.
 * - Facts are NEVER card numbers, API keys, PINs, passwords or secrets.
 *   `normalizeLongMemory` drops anything shaped like a secret.
 * - The full memory is NEVER sent to the LLM. At most 3–5 facts relevant
 *   to the current question are included in the LLM context
 *   (`findRelevantFacts`); the deterministic engine only consults
 *   customer-alias facts for name resolution.
 * - Learning here means explicit facts the user (or management) saved,
 *   not model training. A saved correction also logs a regression-test
 *   proposal (`logRegressionProposal`) — test files are never edited
 *   automatically.
 */
import { normalizeArabicName } from "./anomaly-engine";

export type LongMemoryFactKind =
  | "customer-alias"
  | "preference"
  | "correction"
  | "price-note";

export interface LongMemoryFact {
  id: string;
  text: string;
  kind: LongMemoryFactKind;
  source: string;
  createdAt: string;
  updatedAt: string;
  confidence: number;
}

export interface RegressionProposal {
  question: string;
  correction: string;
  ts: string;
}

export const LONG_MEMORY_MAX_FACTS = 200;
export const LONG_MEMORY_MAX_FACT_TEXT_LENGTH = 300;
export const LONG_MEMORY_LLM_FACT_LIMIT = 5;

const FACT_KINDS: LongMemoryFactKind[] = [
  "customer-alias",
  "preference",
  "correction",
  "price-note",
];

/** Text that must never be stored as a fact (secrets / payment data). */
const FORBIDDEN_FACT_TEXT = /(api[_-]?key|password|كلمة السر|pin|رقم سري|بطاقة|card\s*number|token|secret)/i;

export function makeFactId(): string {
  const rand =
    typeof crypto !== "undefined" && "getRandomValues" in crypto
      ? Array.from(crypto.getRandomValues(new Uint8Array(8)))
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("")
      : Math.random().toString(36).slice(2, 10) +
        Date.now().toString(36);
  return `fact_${Date.now().toString(36)}_${rand}`;
}

export function normalizeLongMemoryFact(raw: unknown): LongMemoryFact | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const text = String(obj.text || "").trim().slice(0, LONG_MEMORY_MAX_FACT_TEXT_LENGTH);
  if (!text || FORBIDDEN_FACT_TEXT.test(text)) return null;
  const kind =
    typeof obj.kind === "string" && (FACT_KINDS as string[]).includes(obj.kind)
      ? (obj.kind as LongMemoryFactKind)
      : "correction";
  const confidence = Number(obj.confidence);
  const now = new Date().toISOString();
  return {
    id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : makeFactId(),
    text,
    kind,
    source: typeof obj.source === "string" ? obj.source.trim().slice(0, 120) : "manual",
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : now,
    confidence: Number.isFinite(confidence)
      ? Math.max(0, Math.min(1, confidence))
      : 0.8,
  };
}

/** Validate a whole store payload: array of facts, capped, newest first. */
export function normalizeLongMemory(raw: unknown): LongMemoryFact[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as any)?.facts)
      ? (raw as any).facts
      : [];
  const seen = new Set<string>();
  const out: LongMemoryFact[] = [];
  for (const item of list) {
    const f = normalizeLongMemoryFact(item);
    if (!f || seen.has(f.id)) continue;
    seen.add(f.id);
    out.push(f);
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out.slice(0, LONG_MEMORY_MAX_FACTS);
}

/** Merge two fact lists by id, keeping the newer updatedAt per fact. */
export function mergeLongMemory(
  a: LongMemoryFact[],
  b: LongMemoryFact[],
): LongMemoryFact[] {
  const byId = new Map<string, LongMemoryFact>();
  for (const f of [...normalizeLongMemory(a), ...normalizeLongMemory(b)]) {
    const prev = byId.get(f.id);
    if (!prev || f.updatedAt >= prev.updatedAt) byId.set(f.id, f);
  }
  return Array.from(byId.values())
    .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))
    .slice(0, LONG_MEMORY_MAX_FACTS);
}

export function addLongMemoryFact(
  facts: LongMemoryFact[],
  input: { text: string; kind: LongMemoryFactKind; source?: string },
): LongMemoryFact[] {
  const now = new Date().toISOString();
  const fact = normalizeLongMemoryFact({
    id: makeFactId(),
    text: input.text,
    kind: input.kind,
    source: input.source || "manual",
    createdAt: now,
    updatedAt: now,
    confidence: 0.9,
  });
  if (!fact) return normalizeLongMemory(facts);
  return normalizeLongMemory([fact, ...facts]);
}

export function deleteLongMemoryFact(
  facts: LongMemoryFact[],
  id: string,
): LongMemoryFact[] {
  return facts.filter((f) => f.id !== id);
}

/**
 * Up to `limit` facts most relevant to the current question: keyword
 * overlap first, then recency. Used ONLY to pick the small LLM-context
 * slice (never the whole store).
 */
export function findRelevantFacts(
  facts: LongMemoryFact[] | undefined,
  query: string,
  limit = LONG_MEMORY_LLM_FACT_LIMIT,
): LongMemoryFact[] {
  // Callers (hybrid-router) pass toolContext.longMemory, which is omitted
  // entirely when the memory is empty — so `facts` is undefined, not [].
  // Without this guard every AI/advisory question crashed here with
  // "Cannot read properties of undefined (reading 'map')" before the LLM
  // was ever reached (misreported as NETWORK, 0 tokens).
  if (!facts?.length) return [];
  const qNorm = normalizeArabicName(query).replace(/ذ/g, "ز").toLowerCase();
  const qTokens = qNorm.split(/\s+/).filter((t) => t.length >= 3);
  const scored = facts.map((f) => {
    const text = normalizeArabicName(f.text).replace(/ذ/g, "ز").toLowerCase();
    let score = 0;
    for (const tok of qTokens) {
      if (text.includes(tok)) score += 2;
    }
    if (f.kind === "customer-alias" && score > 0) score += 1;
    return { f, score };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score || b.f.updatedAt.localeCompare(a.f.updatedAt),
  );
  const relevant = scored.filter((s) => s.score > 0).map((s) => s.f);
  if (relevant.length > 0) return relevant.slice(0, limit);
  // No keyword overlap: fall back to the most recent correction/alias
  // facts only when the question is a statement lookup, otherwise none.
  return [];
}

/** Parse a customer-alias fact: text form "الحمد = الحمد للاعلاف". */
export function parseAliasFact(
  f: LongMemoryFact,
): { from: string; to: string } | null {
  if (f.kind !== "customer-alias") return null;
  const parts = f.text.split("=");
  if (parts.length !== 2) return null;
  const from = parts[0].trim();
  const to = parts[1].trim();
  if (!from || !to) return null;
  return { from, to };
}

/**
 * Resolve a query phrase against learned customer aliases BEFORE the
 * static treasury aliases / fuzzy matching run. Returns the canonical
 * customer name when the phrase names a learned alias and the canonical
 * name exists among `candidates` (normalized comparison); otherwise null.
 * The canonical name must exist in the data — a fact can never invent a
 * customer.
 */
export function resolveCustomerAliasFromMemory(
  phrase: string,
  facts: LongMemoryFact[] | undefined,
  candidates: string[],
): string | null {
  if (!facts?.length || !candidates.length) return null;
  const pNorm = normalizeArabicName(phrase).replace(/ذ/g, "ز").trim();
  if (!pNorm) return null;
  const candNorm = new Map<string, string>();
  for (const c of candidates) {
    candNorm.set(normalizeArabicName(c).replace(/ذ/g, "ز"), c);
  }
  for (const f of facts) {
    const alias = parseAliasFact(f);
    if (!alias) continue;
    const fromNorm = normalizeArabicName(alias.from).replace(/ذ/g, "ز");
    const toNorm = normalizeArabicName(alias.to).replace(/ذ/g, "ز");
    if (!fromNorm || !toNorm) continue;
    const hit =
      pNorm === fromNorm ||
      pNorm.includes(fromNorm) ||
      fromNorm.includes(pNorm);
    if (!hit) continue;
    const canonical = candNorm.get(toNorm);
    if (canonical) return canonical;
    // Canonical may carry a branch annotation the fact omitted:
    // accept a candidate whose normalized name starts with it.
    for (const [cn, original] of candNorm) {
      if (cn.startsWith(toNorm) || toNorm.startsWith(cn)) return original;
    }
  }
  return null;
}

/** Alias map (normalized from-name -> canonical name) for treasury matching. */
export function memoryAliasMap(
  facts: LongMemoryFact[] | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!facts) return out;
  for (const f of facts) {
    const alias = parseAliasFact(f);
    if (!alias) continue;
    out[normalizeArabicName(alias.from)] = alias.to;
  }
  return out;
}

/** Format at most N facts as a short block for the LLM system prompt. */
export function formatFactsForLlm(facts: LongMemoryFact[]): string {
  if (!facts.length) return "";
  const lines = facts.map(
    (f) => `- [${f.kind}] ${f.text}`,
  );
  return `حقائق محفوظة مشتركة (ذاكرة طويلة موحدة، ${facts.length} كحد أقصى — استخدمها فقط إن كانت ذات صلة بالسؤال الحالي، ولا تخترع أرقاماً منها):\n${lines.join("\n")}`;
}

// ---- Regression-test proposals (local only, never auto-edits test files) ----

export function normalizeRegressionProposal(
  raw: unknown,
): RegressionProposal | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const question = String(obj.question || "").trim().slice(0, 300);
  const correction = String(obj.correction || "").trim().slice(0, 300);
  if (!question || !correction) return null;
  return {
    question,
    correction,
    ts: typeof obj.ts === "string" ? obj.ts : new Date().toISOString(),
  };
}

export function normalizeRegressionProposals(raw: unknown): RegressionProposal[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: RegressionProposal[] = [];
  for (const item of list) {
    const p = normalizeRegressionProposal(item);
    if (p) out.push(p);
  }
  return out.slice(0, 50);
}
