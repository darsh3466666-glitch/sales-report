/**
 * Pure treasury/customer name-matching functions — dependency-free.
 *
 * Extracted verbatim from src/lib/cashflow.functions.ts (flexible-matching
 * fix, commit 48cd13a) so the agent (Web Worker / Node eval harness) can use
 * the exact same scoring without pulling firebase/zod/xlsx.
 * cashflow.functions.ts imports and re-exports these, so page behaviour is
 * unchanged. Do NOT change the matching logic here — only move it.
 */
export function normalizeArabicName(name: string): string {
  if (!name) return "";
  return (
    String(name)
      // eslint-disable-next-line no-misleading-character-class
      .replace(/[\u00A0\u200B\u200C\u200D\uFEFF]/g, " ")
      .replace(/ـ/g, "")
      .replace(/[()\-–—_/,]+/g, " ")
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[أإآا]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .replace(/عبد\s+/g, "عبد")
  );
}

const GENERIC_PREFIXES = new Set([
  "مزرعه",
  "مزرعة",
  "محل",
  "شركه",
  "شركة",
  "مصنع",
  "محطه",
  "محطة",
  "توكيل",
  "معرض",
  "عميل",
  "حساب",
  "مكتب",
]);

export function cleanCustomerMatchingName(s: string): string {
  if (!s) return "";
  let res = s
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[إأآا]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/[يى]/g, "ي")
    .replace(/ذ/g, "ز") // Egyptian colloquial typing: ابوذيد -> ابوزيد
    .replace(/ظ/g, "ض")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading Egyptian honorific titles BEFORE stripping trailing '-' branch qualifiers
  // so names like "مهندس - عمرو نبيل" keep the customer name intact.
  res = res
    .replace(
      /^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د|العمده|عمده)[\.\/\\\s\-_]+/g,
      ""
    )
    .replace(/^[\.\/\\\-_]+/, "");

  const parenIdx = res.indexOf("(");
  if (parenIdx >= 0) res = res.slice(0, parenIdx);
  const dashIdx = res.indexOf("-");
  if (dashIdx >= 0) res = res.slice(0, dashIdx);

  res = res
    .replace(/[\s\-_]+/g, " ")
    .replace(/عيد\s*التواب/g, "عبدالتواب")
    .replace(/عبد\s+/g, "عبد")
    .replace(/ابو\s+/g, "ابو")
    .replace(/بن\s+/g, "بن");

  return res.trim();
}

/**
 * Enhanced matching between Treasury Description and Customer Name.
 * High-precision algorithm ensures common Egyptian nicknames, colloquial typing (ابوذيد vs ابو زيد),
 * compound prefixes (عبدالـ vs عبد الـ), and parenthesized notes match accurately, while entities
 * can NEVER be mixed up or falsely matched.
 */
export const isCashNorm = (s: string) => {
  if (!s) return false;
  // If description mentions "النور" and cash (e.g. "النور نقديه", "النور نقدية"), it is company internal treasury, NOT a customer!
  if (/النور\s*نقد|نقد.*النور/.test(s)) return false;
  const noSpace = s.replace(/\s+/g, "");
  return (
    /^(نقدي|نقدى|كاش|نقديكاش|عميلنقدي|عميلنقدى|عميلكاش|عميلنقديكاش)$/.test(noSpace) ||
    /^(عميلنقدي|نقديكاش)/.test(noSpace) ||
    (/نقدي|كاش/.test(s) && !/(ابو|احمد|محمد|علي|محمود|حمزة|مرسي|اسامه|يونس|النور)/.test(s))
  );
};

const GENERIC_SINGLE_NAMES = new Set([
  "احمد", "محمد", "محمود", "علي", "حسن", "حسين", "سيد", "ابراهيم", "مصطفي", "مصطفى",
  "خالد", "طارق", "عمرو", "عمر", "يوسف", "سعيد", "اشرف", "جمال", "عادل", "رضا", "نقدي", "كاش",
  "رمضان", "شعبان", "ربيع", "صلاح", "عدلي", "مراد", "جمعه", "سعد", "منصور", "سلامه",
  "عطيه", "فايز", "فتحي", "سامي", "هاني", "حسام", "ايمن", "توفيق", "سمير", "عمران",
  "صالح", "عبدالله", "محسن", "كمال", "وحيد", "خميس", "عثمان", "رجب", "مرسي", "فؤاد",
  "ناصر", "سالم", "سليم", "مدحت", "شريف", "هشام", "وليد", "ياسر", "مجدي", "نبيل", "عصام"
]);

