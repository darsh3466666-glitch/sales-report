/**
 * Number verification for LLM answers (point 5).
 *
 * The system prompt already forbids inventing numbers, but nothing in code
 * checked the final answer. This helper compares every significant number in
 * an LLM answer against the numbers that actually came from tools/digest,
 * and FLAGS (never silently drops) any number it cannot trace.
 *
 * What counts as verified:
 * - a number present in the digest, the returned table, KPIs or anomalies
 * - a simple derivation of two such numbers: a percentage a/b*100 (1 decimal),
 *   a difference a-b, or a sum a+b
 * - counts: table row counts / anomaly counts
 * Small numbers (< 100, e.g. "3 خطوات", counts, day numbers) and dates are
 * not checked — only amounts, balances and percentages are the risk.
 * Deterministic (non-LLM) answers never go through this helper.
 */

export interface AnswerNumberSources {
  /** The live digest JSON sent to the model. */
  digest?: unknown;
  /** The user prompt itself (its numbers come from prior verified results). */
  prompt?: string;
  /** Optional extra verified numbers (e.g. extracted directly from invoice images). */
  extraAllowedNumbers?: number[];
  table?: {
    rows?: Array<Record<string, unknown>>;
    totalRows?: number;
  } | null;
  kpis?: Array<{ rawValue?: number | string }> | null;
  anomalies?: Array<{
    metricValue?: number | string;
    baselineValue?: number | string;
  }> | null;
}

const ARABIC_DIGITS: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

function toWesternDigits(token: string): string {
  return token.replace(/[٠-٩]/g, (d) => ARABIC_DIGITS[d] ?? d);
}

/** Numbers >= 100, or any number followed by %, excluding date-like tokens. */
export function extractSignificantNumbers(text: string): number[] {
  const found: number[] = [];
  // Strip ISO dates and times first so their parts are never treated as amounts.
  const cleaned = String(text || "")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, " ");
  const re = /[٠-٩\d][٠-٩\d,]*(?:\.[٠-٩\d]+)?\s*%/g;
  const rePlain = /[٠-٩\d][٠-٩\d,]*(?:\.[٠-٩\d]+)?/g;
  const percents = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    percents.add(m[0]);
    const n = Number(toWesternDigits(m[0]).replace(/[,%\s]/g, ""));
    if (Number.isFinite(n)) found.push(n);
  }
  while ((m = rePlain.exec(cleaned)) !== null) {
    if (percents.has(m[0])) continue;
    const n = Number(toWesternDigits(m[0]).replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    // Only amounts matter here; small ordinals/counts are not verified.
    if (Math.abs(n) < 100) continue;
    found.push(n);
  }
  return found;
}

function collectNumbers(value: unknown, out: Set<number>): void {
  if (typeof value === "number" && Number.isFinite(value)) {
    out.add(Math.round(value * 100) / 100);
    return;
  }
  if (typeof value === "string") {
    for (const n of extractSignificantNumbers(value)) {
      out.add(Math.round(n * 100) / 100);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNumbers(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectNumbers(v, out);
    }
  }
}

/** Raw numbers from all sources without pairwise derivations. */
export function collectRawAllowedNumbers(sources: AnswerNumberSources): Set<number> {
  const allowed = new Set<number>();
  collectNumbers(sources.digest, allowed);
  if (sources.prompt) collectNumbers(sources.prompt, allowed);
  if (sources.extraAllowedNumbers?.length) {
    collectNumbers(sources.extraAllowedNumbers, allowed);
  }
  if (sources.table?.rows) {
    allowed.add(sources.table.rows.length);
    if (typeof sources.table.totalRows === "number") {
      allowed.add(sources.table.totalRows);
    }
    collectNumbers(sources.table.rows, allowed);
  }
  if (sources.kpis) collectNumbers(sources.kpis, allowed);
  if (sources.anomalies) {
    allowed.add(sources.anomalies.length);
    collectNumbers(sources.anomalies, allowed);
  }
  return allowed;
}

/** All numbers the answer is allowed to contain, plus simple derivations. */
export function collectAllowedNumbers(sources: AnswerNumberSources): Set<number> {
  const allowed = collectRawAllowedNumbers(sources);
  // Simple derivations the model legitimately computes: percentages (1dp),
  // differences and sums of two known numbers.
  const base = Array.from(allowed);
  for (const a of base) {
    for (const b of base) {
      if (b !== 0) {
        allowed.add(Math.round((a / b) * 1000) / 10);
      }
      allowed.add(Math.round((a - b) * 100) / 100);
      allowed.add(Math.round((a + b) * 100) / 100);
    }
  }
  return allowed;
}

function isAllowed(n: number, allowed: Set<number>): boolean {
  if (allowed.has(Math.round(n * 100) / 100)) return true;
  // 1-decimal percentages may round differently; accept a small tolerance.
  for (const a of allowed) {
    if (Math.abs(a - n) <= 0.11) return true;
  }
  return false;
}

/** Numbers in the answer that cannot be traced to any tool/digest number. */
export function findUnverifiedNumbers(
  answer: string,
  sources: AnswerNumberSources,
): number[] {
  const allowed = collectAllowedNumbers(sources);
  const seen = new Set<number>();
  const unverified: number[] = [];
  for (const n of extractSignificantNumbers(answer)) {
    const key = Math.round(n * 100) / 100;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isAllowed(n, allowed)) unverified.push(n);
  }
  return unverified;
}

/**
 * Flag unverified numbers in an LLM answer. Appends one Arabic warning line
 * listing them; the original answer text is otherwise untouched.
 */
export function verifyLlmAnswerNumbers(
  answer: string,
  sources: AnswerNumberSources,
): { text: string; unverified: number[] } {
  const unverified = findUnverifiedNumbers(answer, sources);
  if (unverified.length === 0) return { text: answer, unverified };
  const listed = unverified
    .map((n) => n.toLocaleString("en-US"))
    .join("، ");
  return {
    text: `${answer}\n\n⚠️ تنبيه تحقق: الأرقام التالية لم تظهر في نتائج الأدوات — راجعها قبل الاعتماد عليها: ${listed}.`,
    unverified,
  };
}
