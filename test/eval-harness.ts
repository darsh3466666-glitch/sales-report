/**
 * Golden-eval harness for the deterministic chatbot engine.
 * Runs executeDeterministicQuery (src/lib/agent/query-engine.ts) against the
 * LIVE data snapshot in ./eval-data (sales/cashflow/inventory JSON as the
 * worker fetches them). LLM/advisory questions are NOT run here (no FreeLLM,
 * no API keys in this environment).
 *
 * Build & run (from repo root):
 *   npx -y esbuild test/eval-harness.ts --bundle --platform=node --format=cjs \
 *     --alias:@=./src --outfile=/tmp/eval-bundle.cjs && node /tmp/eval-bundle.cjs
 */
import * as fs from "fs";
import * as path from "path";
import {
  executeDeterministicQuery,
  isAdvisoryQuery,
  normalizeQueryText,
} from "../src/lib/agent/query-engine";
import { DEFAULT_PRICE_RANGE_CONFIG } from "../src/lib/agent/types";
import type { AgentToolContext, AgentQueryResult } from "../src/lib/agent/types";
import {
  addLongMemoryFact,
  findRelevantFacts,
  mergeLongMemory,
  normalizeLongMemory,
  type LongMemoryFact,
} from "../src/lib/agent/long-memory";

const DATA_DIR = fs.existsSync(path.join(process.cwd(), "test", "eval-data"))
  ? path.join(process.cwd(), "test", "eval-data")
  : fs.existsSync(path.join(__dirname, "eval-data"))
    ? path.join(__dirname, "eval-data")
    : fs.existsSync(path.join(process.cwd(), "public"))
      ? path.join(process.cwd(), "public")
      : path.resolve(__dirname, "..", "public");
const load = (f: string) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), "utf-8"));

const sales = load("sales_data.json");
const cashflow = load("cashflow_data.json");
const cashflowConfig = load("cashflow_config.json");
const inventory = load("inventory_data.json");
const cashflowHistory = load("cashflow_history.json");

function makeContext(history?: any[], readOnly = true, longMemory?: LongMemoryFact[]): AgentToolContext {
  return {
    datasets: { sales, cashflow, cashflowConfig, inventory, cashflowHistory },
    pricingConfig: DEFAULT_PRICE_RANGE_CONFIG,
    alertAcks: {},
    readOnlyMode: readOnly,
    baseUrl: "./",
    ...(history ? { history } : {}),
    ...(longMemory?.length ? { longMemory } : {}),
  };
}

interface Check {
  id: string;
  question: string;
  mustContain?: string[];
  mustNotContain?: string[];
  expectNull?: boolean; // deterministic engine should escalate (return null)
  readOnly?: boolean; // default true; false = normal (writable) mode
  notes?: string;
}