function isOneEditApart(s1: string, s2: string): boolean {
  const normPhonetic = (s: string) =>
    s.replace(/ط/g, "ت").replace(/ص/g, "س").replace(/ظ/g, "ز").replace(/ي+$/, "");
  const p1 = normPhonetic(s1);
  const p2 = normPhonetic(s2);
  if (p1 === p2) return true;
  if (Math.abs(p1.length - p2.length) > 1) return false;
  // Guard short 3-4 letter Arabic names where 1 edit turns one distinct name into another (e.g. سعد vs سعيد, حسن vs حسين, جمال vs جلال, عمر vs عمرو)
  if (p1.length < 5 || p2.length < 5) return false;
  let edits = 0;
  let i = 0, j = 0;
  while (i < p1.length && j < p2.length) {
    if (p1[i] !== p2[j]) {
      edits++;
      if (edits > 1) return false;
      if (p1.length > p2.length) i++;
      else if (p2.length > p1.length) j++;
      else { i++; j++; }
    } else {
      i++;
      j++;
    }
  }
  return true;
}

function wordsMatch(w1: string, w2: string, allowFuzzy = false): boolean {
  if (!w1 || !w2) return false;
  if (w1 === w2) return true;
  const nw1 = w1.replace(/ي+$/, "");
  const nw2 = w2.replace(/ي+$/, "");
  if (nw1 === nw2) return true;
  const sw1 = nw1.startsWith("ال") && nw1.length >= 4 ? nw1.slice(2) : nw1;
  const sw2 = nw2.startsWith("ال") && nw2.length >= 4 ? nw2.slice(2) : nw2;
  if (sw1 === sw2) return true;
  if (allowFuzzy && isOneEditApart(sw1, sw2)) return true;
  return false;
}

/**
 * Flexible matching — known Arabic name parts, used to split fused compound
 * tokens written without a space by the treasury clerk or in the master list
 * (e.g. "عبدالغفورعلي" -> ["عبد", "الغفور", "علي"]).
 * A token is only split when EVERY resulting part is a known part, so common
 * tokens such as "محمد" or "احمد" are never broken apart.
 */
const FUSED_NAME_PARTS = new Set([
  "عبد", "ابو", "ام", "بن",
  "احمد", "محمد", "محمود", "حسن", "حسين", "سيد", "خالد", "مصطفي", "مصطفى",
  "يوسف", "عمر", "عمرو", "علي", "طارق", "جمال", "عادل", "رضا", "هاني",
  "حسام", "ايمن", "توفيق", "سامي", "سمير", "عمران", "صالح", "محسن", "كمال",
  "وحيد", "خميس", "عثمان", "رجب", "مرسي", "فؤاد", "ناصر", "سالم", "سليم",
  "مدحت", "شريف", "هشام", "وليد", "ياسر", "مجدي", "نبيل", "عصام", "اشرف",
  "سعيد", "سعد", "منصور", "سلامه", "عطيه", "فايز", "فتحي", "ابراهيم",
  "رمضان", "شعبان", "ربيع", "صلاح", "عدلي", "مراد", "جمعه", "حمد", "حميد",
  "حامد", "بكر", "عيد", "تواب", "جابر",
  "الغفور", "الرحمن", "التواب", "الله", "الباقي", "الحميد", "العزيز",
  "اللطيف", "القادر", "الرؤوف", "المنعم", "الفضيل", "الهادي", "السلام",
  "الكريم", "الوهاب", "الناصر", "السعود", "الفتاح", "العال", "الديب",
  "النور", "الخير", "الدين", "الاسلام", "العظيم", "الجليل", "الحليم",
  "العليم", "الرحيم", "الشريف", "الكبير", "عبود", "حمزه", "حمزة",
]);

