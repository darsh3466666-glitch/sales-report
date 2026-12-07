/**
 * Computed cashflow summary for the agent — dependency-free.
 *
 * The raw cashflow_data.json the worker fetches carries STALE totals
 * (totalCollected = 7,105, an old value): the real collection only exists
 * after running the treasury-matching loop (the same loop the cashflow page
 * runs in getLiveCashFlowData). This module mirrors that loop in a focused,
 * synchronous form over the raw JSON datasets the agent already has:
 *
 *   - tier1 = the week's customers from cashflow_data.json
 *   - tier2 = masterCustomers (Master_Data)
 *   - ambiguity guard with amount/due-date evidence (never a silent
 *     assignment on an unbreakable tie — the tx stays unmatched with a
 *     suggestion instead)
 *   - no assignment to settled/خالص customers when an active debtor ties
 *   - accounting descriptions (ريع نقل / سولار / ...) are never converted
 *     into customers
 *   - cash customer uses max(sheet, treasury); a treasury tx that equals
 *     the sheet amount is never double-counted
 *
 * It uses the EXACT scoring from ../treasury-matching.ts (verbatim
 * extraction of the flexible-matching fix, commit 48cd13a) — the matching
 * logic itself is NOT changed here.
 *
 * No saved cycle / overrides / live feed / Firestore here: the agent only
 * has the raw snapshot, so the baseline is rebuilt from it each time.
 */
import {
  cleanCustomerMatchingName,
  isCashNorm,
  normalizeArabicName,
  resolveTreasuryCustomerAlias,
  scoreTreasuryMatch,
  treasuryEvidenceScore,
} from "../treasury-matching";

export interface ComputedTreasuryTx {
  amount: number;
  description: string;
  type: string;
  date?: string;
  receipt?: string;
  matchedCustomer?: string;
  matchConfidence?: number;
  matchSource?: string;
  suggestedCustomer?: string;
}

export interface ComputedCashflowCustomer {
  customerName: string;
  normalizedName: string;
  currentBalance: number;
  expectedAmount: number;
  collectedFromSheet: number;
  collectedFromTreasury: number;
  totalCollected: number;
  dueDate: string;
  rate: number;
  status: string;
  remaining: number;
  notes: string;
  isPinned?: boolean;
  isUnexpectedInflow?: boolean;
  treasuryTransactions?: ComputedTreasuryTx[];
}

export interface ComputedOverdueCustomer {
  customerName: string;
  dueDate: string;
  remaining: number;
  expected: number;
  collected: number;
  currentBalance: number;
  rate: number;
}

export interface ComputedCashflowSummary {
  weekStart: string;
  weekEnd: string;
  reportDate: string;
  weeklyGoal: number;
  totalExpected: number;
  totalCollected: number;
  collectedFromSheet: number;
  collectedFromTreasury: number;
  remainingToTarget: number;
  /** المحصل / المتوقع */
  collectionRate: number;
  /** المحصل / المستهدف الأسبوعي */
  goalRate: number;
  customerCount: number;
  overdueCount: number;
  customers: ComputedCashflowCustomer[];
  overdue: ComputedOverdueCustomer[];
  unmatchedTreasuryTx: ComputedTreasuryTx[];
}

const CASH_NAME = "عميل نقدي (كاش)";

const ACCOUNTING_NAME_RE =
  /^(ريع|ريع نقل|نقل|سولار|مصاريف|مرتبات|كهرباء|مياه|صيانة|بوفيه|ادوات|ايجار|ايراد|ايرادات)$/;

function isAccountingName(normName: string): boolean {
  return (
    normName.includes("ريع نقل") || ACCOUNTING_NAME_RE.test(normName)
  );
}

function isSettled(notes?: string, isKhalis?: boolean): boolean {
  return Boolean(
    isKhalis ||
      notes?.includes("عميل خالص") ||
      notes?.includes("تم التصفية"),
  );
}

function isActiveDebtor(
  bal: number,
  exp: number,
  notes?: string,
  isKhalis?: boolean,
): boolean {
  return !isSettled(notes, isKhalis) && (exp > 0 || bal > 0);
}