const CHECKS: Check[] = [
  { id: "Q1", question: "هات كشف حساب المعلم عبد الفتاح ربيع",
    mustContain: ["559,560", "150,000", "2026-12-12"], mustNotContain: ["مخزون"],
    notes: "لقطة 2026-12-06/07: رصيد عبد الفتاح ربيع 559,560 واستحقاق 2026-12-12؛ لا مخزون" },
  { id: "Q3", question: "كشف حساب د. هاني محمود يوسف (طاميه)",
    mustContain: ["1,487,531", "2026-12-05"] },
  { id: "Q4", question: "تحصيل الكاش فلو الأسبوعي كام؟",
    mustContain: ["2,862,055", "4,000,000"],
    notes: "المحصل الفعلي من المبيعات + الخزنة (2026-12-02 إلى 2026-12-08)" },
  { id: "Q5", question: "مين العملاء المتأخرين في الكاش فلو؟",
    mustContain: ["ايمن محمود يوسف", "مجدي محمد عبد العال"] },
  { id: "Q6", question: "أعلى 10 عملاء مديونية",
    mustContain: ["مجدي محمد عبد العال", "1,761,455"] },
  { id: "Q7", question: "ملخص اليوم",
    mustContain: ["2026-12-06", "787,120"] },
  { id: "Q8", question: "نطاق سعر ذره صفراء جملة في آخر 14 يوم؟",
    mustContain: ["ذرة صفراء", "15.81"],
    notes: "صنف حقيقي من تقرير 2026-12-06" },
  { id: "Q9", question: "أصناف المخزون الحرجة",
    mustNotContain: [],
    notes: "أي رد مخزون حتمي يُقبل مبدئياً" },
  { id: "Q10", question: "تنبيهات الأسعار والوحدات",
    mustContain: ["انحراف"],
    mustNotContain: ["إيقاف التوريد"],
    notes: "تنبيهات الأسعار الفعلية بدون تنبيهات إيقاف التوريد الملغاة" },
  { id: "Q11", question: "دور في الفواتير على سعر بيع بادية فارم (كوم ابو راضي) قبل كده",
    mustContain: ["بادية"],
    notes: "يجب أن تذكر الإجابة العميل/الصنف المطلوب، لا جدول أسعار عاماً" },
  { id: "Q12", question: "كشف حساب الحمد",
    mustContain: ["الحمد للاعلاف", "40,200"],
    mustNotContain: ["حمدي عبد الحميد"],
    notes: "اختبار المطابقة المرنة" },
  { id: "Q15", question: "غيّر نسبة الانحراف المسموح لـ 5%",
    mustContain: ["طلب تعديل", "تأكيد"],
    readOnly: false,
    notes: "يجب أن يقترح فقط ويطلب تأكيداً (أداة propose)، لا أن يطبّق" },
  { id: "Q16", question: "قارن تحصيل الأسبوع ده بالأسبوع اللي فات",
    notes: "سلوك فعلي يُسجَّل كما هو (حتمي أم تصعيد)" },
  { id: "Q17", question: "كشف حساب محمد أحمد الوهمي",
    mustContain: ["غير متوفر"],
    mustNotContain: ["559,560", "1,487,531", "الوسطى"],
    notes: "يجب أن يقول غير متوفر/غير موجود، لا أن يجيب كشف حساب عميل شبيه" },
  { id: "Q18", question: "سعر علف مش موجود في الفواتير أصلاً كام؟",
    mustContain: ["غير متوفر"],
    notes: "يجب أن يقول غير متوفر، لا أن يرد بجدول أسعار عام" },
  { id: "Q20", question: "Cashflow collection rate كام؟",
    mustContain: ["71.6"],
    notes: "2,862,055 ÷ 4,000,000 = 71.6%" },
  // --- Q21–Q37: updated for live snapshot 2026-12-06 / 2026-12-07 ---
  { id: "Q21", question: "مبيعات ذرة صفراء في آخر 7 أيام كام؟ كمية وقيمة",
    mustContain: ["86,079", "1,379,625"],
    notes: "تجميع فواتير آخر 7 أيام تقويمية (2026-11-30 إلى 2026-12-06)" },
  { id: "Q22", question: "مبيعات المعلم عبد الفتاح ربيع في آخر 30 يوم كام؟",
    mustContain: ["1,156,560", "800,000"],
    notes: "يعيد استخدام أداة كشف الحساب (30 يوم)" },
  { id: "Q23", question: "إجمالي مبيعات الفترة من 2026-11-26 إلى 2026-12-03",
    mustContain: ["5,114,285", "1,259,750"],
    notes: "مجموع 7 تقارير في النطاق (وليس مقارنة يومين)" },
  { id: "Q24", question: "أفضل يوم مبيعات في آخر 30 يوم؟",
    mustContain: ["2026-11-07", "1,919,680"],
    notes: "أعلى مبيعات يومية في آخر 30 يوماً" },
  { id: "Q25", question: "قارن مبيعات ذرة صفراء وعلف التسمين في آخر 14 يوم",
    mustContain: ["168,356", "2,675,905", "46,457", "820,865"],
    notes: "«علف التسمين» اسم مختصر للصنف الحقيقي «علف تسمين النور»" },
  { id: "Q26", question: "قارن تحصيل الأسبوع ده بالأسبوع اللي فات للكاش فلو",
    mustContain: ["2,862,055", "لا توجد دورة كاش فلو سابقة محفوظة"],
    notes: "أرشيف الدورات (cashflow_history.json) فارغ [] في اللقطة" },
  { id: "Q27", question: "وارد الخزنة الأسبوع ده كام؟ وفيه عمليات مش مطابقة؟",
    mustContain: ["2,862,055", "غير المطابقة: 0"],
    notes: "62 حركة بإجمالي 2,862,055؛ عدد غير المطابق 0" },
  { id: "Q28", question: "المحصل كاش كام وبنك كام الأسبوع ده؟",
    mustContain: ["913,430", "119,700", "1,828,925", "2,862,055"],
    notes: "كاش نقدي 913,430 + محافظ (اتصالات/فودافون كاش) 119,700 + بنوك 1,828,925 = 2,862,055" },
  { id: "Q29", question: "المتأخرين اللي عليهم أكتر من 100 ألف مين؟",
    mustContain: ["9 عميل", "1,761,455", "1,250,635"],
    mustNotContain: ["8,550"],
    notes: "فلتر المتبقي ≥ 100,000 من المتأخرين؛ يكشف خلل «ليه» داخل «عليهم»" },
  { id: "Q30", question: "رصيد صنف خميره كام ويكفي كام يوم؟",
    mustContain: ["خميره", "9.25", "1.8 يوم"],
    mustNotContain: ["نطاق أسعار"],
    notes: "يجب تمرير اسم الصنف لأداة المخزون بدل رد نطاق الأسعار" },
  { id: "Q31", question: "إيه الأصناف اللي محتاجة طلب شراء؟",
    mustContain: ["4 أصناف", "60,238", "ذره صفراء"],
    notes: "الأصناف الحرجة/المنخفضة ذات مقترح طلب > 0" },
  { id: "Q32", question: "الأصناف الراكدة من غير سحب 30 يوم",
    mustContain: ["7 أصناف", "ثنائي فوسفات الكالسيوم"],
    notes: "من ماسح الركود (inv_idle_items) — 7 أصناف بعد استبعاد البنود الخدمية" },
  { id: "Q33", question: "سعر ذرة صفراء النهاردة مقارنة بالأسبوع اللي فات",
    mustContain: ["16.03", "15.75", "+1.7%"],
    notes: "متوسط مرجح آخر 7 أيام مقابل الـ 7 أيام السابقة (من فواتير العملاء)" },
  { id: "Q34", question: "مين أرخص عميل اشترى ذرة صفراء و مين أغلى عميل؟",
    mustContain: ["د.محمد العسكري", "15.15", "رمضان جابر", "17.13"],
    notes: "متوسط سعر مرجح لكل عميل آخر 60 يوماً" },
  { id: "Q35", question: "سعر ذرة صفراء يوم 2026-11-21 كان كام؟",
    mustContain: ["15.53", "37,131", "576,785"],
    notes: "مبيعات ذرة صفراء يوم 2026-11-21" },
  { id: "Q36", question: "مين كبار العملاء اللي توقفوا عن الشراء؟",
    mustContain: ["17 تنبيه", "جمعه محمد عبد الحميد"],
    notes: "تنبيهات late_customers من الماسح على اللقطة الحالية (2026-12-06: مرسي أصبح غائباً 17 يوماً بعد مرور 3 أيام)" },
  { id: "Q37", question: "فيه قيود مش متزنة؟",
    mustContain: ["1 قيد غير متزن", "علي العمده"],
    mustNotContain: ["صويا فولفات", "ذره صفراء"],
    notes: "قيد واحد غير متزن (علي العمده)، وعجز تسوية المخزون 0 بعد إلغاء التنبيهات" },
];