export function splitFusedToken(token: string): string[] {
  if (!token || token.length < 6) return [token];
  if (FUSED_NAME_PARTS.has(token)) return [token];
  // Dynamic-programming word break over the known parts.
  const n = token.length;
  const dp: (string[] | null)[] = new Array(n + 1).fill(null);
  dp[0] = [];
  for (let i = 1; i <= n; i++) {
    for (let j = 0; j < i; j++) {
      const prev = dp[j];
      if (!prev) continue;
      const part = token.slice(j, i);
      if (part.length < 2) continue;
      // A part is valid if it is a known part, or a compound "عبد/ابو + known part".
      const isKnown =
        FUSED_NAME_PARTS.has(part) ||
        ((part.startsWith("عبد") || part.startsWith("ابو")) &&
          FUSED_NAME_PARTS.has(part.slice(3)));
      if (isKnown) {
        dp[i] = [...prev, part];
        break;
      }
    }
  }
  // Only accept a split into 2+ parts (a single-part result is the token itself).
  if (dp[n] && dp[n]!.length >= 2) return dp[n]!;
  return [token];
}

export function expandFusedTokens(words: string[]): string[] {
  const out: string[] = [];
  for (const w of words) out.push(...splitFusedToken(w));
  return out;
}

/**
 * Flexible matching — secondary evidence from the transaction itself.
 * Used only to break ties between name-score equals, never to invent a match
 * out of nothing (a candidate still needs a positive name score).
 * +15 amount equals expected / balance / remaining (or the sheet amount),
 * +8  amount within 10% of expected / balance,
 * +6  due date inside the active week,
 * +3  due date within 7 days of the transaction date.
 */
export function treasuryEvidenceScore(
  txAmount: number,
  txDate: string | undefined,
  cand: { expectedAmount?: number; currentBalance?: number; collectedFromSheet?: number; dueDate?: string },
  weekStart: string,
  weekEnd: string
): number {
  let s = 0;
  const exp = Number(cand.expectedAmount) || 0;
  const bal = Number(cand.currentBalance) || 0;
  const sheet = Number(cand.collectedFromSheet) || 0;
  const remaining = Math.max(0, exp - sheet);
  const refs = [exp, bal, remaining, sheet].filter((v) => v > 0);
  if (txAmount > 0 && refs.some((v) => Math.abs(v - txAmount) < 1)) {
    s += 15;
  } else if (
    txAmount > 0 &&
    refs.some((v) => Math.abs(v - txAmount) / v <= 0.1)
  ) {
    s += 8;
  }
  const due = String(cand.dueDate || "").slice(0, 10);
  if (due) {
    if (due >= weekStart && due <= weekEnd) s += 6;
    if (txDate) {
      const d = new Date(due).getTime();
      const t = new Date(String(txDate).slice(0, 10)).getTime();
      if (!isNaN(d) && !isNaN(t) && Math.abs(d - t) <= 7 * 86400000) s += 3;
    }
  }
  return s;
}

export const CUSTOMER_IDENTITY_ALIASES: Record<string, string> = {
  "حسن مصطفي حسن منشاه الامراء": "حسن مصطفى (منشأة الامراء)",
  "سعداوي عبدالجواد صالح نسعود": "سعداوي عبدالجواد (صالح مسعود)",
  "ايمن منصور البحيره ياسر عبدالصمد": "الحاج /ايمن منصور - البحيرة",
};

export function resolveCustomerIdentity(name: string): string {
  const trimmed = String(name || "").trim();
  if (!trimmed) return "";
  const norm = normalizeArabicName(trimmed);
  return CUSTOMER_IDENTITY_ALIASES[norm] || trimmed;
}

export function getCustomerIdentityVariants(canonicalOrRaw: string): string[] {
  const canonical = resolveCustomerIdentity(canonicalOrRaw);
  const canonNorm = normalizeArabicName(canonical);
  const out = new Set<string>([canonicalOrRaw, canonical]);
  for (const [aliasNorm, target] of Object.entries(CUSTOMER_IDENTITY_ALIASES)) {
    if (normalizeArabicName(target) === canonNorm) {
      out.add(aliasNorm);
    }
  }
  return Array.from(out).filter(Boolean);
}

