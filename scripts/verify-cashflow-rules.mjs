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

console.error("Unknown check:", checkName);
process.exit(1);
