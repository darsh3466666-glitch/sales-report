#!/usr/bin/env tsx
/**
 * Verification suite for the Thinking Web Assistant & Quantity-Slip Review (V5).
 * Uses relative imports or tsx + esbuild-compatible pure imports.
 * Run:
 *   npx -y esbuild scripts/verify_thinking_agent.ts --bundle --platform=node --format=cjs --alias:@=./src --outfile=scripts/.tmp-vta.cjs; if ($LASTEXITCODE -eq 0) { node scripts/.tmp-vta.cjs }; Remove-Item scripts/.tmp-vta.cjs -ErrorAction SilentlyContinue
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { applyNodeLiveState, getAgentDigest, initAgentDataHub } from "../src/lib/agent/data-hub";
import { askAgent, reviewInvoiceImagesWithAgent } from "../src/lib/agent/hybrid-router";
import { loadTelegramBridgeConfig } from "./telegram_bot_bridge";
import { getAllAgentTools, getAgentTool } from "../src/lib/agent/registry";
import { wireDefaultAdapters } from "../src/lib/agent/adapters";
import { classifyTreasuryChannel, computeTreasuryChannelBreakdown } from "../src/lib/agent/cashflow-computed";
import { userPromptHasWriteIntent } from "../src/lib/agent/llm-client";
import { verifyLlmAnswerNumbers } from "../src/lib/agent/answer-verify";
import { executeDeterministicQuery, normalizeQueryText, shouldPreferAiReasoning } from "../src/lib/agent/query-engine";
import { reviewExtractedInvoices } from "../src/lib/agent/invoice-review";
import { DEFAULT_PRICE_RANGE_CONFIG, type AgentToolContext, type ExtractedInvoicePayload, type LocalSecretsVault } from "../src/lib/agent/types";
import { addLongMemoryFact } from "../src/lib/agent/long-memory";

let passed = 0;
let failed = 0;

function assert(label: string, cond: boolean, detail = ""): void {
  if (cond) {
    passed++;
    console.log(`[PASS] ${label}`);
  } else {
    failed++;
    console.error(`[FAIL] ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function loadJson(name: string): any {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), "public", name), "utf8"));
}

async function run(): Promise<void> {
  wireDefaultAdapters();
  const sales = loadJson("sales_data.json");
  const cashflow = loadJson("cashflow_data.json");
  const cashflowConfig = loadJson("cashflow_config.json");
  const inventory = loadJson("inventory_data.json");
  const cashflowHistory = loadJson("cashflow_history.json");

  const ctx: AgentToolContext = {
    datasets: { sales, cashflow, cashflowConfig, inventory, cashflowHistory },
    pricingConfig: DEFAULT_PRICE_RANGE_CONFIG,
    alertAcks: {},
    readOnlyMode: true,
    baseUrl: "./",
  };

  initAgentDataHub({ baseUrl: "./" });
  await applyNodeLiveState({});

  // 1. 0-token deterministic invariants via askAgent
  const rToday = await askAgent("ملخص اليوم", { readOnlyMode: true, vault: null });
  assert(
    "0-token: ملخص اليوم uses deterministic path at 0 tokens",
    rToday.source === "deterministic" &&
      (rToday.tokenUsage?.totalTokens ?? 0) === 0 &&
      rToday.answer.includes("2026-12-06"),
    `source=${rToday.source}`,
  );

  const rQ1 = await askAgent("هات كشف حساب المعلم عبد الفتاح ربيع", {
    readOnlyMode: true,
    vault: null,
  });
  assert(
    "0-token: Q1 returns عبد الفتاح ربيع live balance without inventory hijack",
    rQ1.source === "deterministic" &&
      rQ1.answer.includes("559,560") &&
      rQ1.answer.includes("2026-12-12") &&
      !rQ1.answer.includes("مخزون"),
    rQ1.answer.slice(0, 140),
  );

  const rQ12 = await askAgent("كشف حساب الحمد", { readOnlyMode: true, vault: null });
  assert(
    "0-token: Q12 resolves الحمد directly to الحمد للاعلاف",
    rQ12.source === "deterministic" &&
      rQ12.answer.includes("الحمد للاعلاف") &&
      rQ12.answer.includes("40,200") &&
      !rQ12.answer.includes("حمدي عبد الحميد"),
    rQ12.answer.slice(0, 140),
  );

  const rM1 = await askAgent("كشف حساب مجدي", { readOnlyMode: true, vault: null });
  assert(
    "0-token: M1 returns غير متوفر for bare مجدي without guessing balance",
    rM1.source === "deterministic" &&
      rM1.answer.includes("غير متوفر") &&
      !rM1.answer.includes("1,761,455"),
    rM1.answer.slice(0, 140),
  );

  const rM2 = executeDeterministicQuery("كشف حساب مجدي", {
    ...ctx,
    longMemory: addLongMemoryFact([], {
      text: "مجدي = مجدي محمد عبد العال",
      kind: "customer-alias",
      source: "verify",
    }),
  });
  assert(
    "0-token: M2 learned alias resolves مجدي -> مجدي محمد عبد العال",
    Boolean(rM2 && rM2.answer.includes("1,761,455")),
    rM2?.answer.slice(0, 140),
  );

  const rQ15 = await askAgent("غيّر نسبة الانحراف المسموح لـ 5%", {
    readOnlyMode: false,
    vault: null,
  });
  assert(
    "0-token: Q15 proposes config update requiring confirmation",
    rQ15.source === "deterministic" &&
      rQ15.answer.includes("طلب تعديل") &&
      rQ15.answer.includes("تأكيد") &&
      Boolean(rQ15.actions?.some((a) => a.type === "mutate_pricing_config" && a.requiresConfirmation)),
  );

  // 2. Write-intent guard precision ("نزل" / "خلي" context safety)
  assert(
    "Write-intent: rejects read/price queries with نزل or خلي",
    !userPromptHasWriteIntent("سعر الذرة نزل كام؟") &&
      !userPromptHasWriteIntent("نزل كشف حساب لـ 7 أيام") &&
      !userPromptHasWriteIntent("نزل تقرير لـ 2026") &&
      !userPromptHasWriteIntent("نزل الملف Excel") &&
      !userPromptHasWriteIntent("خلي بالك من العميل الفلاني"),
  );
  assert(
    "Write-intent: accepts explicit setting mutations with غير/نزل/خلي/اجعل",
    userPromptHasWriteIntent("غيّر نسبة الانحراف المسموح لـ 5%") &&
      userPromptHasWriteIntent("نزل نسبة الانحراف لـ 2%") &&
      userPromptHasWriteIntent("خلي المستهدف 5000000") &&
      userPromptHasWriteIntent("اجعل الحد الادنى للسطر 1000"),
  );

  // 3. Anti-hijack, multi-domain precedence, ambiguity & safe fallback
  const compoundQ = "هات كشف حساب عبد الفتاح ربيع وقارنه بمبيعات الذرة";
  assert(
    "Multi-domain: compound query sets shouldPreferAiReasoning and returns null in deterministic",
    shouldPreferAiReasoning(normalizeQueryText(compoundQ)) &&
      executeDeterministicQuery(compoundQ, ctx) === null,
  );

  const rCompoundNoKey = await askAgent(compoundQ, { readOnlyMode: true, vault: null });
  assert(
    "Safe fallback: compound query with vault=null returns NO_KEY without pricing hijack or inventory digest",
    rCompoundNoKey.source === "fallback" &&
      rCompoundNoKey.errorCode === "NO_KEY" &&
      !rCompoundNoKey.answer.includes("نطاق أسعار") &&
      !rCompoundNoKey.answer.includes("ملخص سريع"),
    rCompoundNoKey.answer.slice(0, 140),
  );

  const rPrecedence = await askAgent(
    "هات كشف حساب عبد الفتاح ربيع وقارنه بمبيعات الذرة في الإكسيل أول السنة",
    { readOnlyMode: true, vault: null },
  );
  assert(
    "Precedence: multi-domain + source intent escalates to AI path (NO_KEY when vault=null, never short-circuits to searchSourceDb)",
    rPrecedence.source === "fallback" && rPrecedence.errorCode === "NO_KEY",
    `${rPrecedence.source}/${rPrecedence.errorCode}`,
  );

  const rAmbiguous = await askAgent("كشف حساب محمد", {
    readOnlyMode: true,
    vault: null,
  });
  assert(
    "Ambiguity: كشف حساب محمد lists candidates instead of silently picking محمد امام",
    rAmbiguous.answer.includes("غير متوفر") &&
      Array.isArray(rAmbiguous.meta?.candidates) &&
      rAmbiguous.meta!.candidates!.length >= 2 &&
      !rAmbiguous.answer.includes("محمد امام"),
    rAmbiguous.answer.slice(0, 160),
  );

  const rQassas = await askAgent("القصاص دفع ولا لسه؟", {
    readOnlyMode: true,
    vault: null,
  });
  assert(
    "SQLite middle-gate guard: conversational lookup goes to AI path (NO_KEY when vault=null), not hijacked",
    rQassas.source === "fallback" && rQassas.errorCode === "NO_KEY",
    `${rQassas.source}/${rQassas.errorCode}`,
  );

  // 4. New & upgraded LLM tools parity, cutoff dates, wallet-first channels, unit schema
  const toolNames = getAllAgentTools({ readOnlyOnly: true }).map((t) => t.name);
  assert(
    "Registry: exposes new aggregation, channel, and inventory idle/reorder tools",
    toolNames.includes("get_sales_period_summary") &&
      toolNames.includes("get_product_sales_stats") &&
      toolNames.includes("get_cashflow_channel_breakdown") &&
      toolNames.includes("get_inventory_idle_and_reorder"),
    toolNames.join(", "),
  );

  const stmtTool = getAgentTool("get_customer_statement")!;
  const stmtDefault = await stmtTool.execute({ customerName: "عبد الفتاح ربيع" }, ctx);
  const stmtWithItems = await stmtTool.execute(
    { customerName: "عبد الفتاح ربيع", date: "2026-12-06" },
    ctx,
  );
  assert(
    "get_customer_statement: default omits productLines; date/includeItems returns productLines + cutoff sources",
    !stmtDefault.meta?.productLines &&
      Array.isArray(stmtWithItems.meta?.productLines) &&
      stmtWithItems.meta!.productLines!.length > 0 &&
      stmtWithItems.meta?.sources?.some((s) => s.source === "sales" && s.asOfDate === "2026-12-06") === true &&
      stmtWithItems.meta?.sources?.some((s) => s.source === "cashflow" && s.asOfDate === "2026-12-07") === true,
  );

  const stmtJuneRange = await stmtTool.execute(
    { customerName: "مزرعة الخيرات", fromDate: "2026-06-01", toDate: "2026-12-06" },
    ctx,
  );
  const detJuneOut = await askAgent(
    "بقولك عايز اعرف مزرعة الخيرات اخد كام فاتورة من شهر6 الي فات لحد اليوم وقمتهم كام ودفع كام خلال الفترة دي وحسابه سعتها كان كام",
    { readOnlyMode: true },
  );
  assert(
    "get_customer_statement + query-engine: covers full June->Dec range with invoice count (68) and opening balance (560,942)",
    stmtJuneRange.answer.includes("68 فاتورة") &&
      stmtJuneRange.answer.includes("560,942") &&
      detJuneOut.source === "deterministic" &&
      detJuneOut.answer.includes("68 فاتورة") &&
      detJuneOut.answer.includes("6,339,961") &&
      detJuneOut.answer.includes("5,460,000"),
    detJuneOut.answer.slice(0, 180),
  );

  const stmtAmbig = await stmtTool.execute({ customerName: "محمد" }, ctx);
  assert(
    "get_customer_statement tool: returns candidate list for محمد",
    Array.isArray(stmtAmbig.meta?.candidates) && stmtAmbig.meta!.candidates!.length >= 2,
  );

  const periodTool = getAgentTool("get_sales_period_summary")!;
  const rangeRes = await periodTool.execute(
    { mode: "range", fromDate: "2026-11-26", toDate: "2026-12-03" },
    ctx,
  );
  assert(
    "get_sales_period_summary: exact range totals match 5,114,285",
    rangeRes.answer.includes("5,114,285") &&
      rangeRes.meta?.sources?.[0]?.asOfDate === "2026-12-06",
  );

  const prodTool = getAgentTool("get_product_sales_stats")!;
  const cmpRes = await prodTool.execute(
    { mode: "compare_products", productName: "ذرة صفراء", secondProductName: "علف التسمين", days: 14 },
    ctx,
  );
  assert(
    "get_product_sales_stats: compares ذرة صفراء and علف تسمين النور",
    cmpRes.answer.includes("168,356") && cmpRes.answer.includes("46,457"),
    cmpRes.answer.slice(0, 140),
  );

  assert(
    "Channel classifier: wallet precedes cash for اتصالات كاش and فودافون كاش",
    classifyTreasuryChannel("اتصالات كاش") === "wallet" &&
      classifyTreasuryChannel("فودافون كاش") === "wallet" &&
      classifyTreasuryChannel("فودا") === "wallet" &&
      classifyTreasuryChannel("انستا باي") === "wallet" &&
      classifyTreasuryChannel("ب مصر") === "bank" &&
      classifyTreasuryChannel("كاش") === "cash" &&
      classifyTreasuryChannel("تحصيل غير مصنف") === "other",
  );

  const chanTool = getAgentTool("get_cashflow_channel_breakdown")!;
  const chanRes = await chanTool.execute({ mode: "all" }, ctx);
  const ct = chanRes.meta?.channelTotals;
  assert(
    "get_cashflow_channel_breakdown: cash + wallet + bank + other === total (100%)",
    Boolean(
      ct &&
        ct.cash > 0 &&
        ct.wallet >= 119700 &&
        ct.bank > 0 &&
        ct.other >= 0 &&
        ct.cash + ct.wallet + ct.bank + ct.other === ct.total &&
        ct.total > 0,
    ),
    JSON.stringify(ct),
  );
  const synChan = computeTreasuryChannelBreakdown([
    { type: "اتصالات كاش", amount: 100 },
    { type: "فودافون كاش", amount: 200 },
    { type: "الاهلي", amount: 300 },
    { type: "كاش", amount: 400 },
    { type: "بند غريب", amount: 50 },
  ]);
  assert(
    "Channel breakdown: exhaustive sum across all 4 buckets including other",
    synChan.wallet === 300 && synChan.bank === 300 && synChan.cash === 400 && synChan.other === 50 && synChan.total === 1050,
  );

  const invIdleTool = getAgentTool("get_inventory_idle_and_reorder")!;
  const invIdleRes = await invIdleTool.execute({ mode: "all" }, ctx);
  const ut = invIdleRes.meta?.unitTotals;
  assert(
    "get_inventory_idle_and_reorder: strictly separates feedKg and piecesOrBags in meta.unitTotals",
    Boolean(ut && ut.feedKg.count > 0 && ut.piecesOrBags.count > 0 && ut.piecesOrBags.totalQtyPieces === 7800),
    JSON.stringify(ut),
  );

  // 5. Digest budget & live fields check
  const digest = await getAgentDigest();
  const digestJsonLen = JSON.stringify(digest).length;
  console.log(`Digest JSON length: ${digestJsonLen} chars`);
  assert(
    "Digest: compact size <= 4500 chars with live topDebtors, topOverdue <= 5, and channels",
    digestJsonLen <= 4500 &&
      Boolean(digest.sales?.topDebtors?.length) &&
      digest.sales?.topDebtorsSource === "cashflow" &&
      (digest.cashflow?.topOverdue?.length ?? 0) <= 5 &&
      digest.cashflow?.walletAmount === 119700,
    `len=${digestJsonLen}`,
  );

  // 6. Quantity slip (اذن تصنيع) deterministic matching + mixed-unit + multi-invoice safety
  const undatedSlip: ExtractedInvoicePayload = {
    documentKind: "quantity_slip",
    invoiceType: "sales",
    partyName: "مزرعة الخيرات",
    invoiceDate: null,
    invoiceNumber: null,
    lines: [
      {
        rawName: "ردة",
        qty: 2,
        unit: "ton",
        bagWeightKg: null,
        unitPrice: null,
        priceUnit: "unknown",
        lineTotal: null,
        clarity: "clear",
      },
    ],
    subtotal: null,
    discount: null,
    freight: null,
    tax: null,
    printedTotal: null,
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const slipOut = reviewExtractedInvoices([undatedSlip], ctx);
  assert(
    "Quantity slip: undated slip matches 2026-12-06 نخالة (2000 kg) with 0 price-missing errors",
    slipOut.slipMatch?.targetDate === "2026-12-06" &&
      slipOut.slipMatch?.matchedCustomer === "مزرعه الخيرات" &&
      slipOut.slipMatch?.allLinesResolvedKg === true &&
      slipOut.slipMatch?.slipTotalKg === 2000 &&
      slipOut.reviews[0].verdict === "ok" &&
      !slipOut.result.answer.includes("سعر الوحدة غير واضح"),
    slipOut.result.answer,
  );

  const mixedSlip: ExtractedInvoicePayload = {
    documentKind: "quantity_slip",
    invoiceType: "sales",
    partyName: "مزرعة الخيرات",
    invoiceDate: "2026-12-06",
    invoiceNumber: null,
    lines: [
      {
        rawName: "نخاله",
        qty: 1500,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: null,
        priceUnit: "unknown",
        lineTotal: null,
        clarity: "clear",
      },
      {
        rawName: "علف تسمين",
        qty: 10,
        unit: "bag",
        bagWeightKg: null,
        unitPrice: null,
        priceUnit: "unknown",
        lineTotal: null,
        clarity: "clear",
      },
    ],
    subtotal: null,
    discount: null,
    freight: null,
    tax: null,
    printedTotal: null,
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const mixedOut = reviewExtractedInvoices([mixedSlip], ctx);
  assert(
    "Quantity slip: mixed kg + unresolved bag blocks partial total-kg variance and flags bag line",
    mixedOut.slipMatch?.allLinesResolvedKg === false &&
      mixedOut.slipMatch?.unresolvedBagLines === 1 &&
      mixedOut.result.answer.includes("بدون وزن مطبوع"),
    mixedOut.result.answer,
  );

  // Multi-invoice same-day notice directly in deterministic text
  const multiInvSales = JSON.parse(JSON.stringify(sales));
  multiInvSales[0].invoices.push({
    ...multiInvSales[0].invoices[0],
    invoice_no: "M4665",
  });
  const multiOut = reviewExtractedInvoices([undatedSlip], {
    ...ctx,
    datasets: { ...ctx.datasets, sales: multiInvSales },
  });
  assert(
    "Quantity slip: surfaces sameDayInvoiceCount > 1 directly in deterministic answer",
    multiOut.slipMatch?.sameDayInvoiceCount === 2 &&
      multiOut.result.answer.includes("2 فواتير"),
    multiOut.result.answer,
  );

  // 7. Bounded answer-verify.ts (exact history, same-record a*b/a/b, no global blowup)
  const vHistoryOk = verifyLlmAnswerNumbers("الرصيد من السياق 559,560 ج.م.", {
    history: [{ role: "assistant", content: "رصيد العميل 559,560 ج.م" }],
    digest: { sales: { totalSales: 1000, invoiceCount: 2 } },
  });
  const vHistoryNoCombinatorial = verifyLlmAnswerNumbers(
    "الرقم المختلق 1,119,120 ج.م.",
    {
      history: [{ role: "assistant", content: "رصيد العميل 559,560 ج.م" }],
      digest: { sales: { totalSales: 1000, invoiceCount: 2 } },
    },
  );
  const vSameRow = verifyLlmAnswerNumbers("الإجمالي 3,000 ج.م والمتوسط 15 ج.م.", {
    table: { rows: [{ qty: 200, unitPrice: 15 }] },
  });
  const vCrossRow = verifyLlmAnswerNumbers("ناتج ضرب صفين 6,000 ج.م.", {
    table: { rows: [{ qty: 200, unitPrice: 15 }, { qty: 30, unitPrice: 17 }] },
  });
  assert(
    "answer-verify: allows exact history & same-record product, rejects history combinatorics & cross-row products",
    vHistoryOk.unverified.length === 0 &&
      vHistoryNoCombinatorial.unverified.includes(1119120) &&
      vSameRow.unverified.length === 0 &&
      vCrossRow.unverified.includes(6000),
    `crossRow=${JSON.stringify(vCrossRow.unverified)}, histComb=${JSON.stringify(vHistoryNoCombinatorial.unverified)}`,
  );

  // 8. End-to-end mocked OpenAI-compatible server test for runAiPath + single verification retry
  let mockTurn = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      mockTurn++;
      res.writeHead(200, { "Content-Type": "application/json" });
      if (mockTurn === 1) {
        // Return a hallucinated number 987654 on first pass to trigger retry
        res.end(
          JSON.stringify({
            model: "mock-model",
            choices: [{ message: { content: "تحليل المبيعات: المبلغ المتوقع 987,654 ج.م." } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
      } else {
        // On retry, return verified digest figure
        res.end(
          JSON.stringify({
            model: "mock-model",
            choices: [{ message: { content: "تحليل المبيعات: المبيعات 787,120 ج.م والتحصيل 43.5%." } }],
            usage: { prompt_tokens: 80, completion_tokens: 18, total_tokens: 98 },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const mockVault: LocalSecretsVault = {
    provider: "openai-compatible",
    apiKey: "sk-test-mock-1234567890abcdef",
    model: "mock-model",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    telegramBotToken: "",
    telegramChatId: "",
    telegramManagementChatId: "",
    dailyTokenCap: 100_000,
  };
  try {
    const aiOut = await askAgent("ليه المبيعات متغيرة؟", {
      readOnlyMode: true,
      vault: mockVault,
    });
    assert(
      "runAiPath + single verification retry: repairs unverified figure in 1 retry without warning banner",
      mockTurn === 2 &&
        aiOut.source === "llm" &&
        aiOut.answer.includes("787,120") &&
        !aiOut.answer.includes("تنبيه تحقق"),
      `turns=${mockTurn}, answer=${aiOut.answer}`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 8b. HTTP 502 context_too_large/provider_bad_request compact retry + forceAi deterministic fallback
  let retry502Calls = 0;
  const server502 = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      retry502Calls++;
      const parsed = JSON.parse(body || "{}") as {
        messages?: Array<{ content?: string }>;
        reasoning_effort?: string;
      };
      if (retry502Calls === 1) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message:
                "All 2 routed attempt(s) failed with upstream provider errors (provider_bad_request x1, context_too_large x1)",
            },
          }),
        );
        return;
      }
      if ((parsed.messages?.length ?? 0) <= 3 && !parsed.reasoning_effort) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            model: "mock-model",
            choices: [{ message: { content: "المبيعات اليوم 787,120 ج.م." } }],
            usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
          }),
        );
      } else {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "still too large" } }));
      }
    });
  });
  await new Promise<void>((resolve) => server502.listen(0, "127.0.0.1", resolve));
  const port502 = (server502.address() as { port: number }).port;
  const vault502: LocalSecretsVault = {
    ...mockVault,
    baseUrl: `http://127.0.0.1:${port502}/v1`,
  };
  try {
    const recovered = await askAgent("ليه المبيعات متغيرة؟", {
      readOnlyMode: true,
      vault: vault502,
      history: [
        { role: "user", content: "سؤال قديم 1" },
        { role: "assistant", content: "جواب قديم 1" },
        { role: "user", content: "سؤال قديم 2" },
        { role: "assistant", content: "جواب قديم 2" },
      ],
    });
    assert(
      "HTTP 502 context_too_large + provider_bad_request: compacts history, drops reasoning_effort, and recovers",
      retry502Calls === 2 &&
        recovered.source === "llm" &&
        recovered.answer.includes("787,120"),
      `calls=${retry502Calls}, src=${recovered.source}, ans=${recovered.answer}`,
    );

    const closedVault: LocalSecretsVault = {
      ...mockVault,
      baseUrl: "http://127.0.0.1:1/v1",
    };
    const detFallbackOut = await askAgent("ملخص اليوم", {
      readOnlyMode: true,
      forceAi: true,
      vault: closedVault,
    });
    assert(
      "forceAi outage fallback: returns 0-token deterministic answer for factual query when AI is unreachable",
      detFallbackOut.source === "deterministic" &&
        detFallbackOut.answer.includes("787,120"),
      `src=${detFallbackOut.source}, ans=${detFallbackOut.answer}`,
    );
  } finally {
    await new Promise<void>((resolve) => server502.close(() => resolve()));
  }

  // 9. Optional live FreeLLMAPI conversational checks (same web-drawer hybrid path, no forceAi)
  const tgCfg = loadTelegramBridgeConfig();
  let freellmHealthy = false;
  try {
    const hRes = await fetch("http://127.0.0.1:31416/health", {
      signal: AbortSignal.timeout(2000),
    });
    freellmHealthy = hRes.ok;
  } catch {
    freellmHealthy = false;
  }
  if (freellmHealthy && tgCfg?.vault?.apiKey) {
    console.log("\n[Live FreeLLMAPI checks active on http://127.0.0.1:31416]");
    const liveVault = tgCfg.vault;

    const l1 = await askAgent("ليه التحصيل قليل الأسبوع ده؟", {
      readOnlyMode: true,
      vault: liveVault,
    });
    assert(
      "Live LLM [advisory why-collection-low]: routes to LLM, no markdown table, non-empty",
      l1.source === "llm" &&
        l1.answer.trim().length > 20 &&
        !l1.answer.includes("|---"),
      `source=${l1.source}, len=${l1.answer.length}, ans=${l1.answer.slice(0, 120)}`,
    );

    const l2 = await askAgent("أعمل إيه مع العملاء المتأخرين؟", {
      readOnlyMode: true,
      vault: liveVault,
    });
    assert(
      "Live LLM [advisory overdue action]: routes to LLM without markdown table",
      l2.source === "llm" &&
        l2.answer.trim().length > 20 &&
        !l2.answer.includes("|---"),
      `source=${l2.source}, ans=${l2.answer.slice(0, 120)}`,
    );

    const l3 = await askAgent(
      "هات كشف حساب عبد الفتاح ربيع وقارنه بمبيعات الذرة في آخر 7 أيام",
      { readOnlyMode: true, vault: liveVault },
    );
    assert(
      "Live LLM [multi-tool customer + product 7d]: routes to LLM and cites real data",
      l3.source === "llm" &&
        (l3.answer.includes("559,560") || l3.answer.includes("عبد الفتاح")) &&
        !l3.answer.includes("|---"),
      `source=${l3.source}, ans=${l3.answer.slice(0, 140)}`,
    );

    const turn1 = await askAgent("كشف حساب المعلم عبد الفتاح ربيع", {
      readOnlyMode: true,
      vault: liveVault,
    });
    const turn2 = await askAgent("رصيده كام؟", {
      readOnlyMode: true,
      vault: liveVault,
      history: [
        { role: "user", content: "كشف حساب المعلم عبد الفتاح ربيع" },
        { role: "assistant", content: turn1.answer },
      ],
    });
    assert(
      "Live multi-turn follow-up ('كشف حساب المعلم عبد الفتاح ربيع' -> 'رصيده كام؟'): retains customer balance",
      turn2.answer.includes("559,560") || turn2.answer.includes("559560"),
      `t1=${turn1.source}, t2=${turn2.source}, ans=${turn2.answer.slice(0, 140)}`,
    );

    const unknownOut = await askAgent("كشف حساب محمد أحمد الوهمي", {
      readOnlyMode: true,
      vault: liveVault,
    });
    assert(
      "Live anti-hallucination (non-existent customer 'محمد أحمد الوهمي'): refuses without inventing balance",
      /غير متوفر|لا يوجد|مفيش|لم يتم العثور|لم أجد|غير موجود/.test(
        unknownOut.answer,
      ),
      `source=${unknownOut.source}, ans=${unknownOut.answer.slice(0, 140)}`,
    );
  } else {
    console.log(
      "[SKIP] Section 9 live FreeLLMAPI checks skipped (proxy offline or missing telegram config).",
    );
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void run();