export const TREASURY_CUSTOMER_ALIASES: Record<string, string> = {
  "احمد عدلي مصطفي": "اشرف عدلي مصطفي",
  "احمد عدلي": "اشرف عدلي مصطفي",
  "احمد عدلى مصطفى": "اشرف عدلي مصطفي",
  "احمد عدلى": "اشرف عدلي مصطفي",
  "جمعه محمد عزوز": "جمعه محمد عزوز(العياط)",
  "جمعه محمد عزوز العياط": "جمعه محمد عزوز(العياط)",
  "سيد خالد السواق": "سيد خالد السواق-الحموي",
  "سيد خالد": "سيد خالد السواق-الحموي",
  "عيد احمد عبدالفتاح": "عيد احمد عبد الفتاح(ابو السعود)",
  "عيد احمد عبد الفتاح": "عيد احمد عبد الفتاح(ابو السعود)",
  "توفيق محمد": "توفيق محمد (نجع العرب)",
  "سلامه حمدي": "سلامه حمدي ( البرنسة)",
  "حسام عدلي عبود": "حسام عدلي عبود(قيصر)",
  "محمد احمد مرداش": "احمد محمد مرداشي (وحيد كامل)",
  "الخيرات": "مزرعه الخيرات",
};

export function resolveTreasuryCustomerAlias(
  desc: string,
  extraAliases?: Record<string, string>,
): string {
  if (!desc) return desc;
  const nd = normalizeArabicName(desc);
  // Learned aliases from the unified long-term memory take precedence
  // over the static map (they are newer, user-taught corrections).
  if (extraAliases && extraAliases[nd]) return extraAliases[nd];
  return (
    CUSTOMER_IDENTITY_ALIASES[nd] ||
    TREASURY_CUSTOMER_ALIASES[nd] ||
    desc
  );
}

/**
 * Computes a match confidence score between a Treasury description and a Customer name.
 * Returns 0 for no match, up to 100 for exact normalized / explicit alias match.
 * Comparing scores globally across active-cycle and Master_Data customers guarantees
 * a weaker partial/prefix match never steals a payment from a stronger exact customer match.
 */
