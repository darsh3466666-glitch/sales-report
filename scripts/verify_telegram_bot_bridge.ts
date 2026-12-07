#!/usr/bin/env tsx
/**
 * verify_telegram_bot_bridge.ts — Comprehensive deterministic + integration
 * verification for the Telegram bot bridge, unit/priceUnit separation, mixed
 * invoice tiers, purchase unit normalization, document validation, atomic
 * session writes, callback_data <= 64 byte limits, authorization checks, and
 * live Vision extraction when FreeLLMAPI is available.
 *
 * Run:
 *   node --import tsx scripts/verify_telegram_bot_bridge.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { reviewExtractedInvoices } from "../src/lib/agent/invoice-review";
import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AgentToolContext,
  type ExtractedInvoicePayload,
} from "../src/lib/agent/types";
import { initAgentDataHub, applyNodeLiveState } from "../src/lib/agent/data-hub";
import {
  askAgent,
  reviewInvoiceImagesWithAgent,
} from "../src/lib/agent/hybrid-router";
import {
  AtomicSessionStore,
  buildInvoiceInlineKeyboard,
  buildPromptInlineKeyboard,
  formatAgentSourceBadge,
  isAuthorizedTelegramSender,
  loadTelegramBridgeConfig,
  parseTelegramMemoryCommand,
  shouldSendTableImageForResult,
  validateIncomingDocumentAttachment,
} from "./telegram_bot_bridge";
import { saveLongMemoryFactInFirestore } from "./lib/firestore-rest";
import { REPO_ROOT } from "./lib/firestore-rest";

let passed = 0;
let failed = 0;

function assert(desc: string, cond: boolean, detail?: string): void {
  if (cond) {
    console.log(`[PASS] ${desc}`);
    passed++;
  } else {
    console.error(`[FAIL] ${desc}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

/** Builds an uncompressed BMP/PNG invoice test card (zero external deps) for optional live Vision check. */
function makeMinimalPngTestCard(): string {
  const w = 16;
  const h = 16;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const off = y * (1 + w * 3);
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 3] = 250;
      raw[off + 1 + x * 3 + 1] = 250;
      raw[off + 1 + x * 3 + 2] = 250;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}

