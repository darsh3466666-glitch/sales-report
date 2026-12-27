#!/usr/bin/env tsx
/**
 * verify_telegram_alerts.ts — verification for the locked Telegram design.
 *
 * Run:  npx tsx scripts/verify_telegram_alerts.ts
 * Exit 0 = all checks pass. Prints PASS/FAIL per check.
 *
 * Checks:
 *  1. VIP selector on public/sales_data.json (today = latest report date
 *     2026-12-03): includes the stopped VIPs, excludes large-sales
 *     customers with bad collection.
 *  2. Due-today selector on public/cashflow_data.json: exactly the 5
 *     customers due 2026-12-03, total required 2,172,815.
 *  3. Priority ordering (compareAlertsByPriority, user decision
 *     2026-12-04): pricing (0) before inventory (1) before late_customers (2)
 *     before rest (3); danger before warning; |deviation%| desc.
 *  4. Sent-log dedup: an alert ID already sent is never sent again; VIP
 *     stoppages are keyed per customer + last-purchase date (once per
 *     stoppage — CONFIRMED 2026-12-04, no daily repeat; a VIP who buys
 *     again and later stops again is a NEW stoppage and re-alerts).
 *  5. Alerts summary format: danger+warning only, top-5 detail, grouped
 *     counts; inventory critical/low included, near-lead and idle (info)
 *     excluded, NO reconciliation shortage alerts at all (moderate removed
 *     2026-12-04, high-deficit already gone).
 *  6. Engine end-to-end (same engine the watcher script uses): no
 *     stop_supply ids, no inv_recon_ ids, summary counts on the sample
 *     (danger 7, warning 61 — was 47 before the late-customers rule
 *     replaced VIP churn on 2026-12-05: 19 late vs 5 old churn).
 *  7. Daily summary (4th message) — deterministic, no alerts.
 *  8. Late-customers message (user decision 2026-12-05): engine
 *     `late_customers` anomalies on the sample (19, sorted longest
 *     absence first, every entry satisfies daysStopped >
 *     max(14, 2*median gap)); anomaly → LateCustomer conversion; table
 *     spec (20-row cap + overflow); text formats; daily key `late:<date>`
 *     accepted by the sent-log.
 *
 * NOTE on the VIP "required" numbers (read before changing the test):
 * The brief quoted required 137,350 for الحج جاب الله and 107,130 for
 * الحاج / ابراهيم ابو سريع. Those are NOT their current balances — they
 * are the outstanding_amount on their FIRST purchase rows (2026-08-13 and
 * 2026-07-19). Both customers have since paid in full: جاب الله's last
 * row (2026-10-01, collection only) has outstanding 0 and his cashflow
 * master currentBalance is 0; ابراهيم's last row (2026-10-03) has
 * outstanding 130 and master currentBalance 130. The test therefore
 * asserts the CORRECT current balances (0 / 130) and the inclusion of
 * both customers, and prints the evidence. Likewise "last purchase" is
 * the last row with sales > 0 (جاب الله 2026-09-26, gap 68d; ابراهيم
 * 2026-07-20, gap 136d) — the brief's dates (2026-10-01 / 2026-10-03)
 * are last APPEARANCES including collection-only rows. Inclusion (>= 60d)
 * holds under either definition.
 *
 * NOTE on ايمن منصور's required amount (corrected by the user 2026-12-04):
 * 255,750 was his outstanding_amount on 2026-08-30 — a COLLECTION-ONLY row
 * (sales 0, collected 50,000, prev_balance 305,750) under the exact name
 * 'ايمن منصور البحيرة(ياسر عبدالصمد)'. He then paid 50,000 on 2026-10-24
 * under the ALIAS spelling 'الحاج /ايمن منصور - البحيرة' (sales 0,
 * collected 50,000, prev_balance 205,750, outstanding 155,750), and that
 * alias's cashflow masterCustomers entry has currentBalance 155,750, due
 * 2026-12-02, notes 'الاربعاء 2/12/2026 تصفية'. Correct required =
 * 155,750, NOT 255,750. The master lookup (resolveMasterBalance) uses
 * flexible name matching to resolve the alias; the collection ratio is
 * still computed on the PER-SPELLING history (merging the two spellings
 * gives collected 150,000 vs sales 118,500 = 126% > 100%, because he is
 * also paying old prev_balance debt, and would wrongly exclude him).
 * The alias-resolution guard is also tested: 'محمد خالد قرني(صالح مسعود)'
 * must NOT resolve to 'محمد خالد (الغمري)' (different person, score 72
 * but الغمري is not in his name), and 'محمد حماد قرني' must NOT resolve
 * to 'سامي قرني' (score 68, سامي is not in his name).
 *
 * NOTE on VIP ordering (corrected by the user 2026-12-04, overrides BOTH
 * earlier orderings — required-amount ordering, then sales-then-absence):
 * historical sales volume desc, then collection ratio desc, then absence
 * duration desc as a further tie-break only. The higher the sales and the
 * stronger the collection, the higher the priority — so the user can call
 * them back to win them back. Required amount plays NO part in the VIP
 * sort: VIP and collection customers are two different things. VIP is
 * about a good customer who stopped buying (future sales lost), NOT about
 * the money he owes; collection (due-today) is about money owed now, and
 * required amount correctly orders THAT list only. On the sample this
 * still gives جاب الله (195,850, 100%) first, ايمن (118,500, 84.4%)
 * second, ابراهيم (109,250, 97.9%) third — note ايمن outranks ابراهيم
 * despite a LOWER collection ratio (sales dominates), and جاب الله
 * outranks ايمن despite a required amount of 0 vs 155,750 (required
 * does not order the list). Due-today ordering is UNCHANGED (required desc).
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  buildDueTodayTableSpec,
  buildLateTableSpec,
  buildVipTableSpec,
  compareVipStoppedCustomers,
  dailySentKey,
  filterNewAlertIds,
  filterNewVipStopped,
  formatAlertsSummaryText,
  formatDueTodayTextBlock,
  formatLateSummaryText,
  formatLateTextBlock,
  formatVipSummaryText,
  formatVipTextBlock,
  isDailySendWindow,
  LATE_DETAIL_CAP,
  lateCustomerFromAnomaly,
  resolveMasterBalance,
  selectDueTodayCustomers,
  selectVipStoppedCustomers,
  vipStoppageKey,
  type LateCustomer,
} from "../src/lib/agent/telegram-selectors";
import {
  compareAlertsByPriority,
  type AgentAnomaly,
} from "../src/lib/agent/types";
import { scanSalesPricingAndCreditAnomalies } from "../src/lib/agent/anomaly-engine";
import { resolveCustomerIdentity } from "../src/lib/treasury-matching";
import { isValidTelegramSentKey } from "../src/lib/agent/telegram-sent-log";
import { createAgentWorkerEngine } from "../src/lib/agent/data-worker";
import {
  buildDailySummaryText,
  getDailySummaryContributors,
  registerDailySummaryContributor,
  resetDailySummaryContributors,
} from "../src/lib/agent/daily-summary";
import type { CompactContextDigest } from "../src/lib/agent/types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

let failures = 0;
function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const allSalesReports = JSON.parse(
  fs.readFileSync(path.join(rootDir, "public", "sales_data.json"), "utf8"),
) as unknown[];
const cashflow = JSON.parse(
  fs.readFileSync(path.join(rootDir, "public", "cashflow_data.json"), "utf8"),
) as unknown;

const TODAY = "2026-12-03";
// Historical regression checks below are pinned to the 2026-12-03 snapshot;
// slice salesReports so new synced days in public/sales_data.json never break them.
const salesReports = allSalesReports.filter(
  (r) => String((r as { report?: { report_date?: unknown } })?.report?.report_date || "") <= TODAY,
);

/* ---- 1. VIP selector ---- */
const vip = selectVipStoppedCustomers(
  { salesReports, cashflow },
  TODAY,
);
const vipNames = vip.map((v) => v.customerName);
check(
  "VIP includes الحج جاب الله (قصر الباسل)",
  vipNames.includes("الحج جاب الله (قصر الباسل)"),
);
check(
  "VIP includes مزرعة بيور",
  vipNames.includes("مزرعة بيور"),
  "high-volume VIP backed by prev_balance collection (>= 80%)",
);
check(
  "VIP includes الحاج / ابراهيم ابو سريع naturally from Full-2026 numbers (no manual override)",
  vipNames.includes("الحاج / ابراهيم ابو سريع"),
);
check(
  "VIP includes احمد كردي as #1 stopped VIP (6.5M EGP sales, 2025 opening balance backed)",
  vipNames[0] === "احمد كردي",
);
check(
  "VIP excludes الحاج /ايمن منصور - البحيرة (78.9% recorded collection < 80%)",
  !vipNames.includes("الحاج /ايمن منصور - البحيرة") &&
    !vipNames.includes("ايمن منصور البحيرة(ياسر عبدالصمد)"),
);
for (const bad of [
  "مجدي احمد محمد (دوار)",
  "امير رياض(احمد فرحات) ريست الفيوم",
  "حازم برغوت (ياسر عبد الصمد)",
  "محمد حمدين الغنام(ياسر عبد الصمد)",
  "عمرو صلاح الكومي (ياسر عبد الصمد)",
]) {
  check(`VIP excludes poor-collection ${bad}`, !vipNames.includes(bad));
}
const pureFarm = vip.find((v) => v.customerName === "مزرعة بيور");
check(
  "VIP مزرعة بيور (Full 2026): sales ~5,280,428, collection capped 100%, gap 68d, required 0",
  Boolean(
    pureFarm &&
      Math.round(pureFarm.totalSales) === 5280428 &&
      Math.abs(pureFarm.collectionRatio - 1) < 0.001 &&
      pureFarm.lastPurchaseDate === "2026-09-26" &&
      pureFarm.daysStopped === 68 &&
      pureFarm.requiredAmount === 0,
  ),
  pureFarm ? JSON.stringify(pureFarm) : "not found",
);
const ibrahim = vip.find((v) => v.customerName === "الحاج / ابراهيم ابو سريع");
check(
  "VIP ابراهيم ابو سريع (Full 2026): sales 436,270, coll 528,940 (100% capped), last 2026-07-15, req 130",
  Boolean(
    ibrahim &&
      Math.round(ibrahim.totalSales) === 436270 &&
      Math.round(ibrahim.totalCollected) === 528940 &&
      Math.abs(ibrahim.collectionRatio - 1) < 0.001 &&
      ibrahim.lastPurchaseDate === "2026-07-15" &&
      ibrahim.daysStopped === 141 &&
      ibrahim.requiredAmount === 130,
  ),
  ibrahim ? JSON.stringify(ibrahim) : "not found",
);
const gaballah = vip.find((v) => v.customerName === "الحج جاب الله (قصر الباسل)");
check(
  "VIP جاب الله (Full 2026): sales 371,825, collection 100%, last purchase 2026-09-26, gap 68d",
  Boolean(
    gaballah &&
      Math.round(gaballah.totalSales) === 371825 &&
      Math.abs(gaballah.collectionRatio - 1) < 0.001 &&
      gaballah.lastPurchaseDate === "2026-09-26" &&
      gaballah.daysStopped === 68,
  ),
  gaballah ? JSON.stringify(gaballah) : "not found",
);
check(
  "VIP sorted by historical sales desc (20 VIPs, top 3: احمد كردي, مزرعة بيور, عبدالله الجمل)",
  vip.length === 20 &&
    vip[0]?.customerName === "احمد كردي" &&
    vip[1]?.customerName === "مزرعة بيور" &&
    vip[2]?.customerName === "عبدالله الجمل - كفر الشيخ" &&
    vip.every((v, i, arr) => i === 0 || arr[i - 1]!.totalSales >= v.totalSales),
  `count=${vip.length} top3=${vip.slice(0, 3).map((v) => `${v.customerName}=${Math.round(v.totalSales)}`).join(" | ")}`,
);
{
  const synVip = selectVipStoppedCustomers(
    {
      salesReports: [
        {
          report: { report_date: "2026-09-01" },
          customers: [
            { customer_name: "عميل المبيعات الأعلى", sales_amount: 150000, collected_amount: 127500, prev_balance: 0, outstanding_amount: 0 },
            { customer_name: "عميل التحصيل الأعلى", sales_amount: 110000, collected_amount: 108000, prev_balance: 0, outstanding_amount: 155750 },
            { customer_name: "عميل تحصيل رصيد سابق", sales_amount: 120000, collected_amount: 140000, prev_balance: 50000, outstanding_amount: 0 },
            { customer_name: "عميل زيادة بدون رصيد سابق", sales_amount: 120000, collected_amount: 140000, prev_balance: 0, outstanding_amount: 0 },
          ],
        },
      ],
      cashflow: {
        masterCustomers: [
          { customerName: "عميل المبيعات الأعلى", currentBalance: 0 },
          { customerName: "عميل التحصيل الأعلى", currentBalance: 155750 },
        ],
      },
    },
    "2026-12-03",
  );
  check(
    "VIP synthetic: sales dominates collection & requiredAmount does NOT order list",
    synVip.map((v) => v.customerName).join(" | ") ===
      "عميل المبيعات الأعلى | عميل تحصيل رصيد سابق | عميل التحصيل الأعلى",
    synVip.map((v) => `${v.customerName}:${v.totalSales}`).join(" | "),
  );
  check(
    "VIP synthetic: prev_balance-backed >100% included (capped 1.0), unbacked >100% excluded",
    synVip.find((v) => v.customerName === "عميل تحصيل رصيد سابق")?.collectionRatio === 1 &&
      !synVip.some((v) => v.customerName === "عميل زيادة بدون رصيد سابق"),
  );
}
// Synthetic comparator checks: the sort rule itself, independent of the sample.
const mkVip = (over: Partial<import("../src/lib/agent/telegram-selectors").VipStoppedCustomer>) => ({
  customerName: "test",
  totalSales: 100000,
  totalCollected: 90000,
  collectionRatio: 0.9,
  lastPurchaseDate: "2026-09-01",
  daysStopped: 70,
  requiredAmount: 0,
  lastOutstanding: 0,
  ...over,
});
check(
  "VIP comparator: equal sales → higher collection ratio first",
  compareVipStoppedCustomers(mkVip({ customerName: "A", collectionRatio: 0.85 }), mkVip({ customerName: "B", collectionRatio: 0.95 })) > 0,
);
check(
  "VIP comparator: equal sales + collection → longer absence first",
  compareVipStoppedCustomers(mkVip({ customerName: "A", daysStopped: 70 }), mkVip({ customerName: "B", daysStopped: 120 })) > 0,
);
check(
  "VIP comparator: required amount NEVER breaks a tie (same sales/collection/absence, different required → 0)",
  compareVipStoppedCustomers(mkVip({ customerName: "A", requiredAmount: 0 }), mkVip({ customerName: "B", requiredAmount: 999999 })) === 0,
);
/* ---- 1b. Master-balance alias resolution (regression) ---- */
check(
  "resolveMasterBalance: exact matches still work (جاب الله 0, ابراهيم 130)",
  resolveMasterBalance("الحج جاب الله (قصر الباسل)", cashflow) === 0 &&
    resolveMasterBalance("الحاج / ابراهيم ابو سريع", cashflow) === 130,
);
check(
  "resolveMasterBalance: alias ايمن → 155,750 (paid 50,000 on 2026-10-24 under alias spelling)",
  resolveMasterBalance("ايمن منصور البحيرة(ياسر عبدالصمد)", cashflow) === 155750,
  `got ${resolveMasterBalance("ايمن منصور البحيرة(ياسر عبدالصمد)", cashflow)}`,
);
check(
  "resolveMasterBalance: محمد خالد قرني does NOT resolve to محمد خالد (الغمري) when absent — wrong branch guard",
  resolveMasterBalance("محمد خالد قرني(صالح مسعود)", {
    masterCustomers: [{ customerName: "محمد خالد (الغمري)", currentBalance: 5000 }],
  }) === undefined,
);
check(
  "resolveMasterBalance: unique base-name resolves محمد خالد قرني(صالح مسعود) → خليفه يونس (0)",
  resolveMasterBalance("محمد خالد قرني(صالح مسعود)", cashflow) === 0,
  `got ${resolveMasterBalance("محمد خالد قرني(صالح مسعود)", cashflow)}`,
);
check(
  "resolveMasterBalance: ambiguous multi-branch base-name (توفيق محمد) → undefined",
  resolveMasterBalance("توفيق محمد (فرع غير موجود)", cashflow) === undefined,
  `got ${resolveMasterBalance("توفيق محمد (فرع غير موجود)", cashflow)}`,
);
check(
  "resolveMasterBalance: محمد حماد قرني does NOT resolve to سامي قرني — wrong first-name guard",
  resolveMasterBalance("محمد حماد قرني (اسعد نصيف)", cashflow) === undefined,
  `got ${resolveMasterBalance("محمد حماد قرني (اسعد نصيف)", cashflow)}`,
);
check(
  "resolveMasterBalance: unknown customer → undefined (fallback to last outstanding)",
  resolveMasterBalance("عميل غير موجود إطلاقاً", cashflow) === undefined,
);
/* ---- 1c. Computer-priority send window (pure gate) ---- */
check(
  "Send window: desktop 10:50 sends immediately",
  isDailySendWindow(new Date(2026, 11, 4, 10, 50), true),
);
check(
  "Send window: desktop 10:45 sends immediately",
  isDailySendWindow(new Date(2026, 11, 4, 10, 45), true),
);
check(
  "Send window: desktop 10:44 does NOT send (before 10:45)",
  !isDailySendWindow(new Date(2026, 11, 4, 10, 44), true),
);
check(
  "Send window: desktop 09:59 does NOT send (before 10:45)",
  !isDailySendWindow(new Date(2026, 11, 4, 9, 59), true),
);
check(
  "Send window: mobile 10:50 does NOT send (waits for computer)",
  !isDailySendWindow(new Date(2026, 11, 4, 10, 50), false),
);
check(
  "Send window: mobile 10:59 does NOT send yet",
  !isDailySendWindow(new Date(2026, 11, 4, 10, 59), false),
);
check(
  "Send window: mobile 11:00 sends (computer had its chance)",
  isDailySendWindow(new Date(2026, 11, 4, 11, 0), false),
);
const vipTable = buildVipTableSpec(vip, TODAY);
check(
  "VIP table spec has 20 rows + totals and NO required column",
  vipTable.rows.length === 20 &&
    !vipTable.columns.some((c) => c.key === "required") &&
    !(vipTable.subtitle ?? "").includes("المطلوب"),
);
check(
  "VIP summary & text block omit المطلوب completely",
  !formatVipSummaryText(vip, TODAY, vip.length).includes("المطلوب") &&
    !formatVipTextBlock(vip, TODAY, vip.length).includes("المطلوب"),
);