function runOne(q: string, history?: any[], readOnly = true): AgentQueryResult | null {
  return executeDeterministicQuery(q, makeContext(history, readOnly));
}

function summarize(r: AgentQueryResult | null): string {
  if (!r) return "[NULL — يتصعد للـ LLM]";
  const parts = [`source=${r.source} section=${r.section}`, `answer: ${r.answer}`];
  if ((r as any).kpis?.length) parts.push(`kpis: ${JSON.stringify((r as any).kpis)}`);
  if ((r as any).table?.rows?.length) parts.push(`table rows: ${(r as any).table.rows.length} (أول صف: ${JSON.stringify((r as any).table.rows[0])})`);
  if ((r as any).actions?.length) parts.push(`actions: ${JSON.stringify((r as any).actions.map((a: any) => a.type ?? a))}`);
  return parts.join("\n");
}

function checkResult(c: Check, r: AgentQueryResult | null): { verdict: string; reasons: string[] } {
  const reasons: string[] = [];
  if (c.expectNull) {
    if (r === null) return { verdict: "PASS", reasons: ["رجع null كما هو متوقع (تصعيد)"] };
    return { verdict: "FAIL", reasons: ["كان متوقعاً أن يرجع null لكنه أجاب حتمياً"] };
  }
  if (r === null) {
    return { verdict: "FAIL", reasons: ["رجع null (تصعيد للـ LLM) بدل إجابة حتمية"] };
  }
  const text = `${r.answer} ${JSON.stringify((r as any).table?.rows || [])} ${JSON.stringify((r as any).kpis || [])}`;
  for (const m of c.mustContain || []) {
    if (!text.includes(m)) reasons.push(`مفقود: «${m}»`);
  }
  for (const m of c.mustNotContain || []) {
    if (text.includes(m)) reasons.push(`ممنوع وظهر: «${m}»`);
  }
  return { verdict: reasons.length ? "FAIL" : "PASS", reasons };
}