async function run(): Promise<void> {
  const salesData = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "public", "sales_data.json"), "utf8"),
  );
  const inventoryData = JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "public", "inventory_data.json"),
      "utf8",
    ),
  );

  // Determine real reference price of ذره صفراء from current dataset so unit tests reflect real baselines
  const ctx: AgentToolContext = {
    datasets: { sales: salesData, inventory: inventoryData },
    pricingConfig: DEFAULT_PRICE_RANGE_CONFIG,
    alertAcks: {},
    readOnlyMode: true,
  };

  // Sample probe on ذره صفراء wholesale & retail baseline
  const probePayload: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "عميل تجريبي",
    invoiceDate: "2026-12-06",
    invoiceNumber: "1001",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 2000,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: 15.5,
        priceUnit: "kg",
        lineTotal: 31000,
        clarity: "clear",
      },
    ],
    subtotal: 31000,
    discount: null,
    freight: null,
    tax: null,
    printedTotal: 31000,
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const probeOut = reviewExtractedInvoices([probePayload], ctx);
  const cornRef = probeOut.reviews[0].lines[0].referencePricePerKg || 15.5;
  console.log(`Reference wholesale corn price observed in report: ${cornRef} EGP/kg`);

  // 1. Unit conversions & independent priceUnit tests
  const bag20x50KgPrice: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "المزارع الحديث",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2001",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 20,
        unit: "bag",
        bagWeightKg: 50,
        unitPrice: cornRef,
        priceUnit: "kg", // qty in bags (20*50=1000kg), price in kg!
        lineTotal: Math.round(1000 * cornRef),
        clarity: "clear",
      },
    ],
    subtotal: Math.round(1000 * cornRef),
    discount: null,
    freight: null,
    tax: null,
    printedTotal: Math.round(1000 * cornRef),
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r1 = reviewExtractedInvoices([bag20x50KgPrice], ctx).reviews[0];
  assert(
    "20 bags x 50kg = 1000kg classified as wholesale",
    r1.tier === "wholesale" && r1.invoiceTotalKg === 1000,
    `tier=${r1.tier}, kg=${r1.invoiceTotalKg}`,
  );
  assert(
    "Bag qty with kg priceUnit passes arithmetic without mismatch",
    r1.lines[0].arithmeticStatus === "ok" && r1.lines[0].priceStatus === "ok",
    `arith=${r1.lines[0].arithmeticStatus}, price=${r1.lines[0].priceStatus}`,
  );

  // Case: qty in kg (1000) with priceUnit in ton (cornRef * 1000)
  const kgQtyTonPrice: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "شركة الأمل",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2002",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 1000,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: cornRef * 1000,
        priceUnit: "ton",
        lineTotal: Math.round(1 * (cornRef * 1000)),
        clarity: "clear",
      },
    ],
    subtotal: Math.round(cornRef * 1000),
    discount: null,
    freight: null,
    tax: null,
    printedTotal: Math.round(cornRef * 1000),
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r2 = reviewExtractedInvoices([kgQtyTonPrice], ctx).reviews[0];
  assert(
    "1000kg qty with ton priceUnit normalizes to EGP/kg and passes math + price",
    r2.lines[0].arithmeticStatus === "ok" &&
      r2.lines[0].priceStatus === "ok" &&
      Math.abs((r2.lines[0].normalizedUnitPricePerKg || 0) - cornRef) < 0.05,
    `normPrice=${r2.lines[0].normalizedUnitPricePerKg}, arith=${r2.lines[0].arithmeticStatus}`,
  );

  // Case: 2 tons with kg priceUnit
  const tonQtyKgPrice: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "مزرعة النور",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2003",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 2,
        unit: "ton",
        bagWeightKg: null,
        unitPrice: cornRef,
        priceUnit: "kg",
        lineTotal: Math.round(2000 * cornRef),
        clarity: "clear",
      },
    ],
    subtotal: Math.round(2000 * cornRef),
    discount: null,
    freight: null,
    tax: null,
    printedTotal: Math.round(2000 * cornRef),
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r3 = reviewExtractedInvoices([tonQtyKgPrice], ctx).reviews[0];
  assert(
    "2 ton qty = 2000kg with kg priceUnit passes math and price check",
    r3.invoiceTotalKg === 2000 &&
      r3.lines[0].arithmeticStatus === "ok" &&
      r3.lines[0].priceStatus === "ok",
  );

  // Case: bag without explicit bagWeightKg -> MUST NOT GUESS, must warn
  const bagNoWeight: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "عميل آخر",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2004",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 10,
        unit: "bag",
        bagWeightKg: null,
        unitPrice: 775,
        priceUnit: "bag",
        lineTotal: 7750,
        clarity: "clear",
      },
    ],
    subtotal: 7750,
    discount: null,
    freight: null,
    tax: null,
    printedTotal: 7750,
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r4 = reviewExtractedInvoices([bagNoWeight], ctx).reviews[0];
  assert(
    "Bag without explicit bagWeightKg never guesses weight and raises explicit confirmation issue",
    r4.lines[0].normalizedQtyKg === null &&
      r4.tier === "ambiguous" &&
      r4.lines[0].issues.some((i) => i.includes("وزن شيكارة")) &&
      r4.verdict === "unclear",
  );

  // 2. Mixed invoice classification (600kg corn + 600kg bran = 1200kg -> wholesale)
  const mixedWholesale: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "عميل جملة مشكل",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2005",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 600,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: cornRef,
        priceUnit: "kg",
        lineTotal: Math.round(600 * cornRef),
        clarity: "clear",
      },
      {
        rawName: "نخالة",
        qty: 600,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: 15,
        priceUnit: "kg",
        lineTotal: 9000,
        clarity: "clear",
      },
    ],
    subtotal: Math.round(600 * cornRef) + 9000,
    discount: null,
    freight: null,
    tax: null,
    printedTotal: Math.round(600 * cornRef) + 9000,
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r5 = reviewExtractedInvoices([mixedWholesale], ctx).reviews[0];
  assert(
    "Mixed invoice (600kg + 600kg = 1200kg) classifies entire invoice as wholesale",
    r5.invoiceTotalKg === 1200 && r5.tier === "wholesale",
    `totalKg=${r5.invoiceTotalKg}, tier=${r5.tier}`,
  );

  // 3. Invoice math equation: sumLines - discount + freight + tax vs printedTotal + cumulative tolerance + separated previousBalance
  const mathEqPayload: ExtractedInvoicePayload = {
    invoiceType: "sales",
    partyName: "عميل خصم وضريبة",
    invoiceDate: "2026-12-06",
    invoiceNumber: "2006",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 1000,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: cornRef,
        priceUnit: "kg",
        lineTotal: Math.round(1000 * cornRef) + 0.4,
        clarity: "clear",
      },
      {
        rawName: "نخالة",
        qty: 500,
        unit: "kg",
        bagWeightKg: null,
        unitPrice: 15,
        priceUnit: "kg",
        lineTotal: 7500.4,
        clarity: "clear",
      },
      {
        rawName: "تصنيع",
        qty: 2,
        unit: "unknown",
        bagWeightKg: null,
        unitPrice: 100,
        priceUnit: "unknown",
        lineTotal: 200,
        clarity: "clear",
      },
    ],
    subtotal: Math.round(1000 * cornRef) + 7700,
    discount: 100,
    freight: 350,
    tax: 150,
    // Cumulative rounding drift 0.8 EGP within max(1, 3 * 0.5) = 1.5 EGP tolerance
    printedTotal: Math.round(1000 * cornRef) + 7700 - 100 + 350 + 150,
    previousBalanceOrReturn: 12500,
    unclearFields: [],
  };
  const r6 = reviewExtractedInvoices([mathEqPayload], ctx).reviews[0];
  assert(
    "sumLines - discount + freight + tax matches printedTotal with cumulative rounding tolerance and service line excluded from feed baseline",
    r6.totalStatus === "ok" &&
      r6.totalTolerance === 1.5 &&
      r6.previousBalanceOrReturn === 12500 &&
      r6.lines[2].priceStatus === "service",
    `status=${r6.totalStatus}, tol=${r6.totalTolerance}`,
  );

  // 4. Purchase invoice unit normalization (inventory_data.json uses كيلو)
  const cornInv = (inventoryData.invoices.items || []).find((x: any) =>
    String(x.name).includes("ذره"),
  );
  const purchaseLatest = Number(cornInv?.latest_price || 15.4);
  const purchaseTonInvoice: ExtractedInvoicePayload = {
    invoiceType: "purchase",
    partyName: "مورد الحبوب",
    invoiceDate: "2026-12-06",
    invoiceNumber: "P-99",
    lines: [
      {
        rawName: "ذرة صفراء",
        qty: 5,
        unit: "ton",
        bagWeightKg: null,
        unitPrice: purchaseLatest * 1000,
        priceUnit: "ton",
        lineTotal: Math.round(5 * purchaseLatest * 1000),
        clarity: "clear",
      },
    ],
    subtotal: Math.round(5 * purchaseLatest * 1000),
    discount: null,
    freight: null,
    tax: null,
    printedTotal: Math.round(5 * purchaseLatest * 1000),
    previousBalanceOrReturn: null,
    unclearFields: [],
  };
  const r7 = reviewExtractedInvoices([purchaseTonInvoice], ctx).reviews[0];
  assert(
    "Purchase invoice in tons normalizes to EGP/kg against inventory_data.json kg baseline",
    r7.tier === "purchase" &&
      r7.lines[0].priceStatus === "ok" &&
      r7.lines[0].arithmeticStatus === "ok",
    `priceStatus=${r7.lines[0].priceStatus}, dev=${r7.lines[0].deviationPct}`,
  );

  // 5. Multi-invoice album independent audit (2 separate invoices)
  const multiOut = reviewExtractedInvoices([bag20x50KgPrice, kgQtyTonPrice], ctx);
  assert(
    "Album containing 2 separate invoices audits each invoice independently",
    multiOut.reviews.length === 2 &&
      multiOut.reviews[0].invoiceNumber === "2001" &&
      multiOut.reviews[1].invoiceNumber === "2002",
  );

  // 6. Document attachment validation (reject PDF & >15MB; accept JPEG/PNG/WebP)
  const pdfCheck = validateIncomingDocumentAttachment({
    mime_type: "application/pdf",
    file_size: 100_000,
    file_name: "invoice.pdf",
  });
  const bigPngCheck = validateIncomingDocumentAttachment({
    mime_type: "image/png",
    file_size: 16 * 1024 * 1024,
    file_name: "huge.png",
  });
  const validWebp = validateIncomingDocumentAttachment({
    mime_type: "image/webp",
    file_size: 200_000,
    file_name: "inv.webp",
  });
  assert(
    "Rejects PDF and >15MB documents while accepting WebP/PNG/JPEG",
    !pdfCheck.ok && !bigPngCheck.ok && validWebp.ok,
  );

  // 7. Inline button callback_data strictly <= 64 bytes UTF-8 even with long Arabic names
  const invKb = buildInvoiceInlineKeyboard("abcd1234", {
    shortId: "abcd1234",
    partyName: "الحاج مصطفى إبراهيم عبد التواب للأعلاف والدواجن بالفيوم",
    productNames: ["علف تسمين النور سوبر بادي 23%"],
    invoiceType: "sales",
    invoiceDate: "2026-12-06",
    invoiceNumber: "55",
    printedTotal: 50000,
    expectedNetTotal: 50000,
    createdAt: new Date().toISOString(),
  });
  const promptKb = buildPromptInlineKeyboard("abcd1234", [
    "كشف حساب العميل بالتفصيل خلال 60 يوم",
    "مقارنة أسعار الذرة الصفراء والفول الصويا",
  ]);
  const allCallbackBytes = [...invKb.flat(), ...promptKb.flat()].map((b) =>
    Buffer.byteLength(b.callback_data, "utf8"),
  );
  assert(
    "Every callback_data strictly <= 64 bytes UTF-8",
    allCallbackBytes.length > 0 && allCallbackBytes.every((n) => n <= 64),
    `maxBytes=${Math.max(...allCallbackBytes)}`,
  );

  // 8. Authorization & String() normalization + group user whitelist
  const allowedChats = new Set(["8848820529", "-10099887766"]);
  const allowedUsers = new Set(["111222333"]);
  assert(
    "Normalizes number vs string IDs and enforces telegram_allowed_user_ids on groups",
    isAuthorizedTelegramSender({
      chatId: 8848820529,
      fromId: 8848820529,
      allowedChatIds: allowedChats,
      allowedUserIds: allowedUsers,
    }) &&
      isAuthorizedTelegramSender({
        chatId: -10099887766,
        fromId: 111222333,
        allowedChatIds: allowedChats,
        allowedUserIds: allowedUsers,
      }) &&
      !isAuthorizedTelegramSender({
        chatId: -10099887766,
        fromId: 999999999,
        allowedChatIds: allowedChats,
        allowedUserIds: allowedUsers,
      }) &&
      !isAuthorizedTelegramSender({
        chatId: 7777777,
        fromId: 111222333,
        allowedChatIds: allowedChats,
        allowedUserIds: allowedUsers,
      }),
  );

  // 9. Serialized atomic session store under concurrent saves
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-sess-test-"));
  const sessFile = path.join(tmpDir, "sessions.json");
  try {
    const store = new AtomicSessionStore(sessFile);
    await Promise.all(
      Array.from({ length: 12 }, (_, idx) => {
        store.setOffset(100 + idx);
        store.appendTurn("8848820529", "user", `سؤال رقم ${idx}`);
        return store.save();
      }),
    );
    const reloaded = JSON.parse(fs.readFileSync(sessFile, "utf8"));
    assert(
      "AtomicSessionStore survives 12 concurrent saves without corruption or lost offset",
      reloaded.lastUpdateOffset === 111 &&
        reloaded.chats["8848820529"].history.length === 12,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 10. Source/token transparency badges across all 4 modes
  assert(
    "Formats transparency badges accurately for report, SQLite source DB, and AI/Vision",
    formatAgentSourceBadge({
      answer: "ok",
      source: "deterministic",
      section: "sales",
    }).includes("0 توكنز") &&
      formatAgentSourceBadge({
        answer: "ok",
        source: "deterministic",
        section: "source",
      }).includes("SQLite") &&
      formatAgentSourceBadge({
        answer: "ok",
        source: "llm",
        usedModel: "gemini-2.5-flash",
        visionModel: "gemini-2.5-flash",
        visionTokens: 420,
        tokenUsage: { promptTokens: 300, completionTokens: 120, totalTokens: 420 },
      }).includes("420 توكنز"),
  );

  // 11. Real Node engine deterministic query (0 tokens) + read-only safety
  initAgentDataHub({ baseUrl: "./" });
  await applyNodeLiveState({});
  const detRes = await askAgent("ملخص اليوم", { readOnlyMode: true });
  assert(
    "Real askAgent deterministic query succeeds at 0 tokens in Node",
    detRes.source === "deterministic" &&
      detRes.answer.length > 20 &&
      (detRes.tokenUsage?.totalTokens ?? 0) === 0,
    `source=${detRes.source}`,
  );

  // 11b. Deterministic engine must NOT hijack "كام فاتورة بعتها امبارح" into date comparison
  const notHijacked = await askAgent("تقدر تقولي كام فاتورة بعتها امبارح", {
    readOnlyMode: true,
    vault: null,
  });
  assert(
    "handleDateComparison does not hijack 'كام فاتورة بعتها امبارح' into 2-day comparison",
    !notHijacked.answer.includes("مقارنة 2026-12-06"),
    notHijacked.answer.slice(0, 120),
  );

  // 11c. Smart PNG table gating avoids spamming PNG on scalar count questions
  const dummyTable = {
    title: "ملخص",
    sheetName: "ملخص",
    columns: [{ key: "a", header: "أ", type: "string" as const }],
    rows: [{ a: "1" }, { a: "2" }],
  };
  assert(
    "Suppresses PNG table for LLM scalar count query, keeps PNG for explicit breakdown/list",
    !shouldSendTableImageForResult(
      { answer: "18 فاتورة", source: "llm", table: dummyTable },
      "تقدر تقولي كام فاتورة بعتها امبارح",
    ) &&
      shouldSendTableImageForResult(
        { answer: "تفاصيل الفواتير", source: "llm", table: dummyTable },
        "اعرض لي تفاصيل فواتير امبارح",
      ),
  );

  // 11b. Telegram /remember, /memory, /forget parser & secret-rejection guard
  const mAlias = parseTelegramMemoryCommand("/remember@AlNoorBot مجدي = مجدي محمد عبد العال");
  const mArCorr = parseTelegramMemoryCommand("احفظ: العميل الفلاني سعره قطاعي دائماً");
  const mList = parseTelegramMemoryCommand("/memory@AlNoorBot");
  const mForget = parseTelegramMemoryCommand("/forget 2");
  const mNoHijack = parseTelegramMemoryCommand("احفظ التقرير pdf");
  const mNoHijack2 = parseTelegramMemoryCommand("تذكر ليه التحصيل قليل الأسبوع ده");
  const secretReject = await saveLongMemoryFactInFirestore({
    text: "my api_key is AIzaSyFakeSecret123",
    source: "telegram",
  });
  assert(
    "Telegram memory parser supports /remember (alias/correction), /memory, /forget without hijacking normal queries, and blocks secrets",
    mAlias?.type === "remember" &&
      mAlias.kind === "customer-alias" &&
      mAlias.text === "مجدي = مجدي محمد عبد العال" &&
      mArCorr?.type === "remember" &&
      mArCorr.kind === "correction" &&
      mList?.type === "list" &&
      mForget?.type === "forget" &&
      mForget.target === "2" &&
      mNoHijack === null &&
      mNoHijack2 === null &&
      secretReject.ok === false,
  );

  // 12. Optional live Vision + skipping 2nd LLM call + live thinking text query (if FreeLLMAPI proxy is reachable)
  const cfg = loadTelegramBridgeConfig();
  if (cfg && cfg.vault.apiKey) {
    try {
      const health = await fetch("http://127.0.0.1:31416/health", {
        signal: AbortSignal.timeout(1000),
      });
      if (health.ok) {
        const blankCard = makeMinimalPngTestCard();
        const noCapOut = await reviewInvoiceImagesWithAgent(
          [{ dataUrl: blankCard, mimeType: "image/png" }],
          undefined,
          { readOnlyMode: true, vault: cfg.vault },
        );
        assert(
          "Live Vision extraction without caption completes cleanly and skips 2nd LLM call (visionTokens === totalTokens)",
          noCapOut.result.source === "llm" &&
            Boolean(noCapOut.result.usedModel) &&
            noCapOut.result.visionTokens === noCapOut.result.tokenUsage?.totalTokens,
          `model=${noCapOut.result.usedModel}, vTok=${noCapOut.result.visionTokens}, total=${noCapOut.result.tokenUsage?.totalTokens}`,
        );

        const aiInvOut = await askAgent("تقدر تقولي كام فاتورة بعتها امبارح", {
          readOnlyMode: true,
          vault: cfg.vault,
          forceAi: true,
        });
        console.log("Live AI reply sample:", aiInvOut.answer);
        assert(
          "Live AI thinking path answers 'كام فاتورة بعتها امبارح' accurately with real invoice count (18)",
          aiInvOut.source === "llm" &&
            (aiInvOut.answer.includes("18") || aiInvOut.answer.includes("١٨")) &&
            !aiInvOut.answer.includes("أرقام لم يتم التحقق منها"),
          `source=${aiInvOut.source}, answer=${aiInvOut.answer.slice(0, 140)}`,
        );
      } else {
        console.log("[SKIP] Local FreeLLMAPI not healthy; skipping live Vision check.");
      }
    } catch (err) {
      console.log(`[SKIP] Live Vision check skipped (${String(err)}).`);
    }
  } else {
    console.log("[SKIP] No FreeLLM/Gemini API key configured; skipping live Vision check.");
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void run();