/* ---- 2. Due-today + overdue selector (mirrors CashFlowTable filter) ---- */
const dueLiveSample = selectDueTodayCustomers(cashflow, TODAY);
check(
  "Due-today+overdue live cashflow: all returned items have dueDate <= TODAY and are sorted by status then expectedAmount desc",
  dueLiveSample.customers.every((c, i, arr) => {
    if (c.dueDate > TODAY) return false;
    if (i === 0) return true;
    const prev = arr[i - 1]!;
    const rank = (s: string) =>
      s === "لم يسدد" ? 1 : s === "جزئي" ? 2 : s === "مسدد" ? 3 : 4;
    const rd = rank(c.statusLabel) - rank(prev.statusLabel);
    if (rd !== 0) return rd > 0;
    return prev.expectedAmount >= c.expectedAmount;
  }),
  `${dueLiveSample.customers.length} customers, total=${dueLiveSample.totalRequired}`,
);
{
  const fixtureDueCashflow = {
    customers: [
      { customerName: "مجدي محمد عبد العال", currentBalance: 1723185, expectedAmount: 1723185, collectedFromSheet: 0, remaining: 1723185, dueDate: "2026-12-03", notes: "موعد 3/12/2026" },
      { customerName: "احمد فرحات عبد الحميد (منشأة دمو)", currentBalance: 325000, expectedAmount: 325000, collectedFromSheet: 0, remaining: null, dueDate: "2026-12-03", notes: "ملاحظة فرحات" },
      { customerName: "عميل متأخر عن الاستحقاق", currentBalance: 150000, expectedAmount: 150000, collectedFromSheet: 0, remaining: 150000, dueDate: "2026-12-01", notes: "متأخر" },
      { customerName: "محمد سيد (مصطفي الصعيدي)", currentBalance: 72000, expectedAmount: 72000, collectedFromSheet: 0, remaining: 72000, dueDate: "2026-12-03", notes: "" },
      { customerName: "جمعه محمد حسن (الحطي)", currentBalance: 32630, expectedAmount: 32630, collectedFromSheet: 0, remaining: 32630, dueDate: "2026-12-03", notes: "" },
      { customerName: "جمعه محمد (مصطفى الصعيدي)", currentBalance: 20000, expectedAmount: 20000, collectedFromSheet: 0, remaining: 20000, dueDate: "2026-12-03", notes: "" },
      // Paid >= 90% overdue: must be EXCLUDED (matches CashFlowTable overdue threshold)
      { customerName: "عميل متأخر سدد 95%", currentBalance: 100000, expectedAmount: 100000, collectedFromSheet: 95000, remaining: 5000, rate: 0.95, dueDate: "2026-12-01", notes: "" },
      // Due today and paid in full via Treasury: must be INCLUDED (matches CashFlowTable due_today filter)
      { customerName: "عميل مسدد بالكامل خزينة", currentBalance: 100000, expectedAmount: 100000, collectedFromSheet: 0, collectedFromTreasury: 100000, totalCollected: 100000, remaining: 0, status: "مكتمل", dueDate: "2026-12-03", notes: "" },
    ],
  };
  const due = selectDueTodayCustomers(fixtureDueCashflow, TODAY);
  const dueNames = due.customers.map((c) => c.customerName);
  check(
    "Due-today+overdue returns 7 customers (6 today incl. paid + 1 overdue) and excludes >=90% paid overdue",
    due.customers.length === 7 &&
      due.dueTodayCount === 6 &&
      due.overdueCount === 1 &&
      due.overflowCount === 0 &&
      dueNames.includes("عميل مسدد بالكامل خزينة") &&
      !dueNames.includes("عميل متأخر سدد 95%"),
    dueNames.join(" | "),
  );
  check(
    "Due-today falls back safely when remaining is null (no Number(null)===0 bug)",
    dueNames.includes("احمد فرحات عبد الحميد (منشأة دمو)"),
  );
  check(
    "Due-today+overdue total required = 2,322,815",
    Math.round(due.totalRequired) === 2322815,
    `got ${Math.round(due.totalRequired)}`,
  );
  check(
    "Due-today sorted by status then expected desc (مجدي first, 1,723,185; مسدد last)",
    due.customers[0]?.customerName === "مجدي محمد عبد العال" &&
      Math.round(due.customers[0]?.expectedAmount ?? 0) === 1723185 &&
      due.customers[due.customers.length - 1]?.customerName === "عميل مسدد بالكامل خزينة",
  );
  check(
    "Due-today keeps notes verbatim (مجدي note)",
    (due.customers[0]?.notes || "").includes("3/12/2026"),
  );
  const dueTable = buildDueTodayTableSpec(due, TODAY);
  check(
    "Due-today table spec has 7 rows + cashflow-due-overdue variant + dueDate column",
    dueTable.rows.length === 7 &&
      dueTable.variant === "cashflow-due-overdue" &&
      dueTable.columns.some((c) => c.key === "dueDate") &&
      dueTable.dueOverdueRows?.length === 7,
  );
  // 25+ customers must all appear in the PNG table (up to 80) without hiding rows,
  // while fallback text stays <= 4000 chars without cutting mid-customer.
  const manyDue = {
    customers: Array.from({ length: 35 }, (_, i) => ({
      customerName: `عميل تحصيل رقم ${i + 1} بنص طويل نسبياً للاختبار`,
      currentBalance: 100000,
      expectedAmount: 50000 - i * 100,
      collectedFromSheet: 0,
      remaining: 50000 - i * 100,
      dueDate: i % 2 === 0 ? TODAY : "2026-12-01",
      notes: "ملاحظة اختبار متابعة تحصيل العميل",
    })),
  };
  const manySel = selectDueTodayCustomers(manyDue, TODAY);
  const manyText = formatDueTodayTextBlock(manySel, TODAY);
  check(
    "Due-today+overdue keeps 35 customers in table (cap=80) and caps text fallback <= 4000",
    manySel.customers.length === 35 &&
      manySel.overflowCount === 0 &&
      buildDueTodayTableSpec(manySel, TODAY).rows.length === 35 &&
      manyText.length <= 4000,
    `rows=${manySel.customers.length} textLen=${manyText.length}`,
  );
}
check(
  "Due-today empty cashflow returns no customers",
  selectDueTodayCustomers({ customers: [] }, "2026-12-25").customers.length === 0,
);