export function scoreTreasuryMatch(
  desc: string,
  customerName: string,
  extraAliases?: Record<string, string>
): number {
  if (!desc || !customerName) return 0;
  const rawNd = normalizeArabicName(desc);
  const resolvedDesc = resolveTreasuryCustomerAlias(desc, extraAliases);
  const nd = normalizeArabicName(resolvedDesc);
  const nc = normalizeArabicName(customerName);
  if (!nd || !nc) return 0;

  // 1. Exact full normalized match or explicit alias match
  if (nd === nc) return 100;
  if (nd !== rawNd && nd === nc) return 100;

  // 2. Generic cash matching
  const isDescCash = isCashNorm(nd);
  const isCustCash = isCashNorm(nc);
  if (isDescCash && isCustCash) return 95;
  if (isDescCash || isCustCash) return 0;

  // 3. Honorific & entity prefixes at start only
  const stripPrefixHonorific = (s: string) =>
    s
      .replace(
        /^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د|مزرعة|مزرعه|شركة|شركه|محطة|محطه|مصنع|معمل|معرض)[\.\/\\\s\-_]+/g,
        ""
      )
      .trim();

  const sd = stripPrefixHonorific(nd);
  const sc = stripPrefixHonorific(nc);
  if (sd && sc && (sd === sc || wordsMatch(sd, sc, false))) return 92;

  const hasDescParensOrDash = resolvedDesc.includes("(") || resolvedDesc.includes(" - ");

  // 4. Clean match (only allowed when treasury desc has NO paren/dash qualifiers that could be discarded)
  const cd = cleanCustomerMatchingName(resolvedDesc);
  const cc = cleanCustomerMatchingName(customerName);
  if (!hasDescParensOrDash && cd && cc && (cd === cc || wordsMatch(cd, cc, false))) return 90;

  // 5. Match customer ignoring customer's parenthesized branch annotation ONLY when desc itself has no paren/dash annotation
  const cleanParens = (s: string) => {
    const idx = s.indexOf("(");
    return idx >= 0 ? s.slice(0, idx).trim() : s;
  };
  const bd = normalizeArabicName(cleanParens(resolvedDesc));
  const bc = normalizeArabicName(cleanParens(customerName));
  if (!hasDescParensOrDash && bd && bc && (bd === bc || sd === bc || bd === sc || wordsMatch(bd, bc, false))) return 88;

  // 6. STRICT ENTITY GUARD:
  const isEntity = Array.from(GENERIC_PREFIXES).some(
    (k) => nd.includes(k) || nc.includes(k)
  );
  if (isEntity) return 0;

  // 7. Token-based smart matching: NEVER ignore ANY word (including branch/village in parens or after '-') written by treasury clerk!
  const extractAllWords = (raw: string, stripLeadingTitle: boolean) => {
    let cleaned = normalizeArabicName(raw)
      .replace(/ذ/g, "ز")
      .replace(/ظ/g, "ض");
    if (stripLeadingTitle) {
      cleaned = cleaned
        .replace(
          /^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د)[\.\/\\\s\-_]+/g,
          ""
        )
        .replace(/^[\.\/\\\-_]+/, "");
    }
    return expandFusedTokens(
      cleaned
        .replace(/عيد\s*التواب/g, "عبدالتواب")
        .replace(/عبد\s+/g, "عبد")
        .replace(/ابو\s+/g, "ابو")
        .replace(/بن\s+/g, "بن")
        .replace(/[\.\/\\\s\-_()]+/g, " ")
        .trim()
        .split(" ")
        .filter((w) => w.length >= 2)
    );
  };

  const allDescWords = extractAllWords(resolvedDesc, true);
  const ccWords = expandFusedTokens(cc.split(" ").filter((w) => w.length >= 2));

  // 7a. Prefix matching on primary customer name (only when treasury clerk wrote no uncompared paren/dash tokens)
  // Exact in-order prefix ALWAYS outranks out-of-order / partial token matching.
  // One-letter typo in a later token (e.g. clerk wrote "محمود يوسيف" for
  // "محمود يوسف") is understood ONLY in-order after an exact first name, at a
  // lower score (80) so exact matches win and a tie still hits the Ambiguity Guard.
  if (!hasDescParensOrDash && allDescWords.length >= 2 && ccWords.length >= 2) {
    const isOneInsertionApart = (a: string, b: string) => {
      if (Math.abs(a.length - b.length) !== 1) return false;
      const longer = a.length > b.length ? a : b;
      const shorter = a.length > b.length ? b : a;
      let i = 0;
      let j = 0;
      let skipped = false;
      while (i < longer.length && j < shorter.length) {
        if (longer[i] === shorter[j]) {
          i++;
          j++;
        } else if (!skipped) {
          skipped = true;
          i++;
        } else {
          return false;
        }
      }
      return true;
    };
    let mCount = 0;
    let fuzzyUsed = false;
    const minLen = Math.min(allDescWords.length, ccWords.length);
    for (let i = 0; i < minLen; i++) {
      if (wordsMatch(allDescWords[i], ccWords[i], false)) {
        mCount++;
      } else if (
        i >= 1 &&
        allDescWords[i].length >= 4 &&
        ccWords[i].length >= 4 &&
        (wordsMatch(allDescWords[i], ccWords[i], true) ||
          isOneInsertionApart(allDescWords[i], ccWords[i]))
      ) {
        fuzzyUsed = true;
        mCount++;
      } else {
        break;
      }
    }
    if (mCount >= 2 && mCount === allDescWords.length) {
      if (fuzzyUsed) return 80;
      return mCount === ccWords.length ? 86 : 82;
    }
  }

  // 7b. Order-invariant full-token matching across ALL words written by treasury clerk vs ALL words of customer
  // Guarantees ZERO words written by the treasury clerk are ever ignored, while preventing
  // 2-word reversed/relative subsets (e.g. "عبود عدلي" -> "حسام عدلي عبود", "جمال مختار" -> "مختار محمد محمد جمال")
  // from stealing payments when the primary first name differs.
  const allCustWords = extractAllWords(customerName, false);
  if (allDescWords.length >= 2 && allCustWords.length >= 2) {
    let matchedTokens = 0;
    const used = new Set<number>();
    for (let i = 0; i < allDescWords.length; i++) {
      const isFuzzy = i >= 2;
      for (let idx = 0; idx < allCustWords.length; idx++) {
        if (!used.has(idx) && wordsMatch(allDescWords[i], allCustWords[idx], isFuzzy)) {
          matchedTokens++;
          used.add(idx);
          break;
        }
      }
    }
    if (matchedTokens >= 2 && matchedTokens === allDescWords.length) {
      if (matchedTokens === allCustWords.length) {
        return 84;
      }
      const sameFirstName = ccWords.length > 0 && wordsMatch(allDescWords[0], ccWords[0], false);
      const branchPlusPrefix =
        allDescWords.length >= 3 &&
        ccWords.length >= 2 &&
        wordsMatch(allDescWords[1], ccWords[0], false) &&
        wordsMatch(allDescWords[2], ccWords[1], false);
      if (sameFirstName || branchPlusPrefix) {
        return 72;
      }
    }
  }

  // 7c. Distinctive single entity or compound surname (strictly >= 4 chars & non-generic, primary name only — never parenthesized notes)
  // FLEXIBLE: an EXACT token match outranks a stem-collapsed match. Previously both
  // scored 45, so "الحمد" tied between "الحمد للاعلاف" (exact) and "حمدي عبد الحميد"
  // (stem "حمد" only) and the Ambiguity Guard dropped the payment.
  if (allDescWords.length === 1 && allDescWords[0].length >= 4 && !GENERIC_SINGLE_NAMES.has(allDescWords[0])) {
    if (allCustWords.some((w) => w === allDescWords[0])) {
      return 70;
    }
    if (ccWords.some((w) => wordsMatch(allDescWords[0], w, false))) {
      return 45;
    }
  }

  // 7d. FLEXIBLE weighted partial-token matching: an extra or misspelled word in
  // the description NO LONGER zeroes the score (old rule 7b required ALL words
  // to match). Rare/distinctive tokens weigh 3, common first names weigh 1.
  // The first two name tokens matching exactly is strong identity evidence in
  // Egyptian two-name usage, so it scores 72 even when a later token is a
  // misspelling/variant (e.g. "محمد احمد الواشطي" vs "محمد احمد (الوسطى)").
  // Fuzzy 1-edit/phonetic closeness (ش/س، ط/ت، ص/س) now counts for ANY token,
  // not only tokens from position 3 onward.
  if (allDescWords.length >= 2 && allCustWords.length >= 2) {
    const tokenWeight = (w: string) =>
      !GENERIC_SINGLE_NAMES.has(w) && w.length >= 4 ? 3 : 1;
    const totalWeight = allDescWords.reduce((s, w) => s + tokenWeight(w), 0);
    const used = new Set<number>();
    let matchedWeight = 0;
    let matchedCount = 0;
    for (const dw of allDescWords) {
      let bestIdx = -1;
      let bestCredit = 0;
      for (let idx = 0; idx < allCustWords.length; idx++) {
        if (used.has(idx)) continue;
        const cw = allCustWords[idx];
        let credit = 0;
        if (wordsMatch(dw, cw, false)) credit = 1;
        else if (wordsMatch(dw, cw, true)) credit = 0.7;
        if (credit > bestCredit) {
          bestCredit = credit;
          bestIdx = idx;
        }
      }
      if (bestIdx >= 0 && bestCredit > 0) {
        used.add(bestIdx);
        matchedWeight += tokenWeight(dw) * bestCredit;
        matchedCount++;
      }
    }
    const coverage = totalWeight > 0 ? matchedWeight / totalWeight : 0;
    const firstTwoExact =
      wordsMatch(allDescWords[0], allCustWords[0], false) &&
      // first two desc tokens match the first two cust tokens in order
      (allCustWords.length >= 2 &&
        wordsMatch(allDescWords[1], allCustWords[1], false));
    if (firstTwoExact && matchedCount >= 2 && coverage >= 0.4) return 72;
    if (coverage >= 0.75 && matchedCount >= 2) return 68;
    if (coverage >= 0.6 && matchedCount >= 2) return 60;
  }

  const dWords = nd.split(" ").filter((w) => w.length >= 2);
  const cWords = bc.split(" ").filter((w) => w.length >= 2);
  if (!hasDescParensOrDash && dWords.length >= 2 && (nc.startsWith(nd + " ") || bc.startsWith(nd + " "))) {
    return 70;
  }
  if (!hasDescParensOrDash && cWords.length >= 2 && nd === bc) {
    return 85;
  }

  // 7e. Trailing 1-char truncation fallback (e.g. clerk typo "عبدالتواب احم" -> "عبد التواب احمد").
  // Runs only when every stricter rule returned 0, all preceding tokens match strictly in order,
  // and keeps score low (60 < 85) so Ambiguity Guard catches any multi-customer collision.
  if (!hasDescParensOrDash && allDescWords.length >= 2) {
    const primaryCustWords = extractAllWords(cleanParens(customerName), true);
    if (primaryCustWords.length >= allDescWords.length) {
      const lastIdx = allDescWords.length - 1;
      const lastDesc = allDescWords[lastIdx];
      const lastCust = primaryCustWords[lastIdx];
      const prefixExact = allDescWords
        .slice(0, lastIdx)
        .every((dw, i) => wordsMatch(dw, primaryCustWords[i], false));
      const isTrailingDrop =
        lastDesc.length >= 3 &&
        lastCust.length - lastDesc.length === 1 &&
        lastCust.startsWith(lastDesc) &&
        !(lastDesc === "عمر" && lastCust === "عمرو");
      if (prefixExact && isTrailingDrop) {
        return 60;
      }
    }
  }

  return 0;
}

