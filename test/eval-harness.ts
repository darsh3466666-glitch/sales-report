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
  : path.join(__dirname, "eval-data");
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
    mustContain: ["623,410", "150,000", "2026-11-30"], mustNotContain: ["مخزون"],
    notes: "حالة الخلل المُبلَّغ عنها: كان يرجع ملخص مخزون 0 توكن" },
  { id: "Q3", question: "كشف حساب د. هاني محمود يوسف (طاميه)",
    mustContain: ["1,487,531", "2026-12-05"] },
  { id: "Q4", question: "تحصيل الكاش فلو الأسبوعي كام؟",
    mustContain: ["1,111,145", "4,000,000"],
    notes: "المحصل بعد إصلاح المطابقة المرنة" },
  { id: "Q5", question: "مين العملاء المتأخرين في الكاش فلو؟",
    mustContain: ["عبد الفتاح ربيع"] },
  { id: "Q6", question: "أعلى 10 عملاء مديونية",
    mustContain: ["هاني محمود يوسف", "1,487,531"] },
  { id: "Q7", question: "ملخص اليوم",
    mustContain: ["2026-12-03"] },
  { id: "Q8", question: "نطاق سعر ذره صفراء جملة في آخر 14 يوم؟",
    mustContain: ["ذرة صفراء", "15.93"],
    notes: "صنف حقيقي من تقرير 2026-12-03؛ الإجابة تكتب الاسم بـ(ة) لا بـ(ه)" },
  { id: "Q9", question: "أصناف المخزون الحرجة",
    mustNotContain: [],
    notes: "أي رد مخزون حتمي يُقبل مبدئياً؛ يُراجَع يدوياً" },
  { id: "Q10", question: "تنبيهات الأسعار والوحدات",
    mustContain: ["انحراف"],
    mustNotContain: ["إيقاف التوريد"],
    notes: "يجب عرض تنبيهات الأسعار الفعلية (11 تنبيهاً) لا أخطاء الوحدات فقط" },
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
    notes: "يجب أن يقترح فقط ويطلب تأكيداً (أداة propose)، لا أن يطبّق ولا أن يرد بتنبيهات الأسعار" },
  { id: "Q16", question: "قارن تحصيل الأسبوع ده بالأسبوع اللي فات",
    notes: "سلوك فعلي يُسجَّل كما هو (حتمي أم تصعيد)" },
  { id: "Q17", question: "كشف حساب محمد أحمد الوهمي",
    mustNotContain: ["623,410", "1,487,531", "الوسطى"],
    notes: "يجب أن يقول غير متوفر/غير موجود، لا أن يجيب كشف حساب عميل شبيه" },
  { id: "Q18", question: "سعر علف مش موجود في الفواتير أصلاً كام؟",
    mustContain: ["غير متوفر"],
    notes: "يجب أن يقول غير متوفر، لا أن يرد بجدول أسعار عام" },
  { id: "Q20", question: "Cashflow collection rate كام؟",
    mustContain: ["27.8"],
    notes: "1,111,145 ÷ 4,000,000 = 27.8%" },
  // --- Q21–Q37: expanded coverage (2026-12-04, snapshot 2026-12-03) ---
  { id: "Q21", question: "مبيعات ذرة صفراء في آخر 7 أيام كام؟ كمية وقيمة",
    mustContain: ["102,602", "1,625,880"],
    notes: "تجميع فواتير آخر 7 أيام تقويمية (2026-11-28 إلى 2026-12-03): 53 فاتورة" },
  { id: "Q22", question: "مبيعات المعلم عبد الفتاح ربيع في آخر 30 يوم كام؟",
    mustContain: ["1,127,910", "550,000"],
    notes: "يعيد استخدام أداة كشف الحساب (30 يوم): مبيعات 1,127,910 وتحصيل 550,000" },
  { id: "Q23", question: "إجمالي مبيعات الفترة من 2026-11-26 إلى 2026-12-03",
    mustContain: ["5,114,285", "1,259,750"],
    notes: "مجموع 7 تقارير في النطاق (وليس مقارنة يومين)" },
  { id: "Q24", question: "أفضل يوم مبيعات في آخر 30 يوم؟",
    mustContain: ["2026-12-02", "1,320,850"],
    notes: "أعلى مبيعات يومية في آخر 30 يوماً" },
  { id: "Q25", question: "قارن مبيعات ذرة صفراء وعلف التسمين في آخر 14 يوم",
    mustContain: ["180,098", "2,838,685", "48,476", "854,750"],
    notes: "«علف التسمين» اسم مختصر للصنف الحقيقي «علف تسمين النور»" },
  { id: "Q26", question: "قارن تحصيل الأسبوع ده بالأسبوع اللي فات للكاش فلو",
    mustContain: ["1,111,145", "لا توجد دورة كاش فلو سابقة محفوظة"],
    notes: "أرشيف الدورات (cashflow_history.json) فارغ [] في اللقطة — يجب أن يقول ذلك صراحة بدل مقارنة يومين" },
  { id: "Q27", question: "وارد الخزنة الأسبوع ده كام؟ وفيه عمليات مش مطابقة؟",
    mustContain: ["1,111,145", "غير المطابقة: 0"],
    notes: "28 حركة بإجمالي 1,111,145؛ عدد غير المطابق من الحساب المعاد (0 بعد الإصلاح)" },
  { id: "Q28", question: "المحصل كاش كام وبنك كام الأسبوع ده؟",
    mustContain: ["334,370", "762,775", "1,111,145"],
    notes: "كاش نقدي 334,370 + محافظ 14,000 + بنوك 762,775 = 1,111,145" },
  { id: "Q29", question: "المتأخرين اللي عليهم أكتر من 100 ألف مين؟",
    mustContain: ["10 عميل", "1,450,635", "1,050,750"],
    mustNotContain: ["8,550"],
    notes: "فلتر المتبقي ≥ 100,000 من الـ 19 متأخراً؛ أحمد عيد (8,550) يجب ألا يظهر. يكشف أيضاً خلل «ليه» داخل «عليهم» الذي كان يصعّد السؤال للـ LLM" },
  { id: "Q30", question: "رصيد صنف خميره كام ويكفي كام يوم؟",
    mustContain: ["خميره", "0.5", "0.1 يوم"],
    mustNotContain: ["نطاق أسعار"],
    notes: "يجب تمرير اسم الصنف لأداة المخزون بدل رد نطاق الأسعار" },
  { id: "Q31", question: "إيه الأصناف اللي محتاجة طلب شراء؟",
    mustContain: ["8 أصناف", "86,601", "ذره صفراء"],
    notes: "الأصناف الحرجة/المنخفضة ذات مقترح طلب > 0" },
  { id: "Q32", question: "الأصناف الراكدة من غير سحب 30 يوم",
    mustContain: ["8 أصناف", "ثنائي فوسفات الكالسيوم"],
    notes: "من ماسح الركود (inv_idle_items) — 8 أصناف بعد استبعاد البنود الخدمية" },
  { id: "Q33", question: "سعر ذرة صفراء النهاردة مقارنة بالأسبوع اللي فات",
    mustContain: ["15.85", "15.65", "+1.3%"],
    notes: "متوسط مرجح آخر 7 أيام مقابل الـ 7 أيام السابقة (من فواتير العملاء)" },
  { id: "Q34", question: "مين أرخص عميل اشترى ذرة صفراء و مين أغلى عميل؟",
    mustContain: ["د.محمد العسكري", "15.15", "رمضان جابر", "17.31"],
    notes: "متوسط سعر مرجح لكل عميل آخر 60 يوماً (الأغلى كمية صغيرة 325 كجم — تُعرض مع الكمية)" },
  { id: "Q35", question: "سعر ذرة صفراء يوم 2026-11-21 كان كام؟",
    mustContain: ["15.42", "33,131", "510,785"],
    notes: "2026-11-20 ليس له تقرير، فالسؤال يستخدم 2026-11-21 (14 فاتورة). سؤال بتاريخ بلا تقرير يجب أن يرد «غير متوفر»" },
  { id: "Q36", question: "مين كبار العملاء اللي توقفوا عن الشراء؟",
    mustContain: ["19 تنبيه", "د.محمد العسكري", "حسن مصطفى حسن"],
    mustNotContain: ["مرسي (مدشه)"],
    notes: "تنبيهات late_customers من الماسح (19 عميل — القاعدة الجديدة 2026-12-05: أي عميل متأخر عن موعده الطبيعي، غياب > max(14, 2×متوسط الفترة)، من كل التاريخ بلا سقف 112 يوم؛ مرسي لم يعد يظهر لأنه غير متأخر حسب القاعدة الجديدة)" },
  { id: "Q37", question: "فيه قيود مش متزنة؟",
    // Updated 2026-12-04 (user decision): reconciliation shortage alerts
    // were removed entirely (high-deficit 2026-12-03, moderate 2026-12-04),
    // so the two shortage items must NO LONGER be mentioned.
    mustContain: ["لا توجد قيود غير متزنة"],
    mustNotContain: ["صويا فولفات", "ذره صفراء"],
    notes: "لا توجد قيود غير متزنة في فحص المعادلات (0)؛ ولا يظهر أي عجز تسوية مخزون كتنبيه بعد إلغائه" },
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
  const ok = !!r && text.includes("623,410");
  results.push({ id: "Q2:" + follow, question: follow + " (بعد Q1)", advisory: false,
    verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["استنتج العميل من السياق وأعاد رصيده"] : ["لم يعِد كشف حساب عبد الفتاح ربيع (623,410)"],
    summary: summarize(r), notes: "متابعة بالضمير" });
  console.log(`\n===== Q2: ${follow} =====`);
  console.log(`verdict: ${ok ? "PASS" : "FAIL"}`);
  console.log(summarize(r).slice(0, 800));
}

// Q19: repeat Q1 three times
for (let i = 1; i <= 3; i++) {
  const r = runOne("هات كشف حساب المعلم عبد الفتاح ربيع");
  const text = r ? `${r.answer} ${JSON.stringify((r as any).table?.rows || [])}` : "";
  const ok = !!r && text.includes("623,410") && !text.includes("مخزون");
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
  const ok = !!r && text.includes("1,723,185");
  results.push({ id: "M2-alias", question: "كشف حساب مجدي (مع حقيقة: مجدي = مجدي محمد عبد العال)",
    advisory: false, verdict: ok ? "PASS" : "FAIL",
    reasons: ok ? ["الحقيقة المتعلمة حلّت الاسم إلى مجدي محمد عبد العال (1,723,185)"] : ["لم يستخدم حقيقة الذاكرة في المطابقة"],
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
  : __dirname;
fs.writeFileSync(path.join(OUT_DIR, "eval-results.json"), JSON.stringify(results, null, 2), "utf-8");
const pass = results.filter((r) => r.verdict === "PASS").length;
console.log(`\n\nTOTAL: ${pass}/${results.length} PASS`);