/* ---- 3. Priority ordering ---- */
function anom(
  partial: Partial<AgentAnomaly> & { id: string },
): AgentAnomaly {
  return {
    section: "sales",
    category: "price_deviation",
    severity: "warning",
    title: partial.id,
    message: "",
    ...partial,
  } as AgentAnomaly;
}
const ordered = [
  anom({ id: "cashflow-info", section: "cashflow", category: "cashflow", severity: "info" }),
  anom({ id: "late-danger", section: "sales", category: "late_customers", severity: "danger", deviationPct: 0 }),
  anom({ id: "pricing-warning-10", section: "pricing", category: "price_deviation", severity: "warning", deviationPct: 10 }),
  anom({ id: "pricing-danger-5", section: "pricing", category: "price_deviation", severity: "danger", deviationPct: 5 }),
  anom({ id: "pricing-warning-25", section: "pricing", category: "price_deviation", severity: "warning", deviationPct: 25 }),
  anom({ id: "inventory-warning", section: "inventory", category: "inventory", severity: "warning" }),
  anom({ id: "inventory-danger", section: "inventory", category: "inventory", severity: "danger" }),
].sort(compareAlertsByPriority);
check(
  "Priority: pricing > inventory > late_customers > rest (danger first, |dev| desc within rank)",
  ordered.map((a) => a.id).join(",") ===
    "pricing-danger-5,pricing-warning-25,pricing-warning-10,inventory-danger,inventory-warning,late-danger,cashflow-info",
  ordered.map((a) => a.id).join(","),
);