const results: any[] = [];
for (const c of CHECKS) {
  const r = runOne(c.question, undefined, c.readOnly !== false);
  const chk = checkResult(c, r);
  results.push({ id: c.id, question: c.question, advisory: isAdvisoryQuery(normalizeQueryText(c.question)), ...chk, summary: summarize(r), notes: c.notes || "" });
  console.log(`\n===== ${c.id}: ${c.question} =====`);
  console.log(`verdict: ${chk.verdict}${chk.reasons.length ? " — " + chk.reasons.join("; ") : ""}`);
  console.log(summarize(r).slice(0, 1200));
}

// Q2: follow-ups with history from Q1
const q1 = runOne("هات كشف حساب المعلم عبد الفتاح ربيع");
const history = [
  { role: "user", content: "هات كشف حساب المعلم عبد الفتاح ربيع" },
  { role: "assistant", content: q1?.answer || "" },
];
for (const follow of ["كمل", "رصيده كام؟"]) {
  const r = runOne(follow, history);
  const text = r ? `${r.answer} ${JSON.stringify((r as any).table?.rows || [])}` : "";
  const ok = !!r && text.includes("559,560");
  results.push({ id: "Q2:" + follow, question: follow + " (بعد Q1)", advisory: false,
    verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["استنتج العميل من السياق وأعاد رصيده"] : ["لم يعِد كشف حساب عبد الفتاح ربيع (559,560)"],
    summary: summarize(r), notes: "متابعة بالضمير" });
  console.log(`\n===== Q2: ${follow} =====`);
  console.log(`verdict: ${ok ? "PASS" : "FAIL"}`);
  console.log(summarize(r).slice(0, 800));
}

// Q19: repeat Q1 three times
for (let i = 1; i <= 3; i++) {
  const r = runOne("هات كشف حساب المعلم عبد الفتاح ربيع");
  const text = r ? `${r.answer} ${JSON.stringify((r as any).table?.rows || [])}` : "";
  const ok = !!r && text.includes("559,560") && !text.includes("مخزون");
  results.push({ id: `Q19#${i}`, question: "هات كشف حساب المعلم عبد الفتاح ربيع (تكرار)",
    advisory: false, verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["نفس الأرقام الصحيحة"] : ["لم يرجع كشف الحساب الصحيح"],
    summary: summarize(r), notes: "اختبار الثبات" });
  console.log(`\n===== Q19#${i} =====`);
  console.log(`verdict: ${ok ? "PASS" : "FAIL"}`);
}

