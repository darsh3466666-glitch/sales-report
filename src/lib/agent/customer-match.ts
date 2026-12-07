/**
 * Shared customer name resolution and strict ambiguity guard (Web Worker safe).
 *
 * Used identically by `sales-adapter.ts` (get_customer_statement),
 * `query-engine.ts` (deterministic statements), and `invoice-review.ts`
 * (quantity-slip matching) so customer matching never diverges across paths.
 */
import { isExcludedCustomer } from "@/lib/excel-parser";
import { expandFusedTokens, resolveCustomerIdentity } from "@/lib/treasury-matching";
import { getCustomerLookupKeys, normalizeArabicName } from "./anomaly-engine";
import {
  resolveCustomerAliasFromMemory,
  type LongMemoryFact,
} from "./long-memory";
import { normalizeQueryText, stripArabicTerms } from "./query-intent";

const CUSTOMER_QUERY_FILLER_TERMS = [
  "كشف حساب",
  "حساب",
  "رصيد",
  "مديونيه",
  "فلوس",
  "عميل",
  "مشتريات",
  "تاريخ",
  "فواتير",
  "مسحوبات",
  "متبقي",
  "عليه",
  "كام",
  "كم",
  "عايز",
  "هات",
  "اعرف",
  "وريني",
  "تفاصيل",
  "اخر",
  "يوم",
];

export function stripCustomerHonorifics(norm: string): string {
  return norm
    .replace(
      /^(?:المعلم|حاج|الحاج|مهندس|المهندس|استاذ|الاستاذ|شيخ|الشيخ|دكتور|د|م|أ)[\s./\\_-]+/g,
      "",
    )
    .replace(/^[\s./\\_-]+/, "")
    .trim();
}

export function getExtendedCustomerKeys(name: string): string[] {
  const base = getCustomerLookupKeys(name);
  const out = new Set<string>(base);
  for (const k of base) {
    const stripped = stripCustomerHonorifics(k);
    if (stripped && stripped.length > 2) out.add(stripped);
    const egyptian = stripped.replace(/ذ/g, "ز").replace(/ظ/g, "ض");
    if (egyptian && egyptian.length > 2) out.add(egyptian);
  }
  return Array.from(out);
}