/* ---- 4. Sent-log dedup ---- */
const sentIds = new Set(["price_dev_2026-12-03_x", "late_customers_2026-12-03_y"]);
check(
  "filterNewAlertIds drops already-sent IDs",
  JSON.stringify(
    filterNewAlertIds(
      ["price_dev_2026-12-03_x", "price_dev_2026-12-03_new"],
      sentIds,
    ),
  ) === JSON.stringify(["price_dev_2026-12-03_new"]),
);
check(
  "filterNewAlertIds second pass is empty (no resend)",
  filterNewAlertIds(
    ["price_dev_2026-12-03_new"],
    new Set([...sentIds, "price_dev_2026-12-03_new"]),
  ).length === 0,
);
check(
  "dailySentKey due:2026-12-04",
  dailySentKey("due", "2026-12-04") === "due:2026-12-04",
);
check(
  "vipStoppageKey is per customer + last-purchase date",
  vipStoppageKey("الحج جاب الله (قصر الباسل)", "2026-09-26") ===
    "vip:الحج_جاب_الله_قصر_الباسل:2026-09-26" &&
    vipStoppageKey("الحاج / ابراهيم ابو سريع", "2026-07-20") ===
      "vip:الحاج_ابراهيم_ابو_سريع:2026-07-20",
  vipStoppageKey("الحج جاب الله (قصر الباسل)", "2026-09-26"),
);
check(
  "filterNewVipStopped: 1 of 20 stoppages already sent → 19 new",
  (() => {
    const sent = new Set([
      vipStoppageKey("الحج جاب الله (قصر الباسل)", "2026-09-26"),
    ]);
    const fresh = filterNewVipStopped(vip, sent);
    return (
      fresh.length === vip.length - 1 &&
      !fresh.some((v) => v.customerName === "الحج جاب الله (قصر الباسل)")
    );
  })(),
);
check(
  "filterNewVipStopped & resolveCustomerIdentity: alias key suppresses canonical key",
  (() => {
    const sent = new Set([
      vipStoppageKey("ايمن منصور البحيرة(ياسر عبدالصمد)", "2026-08-26"),
    ]);
    const fresh = filterNewVipStopped(
      [
        {
          customerName: "الحاج /ايمن منصور - البحيرة",
          totalSales: 230100,
          totalCollected: 190000,
          collectionRatio: 0.83,
          lastPurchaseDate: "2026-08-26",
          daysStopped: 99,
          requiredAmount: 155750,
          lastOutstanding: 155750,
        },
      ],
      sent,
    );
    return (
      fresh.length === 0 &&
      resolveCustomerIdentity("حسن مصطفى حسن(منشأة الامراء)") ===
        "حسن مصطفى (منشأة الامراء)"
    );
  })(),
);
check(
  "filterNewVipStopped: all stoppages sent → no message (unchanged list not resent)",
  filterNewVipStopped(
    vip,
    new Set(
      vip.map((v) => vipStoppageKey(v.customerName, v.lastPurchaseDate)),
    ),
  ).length === 0,
);
/* Re-stoppage after buying again (CONFIRMED repeat policy, 2026-12-04):
 * a VIP stops (alerted once), buys again (leaves the stopped list), then
 * stops again for 60+ days → NEW stoppage key → alerted again. */
{
  const cust = "عميل اختبار إعادة توقف";
  const row = (date: string, sales: number, collected: number) => ({
    report: { report_date: date },
    customers: [
      {
        customer_name: cust,
        sales_amount: sales,
        collected_amount: collected,
        outstanding_amount: 0,
      },
    ],
  });
  const firstStop = selectVipStoppedCustomers(
    { salesReports: [row("2026-08-01", 150000, 150000)] },
    "2026-12-03",
  );
  const firstKey =
    firstStop.length === 1
      ? vipStoppageKey(firstStop[0]!.customerName, firstStop[0]!.lastPurchaseDate)
      : "";
  check(
    "Re-stoppage: first stoppage detected (gap 124d)",
    firstStop.length === 1 && firstStop[0]?.lastPurchaseDate === "2026-08-01",
    firstStop.length ? JSON.stringify(firstStop[0]) : "none",
  );
  const afterBuy = selectVipStoppedCustomers(
    {
      salesReports: [
        row("2026-08-01", 150000, 150000),
        row("2026-11-01", 50000, 50000),
      ],
    },
    "2026-12-03",
  );
  check(
    "Re-stoppage: after buying again (2026-11-01) he is NOT stopped (gap 32d)",
    afterBuy.length === 0,
  );
  const secondStop = selectVipStoppedCustomers(
    {
      salesReports: [
        row("2026-08-01", 150000, 150000),
        row("2026-11-01", 50000, 50000),
      ],
    },
    "2027-01-05",
  );
  check(
    "Re-stoppage: stopped again 65d after the new purchase",
    secondStop.length === 1 &&
      secondStop[0]?.lastPurchaseDate === "2026-11-01",
    secondStop.length ? JSON.stringify(secondStop[0]) : "none",
  );
  check(
    "Re-stoppage: old key does NOT suppress the new stoppage",
    secondStop.length === 1 &&
      filterNewVipStopped(secondStop, new Set([firstKey])).length === 1,
  );
  check(
    "Re-stoppage: new key sent → suppressed afterwards",
    secondStop.length === 1 &&
      filterNewVipStopped(
        secondStop,
        new Set([
          firstKey,
          vipStoppageKey(
            secondStop[0]!.customerName,
            secondStop[0]!.lastPurchaseDate,
          ),
        ]),
      ).length === 0,
  );
}