export function matchTreasuryDescriptionToCustomer(
  desc: string,
  customerName: string
): boolean {
  return scoreTreasuryMatch(desc, customerName) > 0;
}

export const FLEXIBLE_MASTER_MIN_SCORE = 68;

function coreNameTokens(name: string): string[] {
  const cleaned = normalizeArabicName(name)
    .replace(
      /^(المعلم|حاج|الحاج|مهندس|المهندس|م|استاذ|الاستاذ|أ|شيخ|الشيخ|دكتور|د)[\.\/\\\s\-_]+/g,
      "",
    )
    .replace(/^[\.\/\\\-_]+/, "");
  return expandFusedTokens(
    cleaned
      .replace(/[()\-–—_/,]+/g, " ")
      .trim()
      .split(" ")
      .filter((w) => w.length >= 2),
  );
}

function tokenMatchesMaster(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const stem = (w: string) => w.replace(/ي+$/, "");
  if (stem(a) === stem(b)) return true;
  const stripAl = (w: string) =>
    w.startsWith("ال") && w.length >= 4 ? w.slice(2) : w;
  return stripAl(stem(a)) === stripAl(stem(b));
}

function allTokensCovered(
  needleTokens: string[],
  haystackTokens: string[],
): boolean {
  return needleTokens.every((t) =>
    haystackTokens.some((h) => tokenMatchesMaster(t, h)),
  );
}