function normMatchText(raw: string): string {
  return normalizeArabicName(raw)
    .replace(/ذ/g, "ز")
    .replace(/ظ/g, "ض")
    .toLowerCase()
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasWholePhrase(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  if (haystack === needle) return true;
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(needle)}(?=\\s|$)`, "i");
  return re.test(haystack);
}

function tokenizeCustomerName(raw: string): string[] {
  const stripped = stripCustomerHonorifics(normMatchText(raw));
  const rawTokens = stripped
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return expandFusedTokens(rawTokens);
}

function singleTokenMatches(candTok: string, queryTok: string): boolean {
  if (candTok === queryTok) return true;
  const stripAl = (w: string) =>
    w.startsWith("ال") && w.length >= 4 ? w.slice(2) : w;
  // Never strip BOTH leading "ال" and trailing "ي" across two words,
  // or "الحمد" (the praise / company name) collides with "حمدي" (Hamdy).
  if (stripAl(candTok) === stripAl(queryTok)) return true;
  if (candTok.startsWith("ال") === queryTok.startsWith("ال")) {
    const stem = (w: string) => w.replace(/ي+$/, "");
    return stripAl(stem(candTok)) === stripAl(stem(queryTok));
  }
  return false;
}

export interface CustomerResolutionResult {
  status: "matched" | "ambiguous" | "none";
  canonicalName: string | null;
  via?: "memory" | "exact" | "unique";
  candidates: string[];
}

/**
 * Resolves a customer query (or full sentence containing a customer name)
 * against `allCandidates` with strict ambiguity protection:
 * - Auto-resolves ONLY on learned memory alias, normalized exact full name,
 *   or `canonicalMatches.length === 1`.
 * - Returns `status: "ambiguous"` with deduplicated canonical candidates when
 *   multiple distinct customers match a partial name (e.g., "محمد", "مجدي").
 * - Returns `status: "none"` when tokens fail to match any single customer
 *   (e.g., "محمد أحمد الوهمي").
 */
export function resolveCustomerMatch(params: {
  queryOrSentence: string;
  candidates: string[];
  longMemory?: LongMemoryFact[];
  stripSentenceFiller?: boolean;
}): CustomerResolutionResult {
  const {
    queryOrSentence,
    candidates,
    longMemory,
    stripSentenceFiller = true,
  } = params;
  const validCandidates = candidates.filter(
    (c) => Boolean(c) && !isExcludedCustomer(c),
  );
  if (!queryOrSentence.trim() || validCandidates.length === 0) {
    return { status: "none", canonicalName: null, candidates: [] };
  }

  const queryNorm = normalizeQueryText(queryOrSentence);
  const cleanedPhrase = stripCustomerHonorifics(
    stripSentenceFiller
      ? stripArabicTerms(queryNorm, CUSTOMER_QUERY_FILLER_TERMS)
      : queryNorm,
  );

  // 1. Learned long-term memory aliases always take precedence.
  const memoryTarget =
    resolveCustomerAliasFromMemory(queryNorm, longMemory, validCandidates) ??
    (cleanedPhrase
      ? resolveCustomerAliasFromMemory(cleanedPhrase, longMemory, validCandidates)
      : null);
  if (memoryTarget) {
    return {
      status: "matched",
      canonicalName: resolveCustomerIdentity(memoryTarget),
      via: "memory",
      candidates: [resolveCustomerIdentity(memoryTarget)],
    };
  }

  // Deduplicate candidate names into canonical identities so spelling variants
  // of the same customer (e.g., sales vs cashflow) count as ONE customer.
  const canonicalGroups = new Map<
    string,
    { display: string; keys: string[]; tokens: string[] }
  >();
  for (const rawCand of validCandidates) {
    const resolved = resolveCustomerIdentity(rawCand);
    const groupKey =
      stripCustomerHonorifics(normMatchText(resolved)) || normMatchText(resolved);
    if (!groupKey) continue;
    const prev = canonicalGroups.get(groupKey);
    const keys = getExtendedCustomerKeys(rawCand).map((k) =>
      normMatchText(k),
    );
    if (!prev) {
      canonicalGroups.set(groupKey, {
        display: resolved,
        keys: Array.from(new Set(keys)),
        tokens: tokenizeCustomerName(resolved),
      });
    } else {
      for (const k of keys) {
        if (!prev.keys.includes(k)) prev.keys.push(k);
      }
      if (resolved.length > prev.display.length) {
        prev.display = resolved;
      }
    }
  }

  const cleanedNorm = normMatchText(cleanedPhrase);
  const queryNormClean = normMatchText(queryNorm);

  // 2. Exact full-name match on cleaned query phrase.
  if (cleanedNorm) {
    const exactMatches: string[] = [];
    for (const grp of canonicalGroups.values()) {
      if (grp.keys.some((k) => k === cleanedNorm)) {
        exactMatches.push(grp.display);
      }
    }
    if (exactMatches.length === 1) {
      return {
        status: "matched",
        canonicalName: exactMatches[0],
        via: "exact",
        candidates: exactMatches,
      };
    }
    if (exactMatches.length > 1) {
      return {
        status: "ambiguous",
        canonicalName: null,
        candidates: exactMatches.slice(0, 8),
      };
    }
  }

  // 3. Whole-phrase match inside the sentence/query (handles queries with extra words
  // like "دور في الفواتير على سعر بيع بادية فارم (كوم ابو راضي) قبل كده").
  const phraseHits: Array<{ display: string; len: number; key: string }> = [];
  for (const grp of canonicalGroups.values()) {
    let longestKey = "";
    for (const k of grp.keys) {
      if (k.length < 3) continue;
      if (hasWholePhrase(queryNormClean, k) && k.length > longestKey.length) {
        longestKey = k;
      }
    }
    if (longestKey) {
      phraseHits.push({
        display: grp.display,
        len: longestKey.length,
        key: longestKey,
      });
    }
  }
  if (phraseHits.length === 1) {
    return {
      status: "matched",
      canonicalName: phraseHits[0].display,
      via: "unique",
      candidates: [phraseHits[0].display],
    };
  }
  if (phraseHits.length > 1) {
    // If one matched phrase strictly contains all other matched phrases
    // (e.g., "بادية فارم كوم ابو راضي" vs "بادية فارم"), pick the specific longer one.
    phraseHits.sort((a, b) => b.len - a.len);
    const top = phraseHits[0];
    const allSubsumed = phraseHits
      .slice(1)
      .every((h) => hasWholePhrase(top.key, h.key));
    if (allSubsumed) {
      return {
        status: "matched",
        canonicalName: top.display,
        via: "unique",
        candidates: [top.display],
      };
    }
    return {
      status: "ambiguous",
      canonicalName: null,
      candidates: phraseHits.slice(0, 8).map((h) => h.display),
    };
  }

  // 4. Token-all-covered match (requires EVERY meaningful query token to hit
  // the same customer so non-existent names like "محمد أحمد الوهمي" return "none").
  const qTokens = tokenizeCustomerName(cleanedPhrase);
  if (qTokens.length === 0) {
    return { status: "none", canonicalName: null, candidates: [] };
  }

  const tokenMatches: string[] = [];
  for (const grp of canonicalGroups.values()) {
    if (grp.tokens.length === 0) continue;
    const allHit = qTokens.every((qt) =>
      grp.tokens.some((ct) => singleTokenMatches(ct, qt)),
    );
    if (allHit) {
      tokenMatches.push(grp.display);
    }
  }

  if (tokenMatches.length === 1) {
    return {
      status: "matched",
      canonicalName: tokenMatches[0],
      via: "unique",
      candidates: tokenMatches,
    };
  }
  if (tokenMatches.length > 1) {
    return {
      status: "ambiguous",
      canonicalName: null,
      candidates: tokenMatches.slice(0, 8),
    };
  }

  return { status: "none", canonicalName: null, candidates: [] };
}