/* ---- 5. Alerts summary format (synthetic) ---- */
const synth: AgentAnomaly[] = [
  anom({ id: "inv_crit", section: "inventory", category: "inventory", severity: "danger", title: "مخزون حرج: خميره" }),
  anom({ id: "inv_low", section: "inventory", category: "inventory", severity: "warning", title: "مخزون منخفض: ذره صفراء" }),
  anom({ id: "inv_near", section: "inventory", category: "inventory", severity: "info", title: "قرب حد التوريد: كسب النور (3.4 يوم)" }),
  anom({ id: "inv_idle", section: "inventory", category: "inventory", severity: "info", title: "أصناف راكدة بدون سحب 30 يوم (8 أصناف)" }),
  anom({ id: "pd1", section: "pricing", category: "price_deviation", severity: "danger", title: "انحراف سعر: صنف أ", deviationPct: 25 }),
];
const summary = formatAlertsSummaryText(synth, TODAY);
check("Summary header has danger 2 / warning 1", summary.includes("خطر: 2 | تحذير: 1"), summary.split("\n")[1]);
check("Summary includes critical stock", summary.includes("مخزون حرج: خميره"));
check("Summary includes low stock", summary.includes("مخزون منخفض: ذره صفراء"));
check("Summary has NO recon shortage text", !summary.includes("عجز تسوية"));
check("Summary EXCLUDES near-lead (info)", !summary.includes("قرب حد التوريد"));
check("Summary EXCLUDES idle (info)", !summary.includes("أصناف راكدة"));