function getDateDiffMs(dStr: string | undefined, refDate: string): number {
  if (!dStr || dStr.length < 10) return Number.MAX_SAFE_INTEGER;
  const d = new Date(dStr.slice(0, 10)).getTime();
  const t = new Date(refDate.slice(0, 10)).getTime();
  return isNaN(d) || isNaN(t)
    ? Number.MAX_SAFE_INTEGER
    : Math.abs(d - t);
}

/** Wednesday-to-Tuesday week window for a reference date (same rule as the page). */
function getWeekWindow(refDate: string): { weekStart: string; weekEnd: string } {
  const d = new Date(refDate.length >= 10 ? refDate.slice(0, 10) : refDate);
  if (isNaN(d.getTime())) {
    const today = new Date();
    return getWeekWindow(today.toISOString().slice(0, 10));
  }
  const day = d.getDay();
  const daysToWed = day >= 3 ? day - 3 : day + 4;
  const start = new Date(d);
  start.setDate(d.getDate() - daysToWed);
  const end = new Date(start);
  end.setDate(start.getDate() + 6);
  const fmt = (x: Date) =>
    `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(
      x.getDate(),
    ).padStart(2, "0")}`;
  return { weekStart: fmt(start), weekEnd: fmt(end) };
}

/**
 * Recompute the cashflow week from the raw JSON snapshot: build the customer
 * baseline, run the treasury-matching loop over the week's transactions,
 * and recalculate per-customer and week totals.
 */