interface MasterEntry {
  name: string;
  norm: string;
  baseNorm: string;
  balance: number;
  tokens: string[];
}

interface MasterCustomersIndex {
  length: number;
  entries: MasterEntry[];
  byNorm: Map<string, MasterEntry>;
  byBaseNorm: Map<string, MasterEntry[]>;
  queryCache: Map<string, { name: string; balance: number } | null>;
}

const masterIndexCache = new WeakMap<object, MasterCustomersIndex>();

function getMasterCustomersIndex(list: unknown[]): MasterCustomersIndex {
  const cached = masterIndexCache.get(list);
  if (cached && cached.length === list.length) {
    return cached;
  }

  const entries: MasterEntry[] = [];
  const byNorm = new Map<string, MasterEntry>();
  const byBaseNorm = new Map<string, MasterEntry[]>();

  for (const mc of list) {
    const name = String(
      (mc as { customerName?: unknown })?.customerName || "",
    ).trim();
    if (!name) continue;
    const canonicalName = resolveCustomerIdentity(name);
    const mcNorm = normalizeArabicName(canonicalName);
    const bal = Number((mc as { currentBalance?: unknown })?.currentBalance) || 0;
    const baseNorm = normalizeArabicName(cleanCustomerMatchingName(canonicalName));
    const entry: MasterEntry = {
      name,
      norm: mcNorm,
      baseNorm,
      balance: bal,
      tokens: coreNameTokens(name),
    };
    entries.push(entry);
    if (mcNorm && !byNorm.has(mcNorm)) {
      byNorm.set(mcNorm, entry);
    }
    if (baseNorm) {
      const arr = byBaseNorm.get(baseNorm);
      if (arr) arr.push(entry);
      else byBaseNorm.set(baseNorm, [entry]);
    }
  }

  const index: MasterCustomersIndex = {
    length: list.length,
    entries,
    byNorm,
    byBaseNorm,
    queryCache: new Map(),
  };
  masterIndexCache.set(list, index);
  return index;
}