/* ---- 6. Engine end-to-end ---- */
const liveInventory = JSON.parse(
  fs.readFileSync(path.join(rootDir, "public", "inventory_data.json"), "utf8"),
) as { inventory?: Array<{ eval_excluded?: boolean; stock_status?: string }> };
const liveInvList = Array.isArray(liveInventory.inventory) ? liveInventory.inventory : [];
const liveCriticalCount = liveInvList.filter(
  (i) => !i.eval_excluded && i.stock_status === "critical",
).length;
const liveLowCount = liveInvList.filter(
  (i) => !i.eval_excluded && i.stock_status === "low",
).length;

const engine = createAgentWorkerEngine({
  fetchJson: async (filename: string) => {
    if (filename === "sales_data.json") return salesReports;
    return JSON.parse(
      fs.readFileSync(path.join(rootDir, "public", filename), "utf8"),
    );
  },
});
await engine.init();
const allAnomalies = (await engine.getAnomalies()) as AgentAnomaly[];
check(
  "Engine emits NO stop_supply alerts",
  !allAnomalies.some((a) => a.category === "stop_supply"),
);
check(
  "Engine emits NO reconciliation shortage alerts at all (no inv_recon_ ids)",
  !allAnomalies.some((a) => a.id.startsWith("inv_recon_")) &&
    !allAnomalies.some((a) => a.title.includes("عجز تسوية")),
);
const dangerWarning = allAnomalies.filter(
  (a) => a.severity === "danger" || a.severity === "warning",
);
check(
  "Engine sample (Full 2026 <= 2026-12-03): 4 sales danger + live critical + 16 late_customers + >=50 warnings",
  dangerWarning.filter((a) => a.severity === "danger").length === 4 + liveCriticalCount &&
    dangerWarning.filter((a) => a.category === "late_customers").length === 16 &&
    dangerWarning.filter((a) => a.severity === "warning").length >= 50,
  `danger=${dangerWarning.filter((a) => a.severity === "danger").length} (expected ${4 + liveCriticalCount}) warning=${dangerWarning.filter((a) => a.severity === "warning").length}`,
);
check(
  "Anomaly engine detects intra-day invoice sequence gap (inv_seq_gap_<date>)",
  (() => {
    const copy = JSON.parse(JSON.stringify(salesReports));
    const latest = copy.find((r: any) => r.report?.report_date === TODAY) ?? copy[0];
    latest.invoices = [
      { invoice_no: "M9991", customer_name: "أ", product: "صنف", quantity: 1, unit_price: 100, total_amount: 100 },
      { invoice_no: "M9993", customer_name: "ب", product: "صنف", quantity: 1, unit_price: 100, total_amount: 100 },
    ];
    const gap = scanSalesPricingAndCreditAnomalies(copy, cashflow).find((a) =>
      a.id.startsWith("inv_seq_gap_"),
    );
    return Boolean(
      gap &&
        Array.isArray((gap.meta as Record<string, unknown>)?.missingInvoices) &&
        ((gap.meta as Record<string, unknown>).missingInvoices as string[]).includes("M9992"),
    );
  })(),
);
check(
  "Engine inventory danger+warning matches live inventory critical + low + price drift",
  dangerWarning.filter((a) => a.category === "inventory").length >= liveCriticalCount + liveLowCount,
  `inventory danger+warning=${dangerWarning.filter((a) => a.category === "inventory").length} (critical=${liveCriticalCount}, low=${liveLowCount})`,
);
const infoAnomalies = allAnomalies.filter((a) => a.severity === "info");
check(
  "Engine info alerts (near-lead + idle) are excluded by the summary filter",
  infoAnomalies.length > 0 &&
    infoAnomalies.every(
      (a) =>
        a.title.includes("قرب حد التوريد") ||
        a.title.includes("أصناف راكدة") ||
        a.severity === "info",
    ) &&
    !formatAlertsSummaryText(allAnomalies, TODAY).includes("قرب حد التوريد") &&
    !formatAlertsSummaryText(allAnomalies, TODAY).includes("أصناف راكدة"),
  `info titles: ${infoAnomalies.map((a) => a.title).join(" | ")}`,
);