export function computeCashflowSummary(
  cf: any,
  weeklyGoalOverride?: number,
  extraAliases?: Record<string, string>,
): ComputedCashflowSummary | null {
  if (!cf || typeof cf !== "object") return null;
  // Learned aliases from the unified long-term memory, consulted before
  // the static treasury aliases at every resolve/score call below.
  const resolveAlias = (desc: string) =>
    resolveTreasuryCustomerAlias(desc, extraAliases);

  const reportDate = String(cf.reportDate || cf.weekStart || "");
  const fallbackWeek = reportDate ? getWeekWindow(reportDate) : null;
  const weekStart = String(cf.weekStart || fallbackWeek?.weekStart || "");
  const weekEnd = String(cf.weekEnd || fallbackWeek?.weekEnd || "");
  const weeklyGoal =
    (weeklyGoalOverride && weeklyGoalOverride > 0
      ? weeklyGoalOverride
      : Number(cf.weeklyGoal) || 4_000_000) || 4_000_000;

  const rawCustomers: any[] = Array.isArray(cf.customers) ? cf.customers : [];
  const masterListAll: any[] =
    Array.isArray(cf.masterCustomers) && cf.masterCustomers.length > 0
      ? cf.masterCustomers
      : (cf.masterCustomerNames || []).map((n: string) => ({
          customerName: n,
        }));

  const masterNamesSet = new Set<string>();
  if (Array.isArray(cf.masterCustomerNames)) {
    for (const name of cf.masterCustomerNames) {
      masterNamesSet.add(normalizeArabicName(name));
    }
  }
  const masterMetaMap = new Map<string, any>();
  for (const mc of masterListAll) {
    if (mc?.customerName) {
      masterMetaMap.set(normalizeArabicName(mc.customerName), mc);
    }
  }
  const masterExactNormMap = new Map<string, string>();
  if (Array.isArray(cf.masterCustomerNames)) {
    for (const mName of cf.masterCustomerNames) {
      const n = normalizeArabicName(mName);
      if (n && !masterExactNormMap.has(n)) masterExactNormMap.set(n, mName);
    }
  }

  // ---- Baseline: the week's customers from the raw snapshot ----
  let baseCustomers: ComputedCashflowCustomer[] = rawCustomers
    .filter((c: any) => c?.customerName)
    .map((c: any) => ({
      customerName: String(c.customerName),
      normalizedName:
        c.normalizedName || normalizeArabicName(c.customerName),
      currentBalance: Number(c.currentBalance) || 0,
      expectedAmount: Number(c.expectedAmount) || 0,
      collectedFromSheet: Number(c.collectedFromSheet) || 0,
      collectedFromTreasury: 0,
      totalCollected: Number(c.collectedFromSheet) || 0,
      dueDate: String(c.dueDate || ""),
      rate: 0,
      status: "لم يسدد",
      remaining: 0,
      notes: String(c.notes || ""),
      isPinned: Boolean(c.isPinned),
      treasuryTransactions: [] as ComputedTreasuryTx[],
    }));

  const rawCashCust = rawCustomers.find(
    (c: any) =>
      c.customerName === CASH_NAME || String(c.customerName || "").includes("نقدي"),
  );
  const rawCashSheet = Number(rawCashCust?.collectedFromSheet) || 0;

  let cashCust = baseCustomers.find(
    (c) => c.customerName === CASH_NAME || c.customerName.includes("نقدي"),
  );
  if (!cashCust) {
    cashCust = {
      customerName: CASH_NAME,
      normalizedName: normalizeArabicName(CASH_NAME),
      currentBalance: 0,
      expectedAmount: 0,
      collectedFromSheet: rawCashSheet,
      collectedFromTreasury: 0,
      totalCollected: rawCashSheet,
      dueDate: "",
      rate: 1,
      status: "مكتمل",
      remaining: 0,
      notes: "مبيعات وتحصيلات نقدية أسبوعية (كاش)",
      isPinned: true,
      treasuryTransactions: [],
    };
    baseCustomers.push(cashCust);
  } else {
    cashCust.isPinned = true;
    if (rawCashSheet > 0) {
      cashCust.collectedFromSheet = Math.max(
        cashCust.collectedFromSheet || 0,
        rawCashSheet,
      );
    }
  }

  // ---- Weekly treasury pool (already accumulated in the snapshot) ----
  const weeklyTx: ComputedTreasuryTx[] = [];
  const seenAuthReceipts = new Set<string>();
  const usedReceipts = new Set<string>();
  const isSyntheticReceipt = (r: string) =>
    !r || r.startsWith("live_") || r.startsWith("raw_");
  for (const raw of Array.isArray(cf.weeklyTreasuryTransactions)
    ? cf.weeklyTreasuryTransactions
    : []) {
    const amt = Number(raw?.amount) || 0;
    if (amt <= 0) continue;
    const desc = String(raw?.description || "").trim();
    if (!desc) continue;
    const d = String(raw?.date || "").trim();
    if (d && weekStart && weekEnd && (d < weekStart || d > weekEnd)) continue;
    const normDesc = normalizeArabicName(
      resolveAlias(desc),
    );
    // Strictly exclude non-customer internal transactions (النور نقدية ...)
    if (
      normDesc.includes("النور نقد") ||
      normDesc.includes("نقديه النور") ||
      normDesc.includes("نقدية النور") ||
      normDesc.includes("نقدي النور") ||
      normDesc === "النور" ||
      normDesc === "معلف النور"
    ) {
      continue;
    }
    const rawRcpt = String(raw?.receipt || "").trim();
    const isAuthRcpt = Boolean(rawRcpt && !isSyntheticReceipt(rawRcpt));
    if (isAuthRcpt) {
      if (seenAuthReceipts.has(rawRcpt)) continue;
      seenAuthReceipts.add(rawRcpt);
    }
    const receipt =
      isAuthRcpt
        ? rawRcpt
        : rawRcpt && !usedReceipts.has(rawRcpt)
          ? rawRcpt
          : `${rawRcpt || `raw_${d || weekStart}`}_${weeklyTx.length}`;
    usedReceipts.add(receipt);
    weeklyTx.push({
      amount: amt,
      description: desc,
      type: String(raw?.type || ""),
      date: d || weekStart,
      receipt,
    });
  }

  // ---- Matching loop (mirrors the page) ----
  const unmatchedTreasuryTx: ComputedTreasuryTx[] = [];
  const tier1Customers = [...baseCustomers].sort((a, b) => {
    const aExp = (a.expectedAmount || 0) > 0 ? 1 : 0;
    const bExp = (b.expectedAmount || 0) > 0 ? 1 : 0;
    return bExp - aExp;
  });

  for (const tx of weeklyTx) {
    let matched = false;
    const txDate = tx.date || reportDate || weekStart;

    const tier1Scored = tier1Customers
      .map((c) => ({ cust: c, score: scoreTreasuryMatch(tx.description, c.customerName, extraAliases) }))
      .filter((item) => item.score > 0);
    const bestTier1Score = tier1Scored.reduce(
      (m, item) => Math.max(m, item.score),
      0,
    );

    let bestTier2Score = 0;
    const tier2Scored: Array<{ mc: any; score: number }> = [];
    for (const mc of masterListAll) {
      if (!mc?.customerName) continue;
      const s = scoreTreasuryMatch(tx.description, mc.customerName, extraAliases);
      if (s > 0) {
        tier2Scored.push({ mc, score: s });
        if (s > bestTier2Score) bestTier2Score = s;
      }
    }
    const bestGlobalScore = Math.max(bestTier1Score, bestTier2Score);

    // Ambiguity Guard: a weak (<85) tie between 2+ distinct active debtors
    // is broken with amount/due-date evidence first; only a tie evidence
    // cannot break stays unmatched, keeping the best candidate as a
    // suggestion for a human — never a silent assignment.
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
          meta?.isKhalis,
        );
        const sheetMatch =
          Math.abs((item.cust.collectedFromSheet || 0) - tx.amount) < 1;
        const evidence = treasuryEvidenceScore(
          tx.amount,
          txDate,
          item.cust,
          weekStart,
          weekEnd,
        );
        tiedCandidates.set(normK, {
          active,
          sheetMatch,
          evidence,
          name: item.cust.customerName,
        });
      }
      for (const item of tier2Scored) {
        if (item.score !== bestGlobalScore) continue;
        const normK = normalizeArabicName(item.mc.customerName);
        if (tiedCandidates.has(normK)) continue;
        const active = isActiveDebtor(
          Number(item.mc.currentBalance) || 0,
          0,
          item.mc.notes,
          item.mc.isKhalis,
        );
        const sheetMatch =
          Math.abs((Number(item.mc.collectedFromSheet) || 0) - tx.amount) < 1;
        const evidence = treasuryEvidenceScore(
          tx.amount,
          txDate,
          { ...item.mc, expectedAmount: Number(item.mc.currentBalance) || 0 },
          weekStart,
          weekEnd,
        );
        tiedCandidates.set(normK, {
          active,
          sheetMatch,
          evidence,
          name: item.mc.customerName,
        });
      }

      const hasUniqueSheetMatch =
        Array.from(tiedCandidates.values()).filter((v) => v.sheetMatch)
          .length === 1;
      const activeCount = Array.from(tiedCandidates.values()).filter(
        (v) => v.active,
      ).length;
      if (
        !hasUniqueSheetMatch &&
        (activeCount >= 2 || (activeCount === 0 && tiedCandidates.size >= 2))
      ) {
        const ranked = Array.from(tiedCandidates.entries())
          .map(([key, v]) => ({ key, ...v }))
          .sort(
            (a, b) =>
              b.evidence - a.evidence ||
              Number(b.sheetMatch) - Number(a.sheetMatch),
          );
        const top = ranked[0];
        const second = ranked[1];
        if (top && second && top.evidence - second.evidence >= 5) {
          guardWinnerNorm = top.key;
        } else {
          tx.suggestedCustomer = top?.name;
          tx.matchConfidence = bestGlobalScore;
          tx.matchSource = "suggested";
          unmatchedTreasuryTx.push(tx);
          continue;
        }
      }
    }

    let candidateCusts =
      bestTier1Score > 0 && bestTier1Score >= bestTier2Score
        ? tier1Scored
            .filter((item) => item.score === bestTier1Score)
            .map((item) => item.cust)
        : [];

    if (guardWinnerNorm) {
      candidateCusts = candidateCusts.filter(
        (c) => normalizeArabicName(c.customerName) === guardWinnerNorm,
      );
    }

    // A weak match to an inactive tier-1 ghost must not block an active
    // tier-2 debtor with the same score.
    if (bestTier1Score < 85 && candidateCusts.length > 0) {
      const tier1HasActive = candidateCusts.some((c) => {
        const meta = masterMetaMap.get(normalizeArabicName(c.customerName));
        return isActiveDebtor(
          Number(c.currentBalance) || 0,
          Number(c.expectedAmount) || 0,
          c.notes,
          meta?.isKhalis,
        );
      });
      const tier2HasActive = tier2Scored.some(
        (item) =>
          item.score === bestTier1Score &&
          isActiveDebtor(
            Number(item.mc.currentBalance) || 0,
            0,
            item.mc.notes,
            item.mc.isKhalis,
          ),
      );
      if (!tier1HasActive && tier2HasActive) {
        candidateCusts = [];
      }
    }

    let prioritizedCandidates = candidateCusts;
    if (candidateCusts.length > 1) {
      prioritizedCandidates = [...candidateCusts].sort((a, b) => {
        const cleanDesc = cleanCustomerMatchingName(
          resolveAlias(tx.description),
        );
        const cleanA = cleanCustomerMatchingName(a.customerName);
        const cleanB = cleanCustomerMatchingName(b.customerName);
        const aExact =
          cleanA === cleanDesc ||
          a.customerName === resolveAlias(tx.description)
            ? 1
            : 0;
        const bExact =
          cleanB === cleanDesc ||
          b.customerName === resolveAlias(tx.description)
            ? 1
            : 0;
        if (bExact !== aExact) return bExact - aExact;

        const aEv = treasuryEvidenceScore(
          tx.amount,
          txDate,
          a,
          weekStart,
          weekEnd,
        );
        const bEv = treasuryEvidenceScore(
          tx.amount,
          txDate,
          b,
          weekStart,
          weekEnd,
        );
        if (bEv !== aEv) return bEv - aEv;

        const aSheetMatch =
          Math.abs((a.collectedFromSheet || 0) - tx.amount) < 1 ? 1 : 0;
        const bSheetMatch =
          Math.abs((b.collectedFromSheet || 0) - tx.amount) < 1 ? 1 : 0;
        if (bSheetMatch !== aSheetMatch) return bSheetMatch - aSheetMatch;

        const aExp = (a.expectedAmount || 0) > 0 ? 1 : 0;
        const bExp = (b.expectedAmount || 0) > 0 ? 1 : 0;
        if (bExp !== aExp) return bExp - aExp;

        const aMeta = masterMetaMap.get(normalizeArabicName(a.customerName));
        const bMeta = masterMetaMap.get(normalizeArabicName(b.customerName));
        const aActive = isActiveDebtor(
          Number(a.currentBalance) || 0,
          0,
          a.notes,
          aMeta?.isKhalis,
        )
          ? 1
          : 0;
        const bActive = isActiveDebtor(
          Number(b.currentBalance) || 0,
          0,
          b.notes,
          bMeta?.isKhalis,
        )
          ? 1
          : 0;
        if (bActive !== aActive) return bActive - aActive;

        const aDiff = getDateDiffMs(a.dueDate, txDate);
        const bDiff = getDateDiffMs(b.dueDate, txDate);
        if (aDiff !== bDiff) return aDiff - bDiff;

        return (Number(b.currentBalance) || 0) - (Number(a.currentBalance) || 0);
      });
    }

    for (const cust of prioritizedCandidates) {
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

    // Tier 2: highest-scoring Master_Data match
    if (!matched) {
      const resolvedTxDesc = resolveAlias(tx.description);
      const normTxDesc = normalizeArabicName(resolvedTxDesc);
      let matchedMasterName = masterExactNormMap.get(normTxDesc) || "";

      if (!matchedMasterName && tier2Scored.length > 0) {
        const sortedTier2 = [...tier2Scored].sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (guardWinnerNorm) {
            const aW =
              normalizeArabicName(a.mc.customerName) === guardWinnerNorm
                ? 1
                : 0;
            const bW =
              normalizeArabicName(b.mc.customerName) === guardWinnerNorm
                ? 1
                : 0;
            if (bW !== aW) return bW - aW;
          }
          const aEv = treasuryEvidenceScore(
            tx.amount,
            txDate,
            { ...a.mc, expectedAmount: Number(a.mc.currentBalance) || 0 },
            weekStart,
            weekEnd,
          );
          const bEv = treasuryEvidenceScore(
            tx.amount,
            txDate,
            { ...b.mc, expectedAmount: Number(b.mc.currentBalance) || 0 },
            weekStart,
            weekEnd,
          );
          if (bEv !== aEv) return bEv - aEv;
          const aBal = Number(a.mc.currentBalance) || 0;
          const bBal = Number(b.mc.currentBalance) || 0;
          const aActive = isActiveDebtor(aBal, 0, a.mc.notes, a.mc.isKhalis)
            ? 1
            : 0;
          const bActive = isActiveDebtor(bBal, 0, b.mc.notes, b.mc.isKhalis)
            ? 1
            : 0;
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

      // STRICT: only an authentic Master_Data customer — never convert an
      // accounting entry (ريع نقل / سولار / مصاريف ...) into a customer.
      const isMasterCustomer =
        validCustName &&
        !isAccountingName(normValid) &&
        (masterNamesSet.size === 0 || masterNamesSet.has(normValid));

      if (isMasterCustomer) {
        const existingInBase = baseCustomers.find(
          (c) => normalizeArabicName(c.customerName) === normValid,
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
            existingInBase.treasuryTransactions =
              existingInBase.treasuryTransactions || [];
            existingInBase.treasuryTransactions.push(tx);
          }
          tx.matchedCustomer = existingInBase.customerName;
          tx.matchConfidence = bestGlobalScore;
          tx.matchSource =
            bestGlobalScore >= 85
              ? "exact"
              : guardWinnerNorm
                ? "evidence"
                : "flexible";
          matched = true;
        } else {
          const matchedMasterCust = masterListAll.find(
            (m: any) => normalizeArabicName(m.customerName) === normValid,
          );
          const currentBal =
            matchedMasterCust?.currentBalance !== undefined
              ? Number(matchedMasterCust.currentBalance)
              : 0;
          const dueDate = matchedMasterCust?.dueDate || "";
          let notes =
            matchedMasterCust?.notes !== undefined
              ? String(matchedMasterCust.notes)
              : "";
          if (notes.includes("سداد وارد غير متوقع")) {
            notes = "";
          }
          const newCust: ComputedCashflowCustomer = {
            customerName: validCustName,
            normalizedName: normValid,
            currentBalance: currentBal,
            // A customer who was not in the week list enters with expected 0.
            expectedAmount: 0,
            collectedFromSheet: 0,
            collectedFromTreasury: tx.amount,
            totalCollected: tx.amount,
            dueDate,
            rate: 1,
            status: "مكتمل",
            remaining: 0,
            notes,
            isPinned: false,
            isUnexpectedInflow: !(
              dueDate &&
              dueDate >= weekStart &&
              dueDate <= weekEnd
            ),
            treasuryTransactions: [tx],
          };
          baseCustomers.push(newCust);
          tx.matchedCustomer = validCustName;
          tx.matchConfidence = bestGlobalScore;
          tx.matchSource =
            bestGlobalScore >= 85
              ? "exact"
              : guardWinnerNorm
                ? "evidence"
                : "flexible";
          matched = true;
        }
      } else {
        // Only if it matches NO authentic customer: purely generic cash.
        const isGenericCash =
          /^(نقدي|نقدى|كاش|عميل نقدي|عميل نقدى|عميل كاش|مبيعات نقدية|مبيعات نقدي)$/.test(
            normTxDesc,
          );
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

  // Drop stale zero-expected, sub-5000 / settled unpaid rows (mirrors page).
  baseCustomers = baseCustomers.filter((c) => {
    if (c.customerName === CASH_NAME || c.customerName.includes("نقدي"))
      return true;
    if (c.isPinned) return true;
    const normC = c.normalizedName || normalizeArabicName(c.customerName);
    const hasPaid =
      (c.collectedFromTreasury || 0) > 0 || (c.collectedFromSheet || 0) > 0;
    if (hasPaid) return true;
    const meta = masterMetaMap.get(normC);
    const settled = isSettled(c.notes, meta?.isKhalis);
    if (settled) return false;
    if ((c.expectedAmount || 0) === 0 && (Number(c.currentBalance) || 0) < 5000)
      return false;
    if ((c.expectedAmount || 0) === 0 && c.isUnexpectedInflow) return false;
    return true;
  });

  // ---- Recalculate per-customer status & week totals (mirrors page) ----
  let totalExpected = 0;
  let totalCollected = 0;
  let collectedFromSheet = 0;
  let collectedFromTreasury = 0;
  const overdue: ComputedOverdueCustomer[] = [];

  for (const cust of baseCustomers) {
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

    if (isCashCust) {
      cust.expectedAmount = Math.max(
        cust.expectedAmount || 0,
        cust.totalCollected,
      );
    }

    const isCurrentWeek = Boolean(
      cust.dueDate && cust.dueDate >= weekStart && cust.dueDate <= weekEnd,
    );
    const isUnexpected = isCurrentWeek
      ? false
      : Boolean(cust.isUnexpectedInflow);

    // A customer due in a future week or an unexpected inflow has expected 0.
    if (
      !isCashCust &&
      !cust.isPinned &&
      ((cust.dueDate && cust.dueDate > weekEnd) || isUnexpected)
    ) {
      cust.expectedAmount = 0;
    }

    cust.remaining = Math.max(
      0,
      cust.expectedAmount - cust.totalCollected,
    );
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

    if (
      cust.dueDate &&
      reportDate &&
      cust.dueDate < reportDate &&
      cust.remaining > 0 &&
      (cust.rate || 0) < 0.9
    ) {
      overdue.push({
        customerName: cust.customerName,
        dueDate: cust.dueDate,
        remaining: cust.remaining,
        expected: cust.expectedAmount,
        collected: cust.totalCollected,
        currentBalance: cust.currentBalance,
        rate: cust.rate,
      });
    }

    totalExpected += cust.expectedAmount;
    totalCollected += cust.totalCollected;
    collectedFromSheet += cust.collectedFromSheet;
    collectedFromTreasury += cust.collectedFromTreasury;
  }

  const remainingToTarget = Math.max(0, weeklyGoal - totalCollected);
  const collectionRate =
    totalExpected > 0 ? totalCollected / totalExpected : 0;

  return {
    weekStart,
    weekEnd,
    reportDate,
    weeklyGoal,
    totalExpected,
    totalCollected,
    collectedFromSheet,
    collectedFromTreasury,
    remainingToTarget,
    collectionRate,
    goalRate: weeklyGoal > 0 ? totalCollected / weeklyGoal : 0,
    customerCount: baseCustomers.length,
    overdueCount: overdue.length,
    customers: baseCustomers,
    overdue,
    unmatchedTreasuryTx,
  };
}

export type TreasuryChannelBucket = "wallet" | "bank" | "cash" | "other";

/**
 * Classifies a treasury transaction `type` into mutually exclusive buckets.
 * Mandatory precedence: wallet FIRST (e.g. "اتصالات كاش", "فودافون كاش"
 * contain "كاش"!), then bank, then cash, then other.
 */
export function classifyTreasuryChannel(rawType?: string | null): TreasuryChannelBucket {
  const norm = normalizeArabicName(String(rawType || "")).toLowerCase();
  if (!norm) return "other";

  if (
    norm.includes("اتصالات") ||
    norm.includes("فودا") ||
    norm.includes("انستا") ||
    norm.includes("instapay") ||
    norm.includes("اورانج") ||
    norm.includes("وي باي") ||
    norm.includes("wepay") ||
    norm.includes("we pay") ||
    norm.includes("محفظ")
  ) {
    return "wallet";
  }

  if (
    norm.includes("ب مصر") ||
    norm.includes("بنك") ||
    norm.includes("الاهلي") ||
    norm.includes("زراعي") ||
    norm.includes("تنميه") ||
    norm.includes("cib") ||
    norm.includes("qnb") ||
    norm.includes("تحويل") ||
    norm.includes("حساب")
  ) {
    return "bank";
  }

  if (
    norm.includes("كاش") ||
    norm.includes("نقدي") ||
    norm.includes("خزنه")
  ) {
    return "cash";
  }

  return "other";
}

export interface TreasuryChannelBreakdown {
  cash: number;
  wallet: number;
  bank: number;
  other: number;
  total: number;
  txCount: number;
}

/**
 * Computes exhaustive channel totals where cash + wallet + bank + other === total.
 */
export function computeTreasuryChannelBreakdown(
  txs: Array<{ amount?: unknown; type?: unknown }>,
): TreasuryChannelBreakdown {
  let cash = 0;
  let wallet = 0;
  let bank = 0;
  let other = 0;
  for (const t of txs) {
    const amt = Number(t?.amount) || 0;
    const bucket = classifyTreasuryChannel(String(t?.type || ""));
    if (bucket === "wallet") wallet += amt;
    else if (bucket === "bank") bank += amt;
    else if (bucket === "cash") cash += amt;
    else other += amt;
  }
  const total = cash + wallet + bank + other;
  return { cash, wallet, bank, other, total, txCount: txs.length };
}
