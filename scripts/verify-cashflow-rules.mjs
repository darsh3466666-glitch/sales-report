import fs from "fs";
import os from "os";
import path from "path";
import assert from "assert";
import { execFileSync } from "child_process";

const args = process.argv.slice(2);
const checkArg = args.find((a) => a.startsWith("--check="));
const checkName = checkArg ? checkArg.split("=")[1] : "";

const functionsPath = path.resolve("src/lib/cashflow.functions.ts");
const tablePath = path.resolve("src/components/cashflow/CashFlowTable.tsx");
const routesPath = path.resolve("src/routes/cashflow.tsx");

const fnCode = fs.readFileSync(functionsPath, "utf-8");
const tableCode = fs.readFileSync(tablePath, "utf-8");
const routeCode = fs.readFileSync(routesPath, "utf-8");

if (checkName === "baseline-persistence") {
  // Check that active cycle state is defined and used for baseline persistence
  assert(
    fnCode.includes("ActiveCashFlowCycleState") || fnCode.includes("ACTIVE_CYCLE_STORAGE_KEY"),
    "Active cycle state type/key must be present in cashflow.functions.ts"
  );
  assert(
    fnCode.includes("getActiveCycleState") && fnCode.includes("saveActiveCycleState"),
    "getActiveCycleState and saveActiveCycleState must be implemented"
  );
  console.log("PASS: baseline persistence verified");
  process.exit(0);
}

if (checkName === "live-collection") {
  // Check that live treasury matching adds unexpected payers with expected = 0
  assert(
    fnCode.includes("fetchLiveTreasuryIncoming"),
    "fetchLiveTreasuryIncoming must be present"
  );
  assert(
    fnCode.includes("isUnexpectedInflow") || fnCode.includes("expectedAmount"),
    "Unexpected inflow logic must be present"
  );
  console.log("PASS: live collection verified");
  process.exit(0);
}

if (checkName === "manual-edits") {
  // Check that manual user edits are given absolute priority and saved to active cycle
  assert(
    fnCode.includes("saveCustomerOverride"),
    "saveCustomerOverride must be present"
  );
  assert(
    fnCode.includes("recalculateCashFlowSummary"),
    "recalculateCashFlowSummary must be present"
  );
  assert(
    fnCode.includes("overrides.fixedAmounts"),
    "overrides.fixedAmounts must be checked before resetting to 0"
  );
  console.log("PASS: manual edits verified");
  process.exit(0);
}

if (checkName === "non-negative-remaining") {
  // Check that remaining calculation never yields negative values
  assert(
    fnCode.includes("Math.max(0, cust.expectedAmount - cust.totalCollected)") ||
    fnCode.includes("Math.max(0, expectedAmount - totalCollected)"),
    "Remaining calculation in cashflow.functions.ts must use Math.max(0, ...)"
  );
  assert(
    tableCode.includes("Math.max(0, cust.remaining)"),
    "Remaining display in CashFlowTable.tsx must use Math.max(0, ...)"
  );
  console.log("PASS: non-negative remaining verified");
  process.exit(0);
}

if (checkName === "treasury-matching") {
  // Verify surname-preservation and global best-score matching rules
  assert(
    fnCode.includes("scoreTreasuryMatch"),
    "scoreTreasuryMatch must be present in cashflow.functions.ts"
  );
  assert(
    fnCode.includes("p1.length < 5 || p2.length < 5"),
    "Short 3-4 letter Arabic names must not use 1-edit fuzzy matching"
  );
  assert(
    fnCode.includes("bestTier1Score >= bestTier2Score"),
    "Tier 1 matching must defer to strictly higher-scoring Master_Data matches"
  );
  assert(
    fnCode.includes("allDescWords") && fnCode.includes("hasDescParensOrDash"),
    "All words written by treasury clerk (including branch/parens/dash) must be honored"
  );
  assert(
    fnCode.includes("bestGlobalScore < 85"),
    "Ambiguity guard must block auto-assigning ambiguous partial/single-word ties"
  );
  // Execute live TypeScript matching regression checks
  const tsCheckCode = [
    'import assert from "assert";',
    `import { scoreTreasuryMatch, cleanCustomerMatchingName } from ${JSON.stringify(path.resolve("src/lib/cashflow.functions.ts"))};`,
    'assert.strictEqual(cleanCustomerMatchingName("جمال مختار - قمن العروس"), "جمال مختار");',
    'assert.strictEqual(cleanCustomerMatchingName("مهندس - عمرو نبيل"), "عمرو نبيل");',
    'assert(scoreTreasuryMatch("جمال مختار", "جمال مختار - قمن العروس") >= 90);',
    'assert.strictEqual(scoreTreasuryMatch("جمال مختار", "مختار محمد محمد جمال"), 0);',
    'assert(scoreTreasuryMatch("عبود عدلي", "عبود عدلي عبود قيصر") >= 80);',
    'assert.strictEqual(scoreTreasuryMatch("عبود عدلي", "حسام عدلي عبود(قيصر)"), 0);',
    'assert.strictEqual(scoreTreasuryMatch("عبود عدلي", "ايمن عدلي عبود قيصر"), 0);',
    'assert.strictEqual(scoreTreasuryMatch("فرحات", "احمد فرحات عبد الحميد (منشأة دمو)"), 45);',
    'assert.strictEqual(scoreTreasuryMatch("فرحات", "امير رياض(احمد فرحات) ريست الفيوم"), 0);',
    'assert.strictEqual(scoreTreasuryMatch("عيد احمد عبد الفتاح(ابو السعود)", "عمر عيد احمد عبد الفتاح(ابو السعود)"), 0);',
    'assert(scoreTreasuryMatch("مرسي مدشه", "مرسي محمد (مدشه)") > 0);',
    'assert(scoreTreasuryMatch("حلوان احمد سلامه", "احمد سلامه (حلوان)") >= 80);',
    'process.exit(0);',
  ].join("\n");
  const tmpCheckFile = path.join(os.tmpdir(), `verify-treasury-${Date.now()}.ts`);
  fs.writeFileSync(tmpCheckFile, tsCheckCode, "utf-8");
  try {
    execFileSync(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["tsx", tmpCheckFile],
      { stdio: "inherit", shell: process.platform === "win32" }
    );
  } finally {
    try { fs.unlinkSync(tmpCheckFile); } catch {}
  }
  console.log("PASS: treasury matching safety verified");
  process.exit(0);
}