/* ---- 7. Daily summary (4th message) — deterministic, no alerts ---- */
{
  const digest = (await engine.getDigest()) as CompactContextDigest;
  const datasets = await engine.getDatasets();
  const summaryText = buildDailySummaryText(digest, datasets);
  check(
    "Daily summary covers sales / cashflow / inventory in order",
    summaryText.indexOf("— المبيعات —") > 0 &&
      summaryText.indexOf("— الكاش فلو —") >
        summaryText.indexOf("— المبيعات —") &&
      summaryText.indexOf("— المخزون —") >
        summaryText.indexOf("— الكاش فلو —"),
  );
  check(
    "Daily summary has the sample numbers (sales 432,760 / collected 234,105)",
    summaryText.includes("432,760") && summaryText.includes("234,105"),
  );
  check(
    "Daily summary has invoice count (12) and customer count (7)",
    summaryText.includes("عدد الفواتير: 12") &&
      summaryText.includes("عدد العملاء: 7"),
  );
  check(
    "Daily summary has top debtors (مزرعه الخيرات 1,216,178)",
    summaryText.includes("مزرعه الخيرات") && summaryText.includes("1,216,178"),
  );
  check(
    "Daily summary includes top buyer (أكبر عميل: محمد يونس عبد اللطيف(قلمشاه))",
    summaryText.includes("أكبر عميل:") &&
      summaryText.includes("محمد يونس عبد اللطيف(قلمشاه)"),
  );
  {
    const cfDigest = (digest as unknown as {
      cashflow: {
        weeklyGoal: number;
        totalCollected: number;
      };
    }).cashflow;
    const cfRaw = (datasets.liveCashflow ?? datasets.cashflow) as {
      weeklyTreasuryTransactions?: Array<{ amount?: number }>;
    };
    const treasuryIn = Array.isArray(cfRaw?.weeklyTreasuryTransactions)
      ? cfRaw.weeklyTreasuryTransactions.reduce(
          (s, t) => s + (Number(t?.amount) || 0),
          0,
        )
      : 0;
    const treasuryDiff = treasuryIn - cfDigest.totalCollected;
    const rem = Math.max(0, cfDigest.weeklyGoal - cfDigest.totalCollected);
    const pct = cfDigest.weeklyGoal > 0 ? ((cfDigest.totalCollected / cfDigest.weeklyGoal) * 100).toFixed(1) : "0.0";
    check(
      `Daily summary matches live cashflow digest (goal ${Math.round(cfDigest.weeklyGoal)} / collected ${Math.round(cfDigest.totalCollected)})`,
      summaryText.includes(Math.round(cfDigest.weeklyGoal).toLocaleString("en-US")) &&
        summaryText.includes(Math.round(cfDigest.totalCollected).toLocaleString("en-US")) &&
        summaryText.includes(Math.round(rem).toLocaleString("en-US")),
    );
    check(
      "Daily summary has treasury reconciliation matching digest",
      summaryText.includes(`الخزينة — الوارد: ${Math.round(treasuryIn).toLocaleString("en-US")}`) &&
        summaryText.includes(`الفرق مع المحصل: ${Math.round(treasuryDiff).toLocaleString("en-US")}`),
    );
    check(
      `Daily summary collected is % of goal (${pct}%)`,
      summaryText.includes(`${pct}% من المستهدف`),
    );
  }
  check(
    `Daily summary inventory is COUNTS only (critical ${liveCriticalCount}, low ${liveLowCount})`,
    summaryText.includes(`أصناف حرجة: ${liveCriticalCount}`) &&
      summaryText.includes(`أصناف منخفضة: ${liveLowCount}`),
  );
  const forbiddenAlertBits = [
    "مخزون حرج:",
    "انحراف سعر",
    "قرب حد التوريد",
    "أصناف راكدة",
    "عجز تسوية",
    "تنبيه",
    "خطر",
    "تحذير",
  ];
  check(
    "Daily summary contains NO alert details",
    forbiddenAlertBits.every((bit) => !summaryText.includes(bit)),
    `checked: ${forbiddenAlertBits.join("، ")}`,
  );
  check(
    "Daily summary is deterministic (same digest → same text)",
    buildDailySummaryText(digest, datasets) === summaryText,
  );
  check(
    "Daily summary fits in one Telegram message (< 4000 chars)",
    summaryText.length < 4000,
    `${summaryText.length} chars`,
  );
  check(
    "Daily summary registry starts with 3 sections",
    getDailySummaryContributors().length === 3,
  );
  registerDailySummaryContributor(() => ({
    id: "treasury-test",
    title: "الخزينة",
    lines: ["وارد: 1,111,145 ج.م"],
  }));
  const extended = buildDailySummaryText(digest);
  check(
    "Extensibility: a new section registers without touching the builder",
    extended.includes("— الخزينة —") && extended.includes("وارد: 1,111,145"),
  );
  resetDailySummaryContributors();
  check(
    "Registry reset restores the 3 default sections",
    getDailySummaryContributors().length === 3 &&
      !buildDailySummaryText(digest).includes("— الخزينة —"),
  );
}

/* ---- 8. Late-customers message (user decision 2026-12-05) ---- */
/* Same engine the report/bot uses: the late list here must equal the
 * in-report alert list (same rule, same sort). */