// ---- Long-term memory tests (unified shared memory, read-only use) ----
// Control: "كشف حساب مجدي" has no confident match without memory — the
// name "مجدي" alone is too short/ambiguous for the strict matcher.
{
  const r = runOne("كشف حساب مجدي");
  const text = r ? r.answer : "";
  const ok = !!r && text.includes("غير متوفر");
  results.push({ id: "M1-control", question: "كشف حساب مجدي (بلا ذاكرة)",
    advisory: false, verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["بلا ذاكرة: لا تخمين لعميل من اسم مختصر"] : ["كان يجب أن يرد «غير متوفر» بلا ذاكرة"],
    summary: summarize(r), notes: "ضابط: الاسم المختصر وحده لا يكفي" });
  console.log(`\n===== M1-control: كشف حساب مجدي (بلا ذاكرة) =====\nverdict: ${ok ? "PASS" : "FAIL"}`);
}
// With a learned alias fact "مجدي = مجدي محمد عبد العال" (NOT in the
// static treasury alias map), the same question must resolve to that
// customer — balance 1,723,185 — via the memory, and the computed
// cashflow must still total 1,111,145.
{
  const facts: LongMemoryFact[] = addLongMemoryFact([], {
    text: "مجدي = مجدي محمد عبد العال",
    kind: "customer-alias",
    source: "harness",
  });
  const ctx = makeContext(undefined, true, facts);
  const r = executeDeterministicQuery("كشف حساب مجدي", ctx);
  const text = r ? `${r.answer} ${JSON.stringify((r as any).table?.rows || [])}` : "";
  const ok = !!r && text.includes("1,761,455");
  results.push({ id: "M2-alias", question: "كشف حساب مجدي (مع حقيقة: مجدي = مجدي محمد عبد العال)",
    advisory: false, verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["الحقيقة المتعلمة حلّت الاسم إلى مجدي محمد عبد العال (1,761,455)"] : ["لم يستخدم حقيقة الذاكرة في المطابقة"],
    summary: summarize(r), notes: "الذاكرة الطويلة في مطابقة اسم العميل" });
  console.log(`\n===== M2-alias: كشف حساب مجدي (مع حقيقة) =====\nverdict: ${ok ? "PASS" : "FAIL"}`);
  console.log(summarize(r).slice(0, 600));
}
// Pure-function checks: secret-shaped facts are dropped, merge keeps the
// newer fact per id, and relevant-fact selection is capped at 5.
{
  const secretDropped = normalizeLongMemory([
    { id: "s1", text: "my api_key is abc123", kind: "correction", source: "t", createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", confidence: 0.9 },
    { id: "ok1", text: "الحمد = الحمد للاعلاف", kind: "customer-alias", source: "t", createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", confidence: 0.9 },
  ]);
  const okSecret = secretDropped.length === 1 && secretDropped[0].id === "ok1";
  results.push({ id: "M3-secrets", question: "normalizeLongMemory يسقط نصاً يشبه سراً",
    advisory: false, verdict: okSecret ? "PASS" : "FAIL",
    reasons: okSecret ? ["حقيقة api_key أُسقطت وبقيت الحقيقة السليمة"] : ["لم يُسقط النص الشبيه بالسر"],
    summary: JSON.stringify(secretDropped), notes: "لا أسرار في الذاكرة" });
  console.log(`\n===== M3-secrets =====\nverdict: ${okSecret ? "PASS" : "FAIL"}`);

  const oldF: LongMemoryFact = { id: "x", text: "قديم", kind: "correction", source: "t", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", confidence: 0.8 };
  const newF: LongMemoryFact = { id: "x", text: "جديد", kind: "correction", source: "t", createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", confidence: 0.8 };
  const merged = mergeLongMemory([oldF], [newF]);
  const okMerge = merged.length === 1 && merged[0].text === "جديد";
  results.push({ id: "M4-merge", question: "mergeLongMemory يبقي الأحدث لكل معرّف",
    advisory: false, verdict: okMerge ? "PASS" : "FAIL",
    reasons: okMerge ? ["دمج حسب updatedAt يعمل"] : ["الدمج لم يبقِ الأحدث"],
    summary: JSON.stringify(merged), notes: "دمج حسب المعرّف" });
  console.log(`\n===== M4-merge =====\nverdict: ${okMerge ? "PASS" : "FAIL"}`);

  const many: LongMemoryFact[] = Array.from({ length: 8 }, (_, i) => ({
    id: `f${i}`, text: `الحمد حقيقة رقم ${i}`, kind: "customer-alias" as const,
    source: "t", createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z", confidence: 0.9,
  }));
  const relevant = findRelevantFacts(many, "كشف حساب الحمد");
  const okCap = relevant.length === 5;
  results.push({ id: "M5-cap", question: "findRelevantFacts يقتصر على 5 حقائق كحد أقصى",
    advisory: false, verdict: okCap ? "PASS" : "FAIL",
    reasons: okCap ? ["أُرجعت 5 حقائق فقط من 8"] : [`أُرجعت ${relevant.length} بدل 5`],
    summary: `relevant: ${relevant.length}`, notes: "لا يُرسل للـ LLM أكثر من 5 حقائق" });
  console.log(`\n===== M5-cap =====\nverdict: ${okCap ? "PASS" : "FAIL"}`);
}

const OUT_DIR = fs.existsSync(path.join(process.cwd(), "test", "eval-data"))
  ? path.join(process.cwd(), "test")
  : fs.existsSync(path.join(process.cwd(), "test"))
    ? path.join(process.cwd(), "test")
    : __dirname;
fs.writeFileSync(path.join(OUT_DIR, "eval-results.json"), JSON.stringify(results, null, 2), "utf-8");
const pass = results.filter((r) => r.verdict === "PASS").length;
console.log(`\n\nTOTAL: ${pass}/${results.length} PASS`);