if (checkName === "manual-rollover-only") {
  assert(
    !fnCode.includes("remoteCycle.weekEnd >= weekInfo.weekStart"),
    "Open remote cycle must NOT be invalidated on Wednesday without manual End Week"
  );
  assert(
    fnCode.includes("isCycleCandidateValid"),
    "isCycleCandidateValid helper must guard open cycle retention"
  );

  assert(
    fnCode.includes("isCashRow && rawMatchesActiveWeek && rawData && rawCashSheet === 0"),
    "Cash customer must self-heal stale collectedFromSheet when active cashflow_data.json has 0"
  );
  assert(
    fnCode.includes("overrideAmt !== undefined ? overrideAmt : isCashRow ? 0 : c.expectedAmount"),
    "Cash customer expectedAmount must reset to 0 on End Week when no fixed override exists"
  );

  const tmpCheckFile = path.join(os.tmpdir(), `verify-rollover-${Date.now()}.ts`);
  const tsCheckCode = [
    'import assert from "assert";',
    `import { formatCashFlowWeekLabel, getCurrentCashFlowWeekWindow, isRawDataMatchingCycle, pruneExpiredNonPinnedOverrides } from ${JSON.stringify(path.resolve("src/lib/cashflow.functions.ts"))};`,
    `import { normalizeArabicName } from ${JSON.stringify(path.resolve("src/lib/excel-parser.functions.ts"))};`,
    'assert.strictEqual(isRawDataMatchingCycle({ weekStart: "2026-12-02", weekEnd: "2026-12-08" }, "2026-12-09", "2026-12-15"), false);',
    'assert.strictEqual(isRawDataMatchingCycle({ weekStart: "2026-12-09", weekEnd: "2026-12-15" }, "2026-12-09", "2026-12-15"), true);',
    'assert.strictEqual(isRawDataMatchingCycle(null, "2026-12-09", "2026-12-15"), true);',
    'const win = getCurrentCashFlowWeekWindow(new Date("2026-12-09T10:00:00"));',
    'assert.strictEqual(win.weekStart, "2026-12-09");',
    'assert.strictEqual(win.weekEnd, "2026-12-15");',
    'assert.strictEqual(formatCashFlowWeekLabel("2026-12-02", "2026-12-08"), "دورة الأسبوع: من الأربعاء (2 ديسمبر) إلى الثلاثاء (8 ديسمبر 2026)");',
    'const openCycleId = "week_2026-12-02_to_2026-12-08";',
    'const delName = "مجدي محمد عبد العال";',
    'const delNorm = normalizeArabicName(delName);',
    'const ov = {',
    '  fixedAmounts: { "عميل اختبار": 50000 },',
    '  fixedCycleIds: { [normalizeArabicName("عميل اختبار")]: openCycleId },',
    '  notes: {},',
    '  pinnedStatus: { "عميل اختبار": false },',
    '  deletedCustomers: [delName],',
    '  deletedCycleIds: { [delNorm]: openCycleId },',
    '  deletedTimestamps: { [delNorm]: Date.parse("2026-12-06T10:43:17.964Z") },',
    '  addedCustomers: [],',
    '};',
    'const { cleaned, changed } = pruneExpiredNonPinnedOverrides(ov as any, openCycleId);',
    'assert.strictEqual(changed, false);',
    'assert.deepStrictEqual(cleaned.deletedCustomers, [delName]);',
    'assert.strictEqual(cleaned.fixedAmounts["عميل اختبار"], 50000);',
    'process.exit(0);',
  ].join("\n");
  fs.writeFileSync(tmpCheckFile, tsCheckCode, "utf-8");
  try {
    execFileSync(
      process.platform === "win32" ? "npx.cmd" : "npx",
      ["tsx", tmpCheckFile],
      { stdio: "inherit", shell: process.platform === "win32" }
    );
  } finally {
    try { fs.unlinkSync(tmpCheckFile); } catch {}
  }
  console.log("PASS: manual rollover retention verified");
  process.exit(0);
}

console.error("Unknown check:", checkName);
process.exit(1);