/**
 * Resolve a sales-history customer name to their current Master_Data record
 * (exact normalized match first, then alias resolution, coverage-guarded
 * flexible match, and finally unique base-name match when only the
 * parenthetical/branch qualifier changed in Master_Data).
 */
export function resolveMasterCustomerMatch(
  customerName: string,
  cashflow: unknown,
): { name: string; balance: number } | undefined {
  const canonical = resolveCustomerIdentity(customerName);
  const norm = normalizeArabicName(canonical);
  if (!norm) return undefined;

  const list = (cashflow as { masterCustomers?: unknown })?.masterCustomers;
  if (!Array.isArray(list) || list.length === 0) return undefined;

  const index = getMasterCustomersIndex(list);
  const exact = index.byNorm.get(norm);
  if (exact) return { name: exact.name, balance: exact.balance };

  const cacheKey = `${norm}\0${canonical}`;
  if (index.queryCache.has(cacheKey)) {
    return index.queryCache.get(cacheKey) ?? undefined;
  }

  const salesTokens = coreNameTokens(canonical);
  if (salesTokens.length === 0) {
    index.queryCache.set(cacheKey, null);
    return undefined;
  }

  const cands: { name: string; balance: number; score: number; tokenCount: number }[] = [];
  for (const e of index.entries) {
    const score = Math.max(
      scoreTreasuryMatch(canonical, e.name),
      scoreTreasuryMatch(e.name, canonical),
    );
    if (score < FLEXIBLE_MASTER_MIN_SCORE) continue;
    if (e.tokens.length === 0) continue;
    if (!allTokensCovered(e.tokens, salesTokens)) continue;
    cands.push({ name: e.name, balance: e.balance, score, tokenCount: e.tokens.length });
  }
  if (cands.length > 0) {
    cands.sort((a, b) => b.score - a.score || b.tokenCount - a.tokenCount);
    const top = cands[0]!;
    const tied = cands.filter(
      (c) => c.score === top.score && c.tokenCount === top.tokenCount,
    );
    if (tied.length > 1 && new Set(tied.map((c) => c.balance)).size > 1) {
      index.queryCache.set(cacheKey, null);
      return undefined;
    }
    const res = { name: top.name, balance: top.balance };
    index.queryCache.set(cacheKey, res);
    return res;
  }

  // Fallback: if only the parenthetical/dash qualifier changed in Master_Data
  // (e.g. "محمد خالد قرني(صالح مسعود)" -> "محمد خالد قرني(خليفه يونس)"),
  // match ONLY when Master_Data has a single unambiguous customer with that base name.
  const baseNorm = normalizeArabicName(cleanCustomerMatchingName(canonical));
  const baseTokens = baseNorm.split(" ").filter((w) => w.length >= 2);
  if (baseTokens.length >= 2) {
    const baseMatches = index.byBaseNorm.get(baseNorm);
    if (baseMatches && baseMatches.length === 1) {
      const m = baseMatches[0]!;
      const res = { name: m.name, balance: m.balance };
      index.queryCache.set(cacheKey, res);
      return res;
    }
  }

  index.queryCache.set(cacheKey, null);
  return undefined;
}

/**
 * Resolve a sales-history customer name to their current Master_Data balance
 * (exact normalized match first, then alias resolution & coverage-guarded flexible match).
 */
export function resolveMasterBalance(
  customerName: string,
  cashflow: unknown,
): number | undefined {
  return resolveMasterCustomerMatch(customerName, cashflow)?.balance;
}