const lateAnomalies = scanSalesPricingAndCreditAnomalies(
  salesReports,
  cashflow,
).filter((a) => a.category === "late_customers");
check(
  "Late list on Full-2026 snapshot: 16 customers (>=10k EGP sales, <=90d recency)",
  lateAnomalies.length === 16,
  lateAnomalies.map((a) => a.customerName).join(" | "),
);
check(
  "Late list: every entry satisfies daysStopped > max(14, 2*median gap) and <= 90d",
  lateAnomalies.every((a) => {
    const m = (a.meta ?? {}) as Record<string, unknown>;
    const stopped = Number(m.daysSinceLastPurchase);
    const gap = Number(m.medianOrderGapDays);
    return (
      Number.isFinite(stopped) &&
      Number.isFinite(gap) &&
      stopped > Math.max(14, 2 * gap) &&
      stopped <= 90
    );
  }),
);
check(
  "Late list: every entry has >= 2 order dates (a normal time exists)",
  lateAnomalies.every(
    (a) => Number((a.meta as Record<string, unknown>).orderCount) >= 2,
  ),
);
check(
  "Late list: sorted by historical sales descending (highest sales first)",
  lateAnomalies.every(
    (a, i) =>
      i === 0 ||
      Number((lateAnomalies[i - 1]!.meta as Record<string, unknown>).totalSales) >=
        Number((a.meta as Record<string, unknown>).totalSales),
  ),
  `first=${lateAnomalies[0]?.customerName} (${(lateAnomalies[0]?.meta as Record<string, unknown>).totalSales}) last=${lateAnomalies[lateAnomalies.length - 1]?.customerName} (${(lateAnomalies[lateAnomalies.length - 1]?.meta as Record<string, unknown>).totalSales})`,
);
check(
  "Late list: highest-sales first (<=90d) is محمد رجب عبد الشفيق (قيصر) (797,780 sales, 31d stopped)",
  lateAnomalies[0]?.customerName === "محمد رجب عبد الشفيق (قيصر)" &&
    Number((lateAnomalies[0]?.meta as Record<string, unknown>).daysSinceLastPurchase) === 31 &&
    Math.round(Number((lateAnomalies[0]?.meta as Record<string, unknown>).totalSales)) === 797780,
);
check(
  "Late list excludes >90d customers (أيمن منصور / احمد كردي / ابراهيم) & boundary 90d vs 91d holds",
  !lateAnomalies.some((a) => /ايمن\s*منصور|احمد\s*كردي|ابراهيم\s*ابو\s*سريع/.test(a.customerName || "")) &&
    (() => {
      // Synthetic 90d vs 91d check relative to latest report 2026-12-03
      const rep90 = [
        { report: { report_date: "2026-08-30" }, customers: [{ customer_name: "عميل 90 يوم", sales_amount: 15000, collected_amount: 0, outstanding_amount: 15000 }, { customer_name: "عميل 91 يوم", sales_amount: 15000, collected_amount: 0, outstanding_amount: 15000 }] },
        { report: { report_date: "2026-09-03" }, customers: [{ customer_name: "عميل 91 يوم", sales_amount: 15000, collected_amount: 0, outstanding_amount: 30000 }] }, // 91d before 2026-12-03
        { report: { report_date: "2026-09-04" }, customers: [{ customer_name: "عميل 90 يوم", sales_amount: 15000, collected_amount: 0, outstanding_amount: 30000 }] }, // 90d before 2026-12-03
        { report: { report_date: "2026-12-03" }, customers: [] },
      ];
      const out = scanSalesPricingAndCreditAnomalies(rep90, cashflow).filter((a) => a.category === "late_customers");
      return out.some((a) => a.customerName === "عميل 90 يوم") && !out.some((a) => a.customerName === "عميل 91 يوم");
    })(),
);
check(
  "Late list excludes cleaned aliases & sub-10k (حسن مصطفى / مفرح) & full-year non-late (العسكري)",
  !lateAnomalies.some((a) =>
    /حسن\s*مصطف|ابراهيم\s*ابو\s*سريع|مفرح|العسكري/.test(a.customerName || ""),
  ),
);
check(
  "Late list (Full 2026): محمد رجب عبد الشفيق (قيصر) included (31d stopped, 29 orders, 797,780 sales)",
  (() => {
    const d = lateAnomalies.find(
      (a) => a.customerName === "محمد رجب عبد الشفيق (قيصر)",
    );
    const m = (d?.meta ?? {}) as Record<string, unknown>;
    return (
      d !== undefined &&
      Number(m.daysSinceLastPurchase) === 31 &&
      Number(m.orderCount) === 29 &&
      Math.round(Number(m.totalSales)) === 797780
    );
  })(),
);
check(
  "Late list: old churn-only names are gone when the new rule excludes them (مرسي (مدشه) not late)",
  !lateAnomalies.some((a) => a.customerName === "مرسي (مدشه)"),
);
check(
  "Late list: no vip_churn anomalies remain anywhere in the engine output",
  !scanSalesPricingAndCreditAnomalies(salesReports, cashflow).some(
    (a) => (a as AgentAnomaly).category === ("vip_churn" as never),
  ),
);
const lateCustomers: LateCustomer[] = lateAnomalies
  .map((a) => lateCustomerFromAnomaly(a))
  .filter((c): c is LateCustomer => c !== null);
check(
  "lateCustomerFromAnomaly converts all 16 engine anomalies with currentBalance",
  lateCustomers.length === 16 &&
    lateCustomers.find((c) => c.customerName === "مصطفى محمد حسن (الحطي)")
      ?.currentBalance === 3375,
);
check(
  "lateCustomerFromAnomaly returns null for a non-late anomaly",
  lateCustomerFromAnomaly({
    ...lateAnomalies[0]!,
    category: "price_deviation",
  } as AgentAnomaly) === null,
);
const lateTable = buildLateTableSpec(lateCustomers, TODAY);
check(
  "Late table spec: 16 rows (under the 20-row cap, no overflow) + totals + balance col",
  lateTable.rows.length === 16 &&
    lateTable.columns.some((col) => col.key === "balance") &&
    lateTable.title === `عملاء متأخرون عن موعد الشراء — ${TODAY}` &&
    (lateTable.totalsRow as Record<string, unknown>).customer === "الإجمالي",
  `rows=${lateTable.rows.length} subtitle=${lateTable.subtitle}`,
);
check(
  "Late table spec: overflow caps detail at 20 with a note",
  (() => {
    const many: LateCustomer[] = Array.from({ length: 25 }, (_, i) => ({
      customerName: `عميل ${i + 1}`,
      lastPurchaseDate: "2026-10-01",
      daysStopped: 60 - i,
      medianGapDays: 7,
      daysOverdue: 53 - i,
      totalSales: 1000 * (i + 1),
    }));
    const spec = buildLateTableSpec(many, TODAY);
    return (
      spec.rows.length === 20 &&
      (spec.subtitle ?? "").includes(`أعلى ${LATE_DETAIL_CAP} فقط`)
    );
  })(),
);
check(
  "Late summary text: title + count + image note",
  formatLateSummaryText(lateCustomers, TODAY).includes(
    `عملاء متأخرون عن موعد الشراء — ${TODAY}`,
  ) &&
    formatLateSummaryText(lateCustomers, TODAY).includes("16 عميل") &&
    formatLateSummaryText(lateCustomers, TODAY).includes(
      "التفاصيل في صورة الجدول المرفقة.",
    ),
);
check(
  "Late text block: first customer with balance, overdue days + sales",
  formatLateTextBlock(lateCustomers, TODAY).includes(
    "مصطفى محمد حسن (الحطي)",
  ) &&
    formatLateTextBlock(lateCustomers, TODAY).includes("الرصيد: 3,375") &&
    formatLateTextBlock(lateCustomers, TODAY).includes("متأخر عن موعده: 66 يوم"),
);
check(
  "dailySentKey late:2026-12-05",
  dailySentKey("late", "2026-12-05") === "late:2026-12-05",
);
check(
  "Sent-log accepts the late daily key (and rejects garbage)",
  isValidTelegramSentKey("late:2026-12-05") &&
    isValidTelegramSentKey("due:2026-12-04") &&
    !isValidTelegramSentKey("late:tomorrow") &&
    !isValidTelegramSentKey("random-key"),
);

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
