import type {
  AgentAction,
  AgentChatHistoryItem,
  AgentImageInput,
  AgentQueryResult,
  AgentSectionId,
  CompactContextDigest,
  LocalSecretsVault,
} from "./types";
import { getAllAgentTools, registerSectionAdapter } from "./registry";
import { wireDefaultAdapters } from "./adapters";
import { sourceAdapter } from "./adapters/source-adapter";
import {
  buildMainThreadToolContext,
  executeWorkerDeterministicQuery,
  getActiveViewContext,
  getAgentDigest,
} from "./data-hub";
import {
  isAdvisoryQuery,
  isExplicitSourceDbIntent,
  normalizeQueryText,
  shouldPreferAiReasoning,
} from "./query-engine";
import {
  extractSourceSearchParams,
  formatSourceSearchResult,
  searchSourceDb,
} from "./source-db";
import {
  getVaultStatus,
  getUnlockedVaultSync,
  hasAnyConfiguredAiKey,
  isTokenBudgetExceeded,
  tryAutoUnlockVault,
} from "./vault-crypto";
import {
  callLlmWithTools,
  callSimpleLlmPrompt,
  extractInvoicesFromImages,
  LlmClientError,
} from "./llm-client";
import {
  verifyLlmAnswerNumbers,
  type AnswerNumberSources,
} from "./answer-verify";
import { appendAgentQueryLog } from "./query-log";
import { findRelevantFacts } from "./long-memory";
import {
  reviewExtractedInvoices,
  type ReviewInvoicesOutput,
} from "./invoice-review";

export interface AskAgentOptions {
  forceAi?: boolean;
  readOnlyMode?: boolean;
  section?: AgentSectionId;
  history?: AgentChatHistoryItem[];
  vault?: LocalSecretsVault | null;
}

function buildDigestFallbackSummary(digest: CompactContextDigest): string {
  const parts: string[] = [];
  if (digest.sales) {
    parts.push(
      `المبيعات (${digest.sales.reportDate}): ${Math.round(digest.sales.totalSales).toLocaleString("en-US")} ج.م، التحصيل ${(digest.sales.collectionRate * 100).toFixed(1)}%`,
    );
  }
  if (digest.cashflow) {
    parts.push(
      `الكاش فلو: محصل ${Math.round(digest.cashflow.totalCollected).toLocaleString("en-US")} من مستهدف ${Math.round(digest.cashflow.weeklyGoal).toLocaleString("en-US")} ج.م`,
    );
  }
  if (digest.inventory) {
    parts.push(
      `المخزون: ${digest.inventory.criticalCount} حرج و${digest.inventory.lowCount} منخفض`,
    );
  }
  return parts.join(" | ");
}

function sanitizeReadOnlyActions(
  actions: AgentAction[],
  readOnlyMode?: boolean,
): AgentAction[] {
  if (!readOnlyMode) return actions;
  return actions.filter(
    (a) =>
      a.type !== "mutate_cashflow_goal" &&
      a.type !== "mutate_pricing_config" &&
      a.type !== "send_telegram",
  );
}

async function resolveUsableVault(
  explicitVault?: LocalSecretsVault | null,
): Promise<LocalSecretsVault | null> {
  if (hasAnyConfiguredAiKey(explicitVault)) return explicitVault ?? null;
  const sync = getUnlockedVaultSync();
  if (hasAnyConfiguredAiKey(sync)) return sync;
  return tryAutoUnlockVault();
}

let mainThreadSourceWired = false;

function ensureMainThreadAdapters(): void {
  wireDefaultAdapters();
  if (!mainThreadSourceWired) {
    registerSectionAdapter(sourceAdapter);
    mainThreadSourceWired = true;
  }
}

async function verifyWithSingleRetry(params: {
  draftText: string;
  sources: AnswerNumberSources;
  vault: LocalSecretsVault;
  prompt: string;
}): Promise<{ text: string; unverified: number[] }> {
  const initial = verifyLlmAnswerNumbers(params.draftText, params.sources);
  if (initial.unverified.length === 0) return initial;
  if (isTokenBudgetExceeded(params.vault.dailyTokenCap)) return initial;

  try {
    const listed = initial.unverified
      .map((n) => n.toLocaleString("en-US"))
      .join("، ");
    const retryPrompt = `راجع إجابتك التالية على سؤال المستخدم: "${params.prompt}"

المسودة السابقة:
${params.draftText}

تنبيه مراجعة: الأرقام التالية لم تظهر في نتائج الأدوات أو الملخص: (${listed}).
المطلوب: أعد صياغة الرد بالعربية المصرية المختصرة باستخدام الأرقام الحقيقية الواردة فقط في المسودة/الأدوات السابقة، وإذا كان أي رقم غير متاح استبدله بـ "البيان غير متوفر" ولا تخترع أي رقم جديد.`;
    const revised = await callSimpleLlmPrompt(retryPrompt, params.vault);
    if (revised && revised.trim()) {
      return verifyLlmAnswerNumbers(revised.trim(), params.sources);
    }
  } catch {
    // Fall back safely to initial flagged result if retry call fails
  }
  return initial;
}

async function runAiPath(
  prompt: string,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  ensureMainThreadAdapters();
  const readOnlyMode = Boolean(options.readOnlyMode);
  const digest = await getAgentDigest();
  const vault = await resolveUsableVault(options.vault);
  const vaultStatus = getVaultStatus();

  if (!vault || !hasAnyConfiguredAiKey(vault)) {
    const reason = vaultStatus.isLocked
      ? "الخزنة المحلية مقفلة برمز PIN. افتح تبويب الإعدادات لإدخال الـ PIN أو استخدم الأسئلة الرقمية المباشرة مجاناً (0 توكنز)."
      : "لم يتم حفظ مفتاح AI API محلياً بعد. أضف المفتاح في الإعدادات (أو الصقه في المحادثة) لتفعيل التحليل الاستشاري.";
    // A factual lookup (e.g. a customer statement) that reached here means
    // the deterministic engine could not answer it and no AI is available:
    // say so plainly instead of returning a generic digest summary (which
    // contains an unrelated inventory line) as if it were the answer.
    if (!isAdvisoryQuery(normalizeQueryText(prompt))) {
      return {
        answer: `${reason}\n\nلم أستطع إحضار الإجابة المطلوبة: البيانات المحلية غير متاحة أو لم يتم العثور على المطلوب، والتحليل بالذكاء الاصطناعي غير متاح حالياً.`,
        source: "fallback",
        section: options.section,
        errorCode: "NO_KEY",
      };
    }
    const summary = buildDigestFallbackSummary(digest);
    return {
      answer: summary
        ? `${reason}\n\nملخص سريع للبيانات الحالية: ${summary}`
        : reason,
      source: "fallback",
      section: options.section,
      errorCode: "NO_KEY",
    };
  }

  if (isTokenBudgetExceeded(vault.dailyTokenCap)) {
    return {
      answer:
        "تم استهلاك الحد اليومي للتوكنز المحدد في الإعدادات. يمكنك متابعة الاستعلامات المحلية الدقيقة (0 توكنز) أو رفع الحد من تبويب الإعدادات.",
      source: "fallback",
      section: options.section,
      errorCode: "BUDGET_EXCEEDED",
    };
  }

  const toolContext = await buildMainThreadToolContext({ readOnlyMode });
  const tools = getAllAgentTools({
    readOnlyOnly: readOnlyMode,
  });

  try {
    // Unified long-term memory: at most 5 facts relevant to this
    // question go to the LLM as context (never the whole store).
    const relevantFacts = findRelevantFacts(
      toolContext.longMemory,
      prompt,
    );
    const out = await callLlmWithTools({
      prompt,
      digest,
      tools,
      toolContext,
      vault,
      readOnlyMode,
      activeSection: options.section,
      history: options.history,
      ...(relevantFacts.length ? { facts: relevantFacts } : {}),
    });

    // Point 5: verify every significant number in the LLM answer against
    // the tool results/digest/history before display; run ONE budget-guarded
    // rephrase retry if unverified numbers appear, never silently deleting text.
    const verifySources: AnswerNumberSources = {
      digest,
      prompt,
      history: options.history,
      meta: out.meta,
      extraAllowedNumbers: out.toolNumbers,
      table: out.table,
      anomalies: out.anomalies,
    };
    const verified = await verifyWithSingleRetry({
      draftText: out.text,
      sources: verifySources,
      vault,
      prompt,
    });

    const actions = sanitizeReadOnlyActions(out.actions, readOnlyMode);
    if (!actions.some((a) => a.type === "copy_whatsapp")) {
      actions.push({
        type: "copy_whatsapp",
        label: "نسخ لواتساب",
        text: verified.text,
      });
    }

    return {
      answer: verified.text,
      source: "llm",
      section: options.section,
      table: out.table,
      anomalies: out.anomalies,
      citations: out.citations,
      ...(out.meta ? { meta: out.meta } : {}),
      actions,
      tokenUsage: out.tokenUsage,
      usedProvider: out.usedProvider,
      usedModel: out.usedModel,
    };
  } catch (err) {
    const norm = normalizeQueryText(prompt);
    // When forceAi (e.g. Telegram) hits an upstream AI outage/502 on a factual query,
    // gracefully answer from the 0-token deterministic engine instead of failing with HTTP 502.
    if (!shouldPreferAiReasoning(norm)) {
      const detFallback = await executeWorkerDeterministicQuery(prompt, {
        readOnlyMode,
        history: options.history,
      }).catch(() => null);
      if (detFallback) {
        return {
          ...detFallback,
          actions: detFallback.actions
            ? sanitizeReadOnlyActions(detFallback.actions, readOnlyMode)
            : undefined,
        };
      }
    }
    const classified =
      err instanceof LlmClientError
        ? err
        : new LlmClientError(
            "NETWORK",
            err instanceof Error ? err.message : String(err),
          );
    // Same rule as the no-key branch: a factual lookup must not be answered
    // with a generic digest summary containing an unrelated inventory line.
    if (!isAdvisoryQuery(norm)) {
      return {
        answer: classified.message,
        source: "fallback",
        section: options.section,
        errorCode: classified.code,
      };
    }
    const summary = buildDigestFallbackSummary(digest);
    return {
      answer: summary
        ? `${classified.message}\n\nملخص محلي متاح بدون AI: ${summary}`
        : classified.message,
      source: "fallback",
      section: options.section,
      errorCode: classified.code,
    };
  }
}

/**
 * Inner router logic:
 * 1) Attempts 0-token deterministic execution inside the Web Worker unless forceAi is set.
 * 2) Attempts 0-token direct SQLite source search (/source-db/search) for factual/historical lookups.
 * 3) Escalates advisory/why/opinion/ambiguous queries (or forceAi) to LLM with compact digest & tools.
 */
/**
 * Primary hybrid router entry point (logging wrapper, point 7):
 * records one local-only log entry per query (path, section, model, tokens,
 * latency, error) and delegates to askAgentInner. The log never leaves the
 * device and never affects the answer.
 */
export async function askAgent(
  input: string,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  const started = Date.now();
  try {
    const result = await askAgentInner(input, options);
    appendAgentQueryLog({
      question: String(input || "").slice(0, 80),
      path: String(result.source || "unknown"),
      section:
        typeof result.section === "string" ? result.section : undefined,
      model: result.usedModel,
      provider: result.usedProvider,
      tokens: result.tokenUsage?.totalTokens,
      latencyMs: Date.now() - started,
      errorCode: result.errorCode,
    });
    return result;
  } catch (err) {
    appendAgentQueryLog({
      question: String(input || "").slice(0, 80),
      path: "error",
      latencyMs: Date.now() - started,
      errorCode: err instanceof Error ? err.message.slice(0, 80) : "error",
    });
    throw err;
  }
}

async function askAgentInner(
  input: string,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  ensureMainThreadAdapters();
  const readOnlyMode = Boolean(options.readOnlyMode);
  const viewCtx = getActiveViewContext();
  const effectiveOptions: AskAgentOptions = {
    ...options,
    section: options.section ?? viewCtx.activeSection,
  };

  if (!effectiveOptions.forceAi) {
    const norm = normalizeQueryText(input);
    const preferAi = shouldPreferAiReasoning(norm);

    // Precedence: multi-domain/advisory queries go straight to AI (even if
    // isExplicitSourceDbIntent is also true, because runAiPath owns all
    // source-db SQL/search tools) and never fall back to a partial deterministic hijack.
    if (preferAi) {
      return runAiPath(input, effectiveOptions);
    }

    const deterministic = await executeWorkerDeterministicQuery(input, {
      readOnlyMode,
      history: effectiveOptions.history,
    });
    if (deterministic) {
      return {
        ...deterministic,
        actions: deterministic.actions
          ? sanitizeReadOnlyActions(deterministic.actions, readOnlyMode)
          : undefined,
      };
    }

    // 0-token SQLite source-file search ONLY when the query explicitly targets
    // historical/source Excel data (never hijack unmatched conversational lookups).
    if (!isAdvisoryQuery(norm)) {
      const toolContext = await buildMainThreadToolContext({ readOnlyMode });
      const reports = Array.isArray(toolContext.datasets?.sales)
        ? (toolContext.datasets.sales as any[])
        : [];
      const explicitSource = isExplicitSourceDbIntent(norm, reports);
      if (explicitSource) {
        const { q, date } = extractSourceSearchParams(input, toolContext);
        if (q || date) {
          try {
            const searchRes = await searchSourceDb({ q, date, limit: 50 });
            if (searchRes.ok) {
              const formatted = formatSourceSearchResult(
                searchRes,
                q || date || "بحث المصدر",
              );
              return {
                ...formatted,
                actions: formatted.actions
                  ? sanitizeReadOnlyActions(formatted.actions, readOnlyMode)
                  : undefined,
              };
            }
          } catch (err) {
            const msg =
              err instanceof Error
                ? err.message
                : "تعذر الاتصال بقاعدة الملفات المصدرية على الكمبيوتر.";
            return {
              answer: msg,
              source: "fallback",
              section: "source",
              errorCode: "NETWORK",
            };
          }
        }
      }
    }
  }

  return runAiPath(input, effectiveOptions);
}

/**
 * Escalates an existing deterministic result (or alert card) to the LLM for
 * executive interpretation, root-cause diagnosis, and concrete recommendations.
 */
export async function askAiAboutResult(
  originalQuestion: string,
  priorResult: AgentQueryResult,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  const compactPrior = {
    answer: priorResult.answer,
    section: priorResult.section,
    kpis: priorResult.kpis,
    tableTitle: priorResult.table?.title,
    tableSubtitle: priorResult.table?.subtitle,
    totalsRow: priorResult.table?.totalsRow,
    sampleRows: priorResult.table?.rows.slice(0, 30),
    anomalies: priorResult.anomalies?.slice(0, 15).map((a) => ({
      severity: a.severity,
      category: a.category,
      title: a.title,
      message: a.message,
      date: a.date,
      metricValue: a.metricValue,
      baselineValue: a.baselineValue,
    })),
  };

  const prompt = `السؤال الأصلي: ${originalQuestion || "تحليل النتيجة التالية"}

البيانات الدقيقة المستخرجة محلياً (التزم بهذه الأرقام حرفياً ولا تخترع أرقاماً أخرى):
${JSON.stringify(compactPrior)}

المطلوب: فكّر بعمق وراجع الأدلة المتاحة — وإذا احتجت لربط السبب ببيانات إضافية (مثل كشف حساب عميل، نطاق أسعار 14/60 يوماً، أو وضع الكاش فلو/المخزون) استدعِ الأداة المناسبة أولاً، ثم قدّم قراءة تنفيذية مركزة: ما السبب الجذري، ما أبرز المخاطر أو الفجوات بالأرقام، وما القرار العملي المقترح؟`;

  const res = await runAiPath(prompt, {
    ...options,
    forceAi: true,
    section: options.section ?? priorResult.section,
  });

  return {
    ...res,
    section: res.section ?? priorResult.section,
    table: res.table ?? priorResult.table,
  };
}

export interface ReviewInvoiceImagesOutput {
  result: AgentQueryResult;
  reviewMeta?: ReviewInvoicesOutput;
}

/**
 * Extracts invoice(s) from uploaded image(s), runs deterministic pricing + arithmetic
 * checks against live report data, and skips the 2nd LLM call when no caption/question
 * was provided (0 extra tokens beyond vision extraction).
 */
export async function reviewInvoiceImagesWithAgent(
  images: AgentImageInput[],
  caption?: string,
  options: AskAgentOptions = {},
): Promise<ReviewInvoiceImagesOutput> {
  ensureMainThreadAdapters();
  const readOnlyMode = options.readOnlyMode ?? true;
  const cleanCaption = String(caption || "").trim();
  const vault = await resolveUsableVault(options.vault);

  if (!vault || !hasAnyConfiguredAiKey(vault)) {
    return {
      result: {
        answer:
          "لا يوجد مفتاح AI متاح لقراءة صورة الفاتورة حالياً. تأكد من تشغيل FreeLLMAPI أو إضافة مفتاح Gemini.",
        source: "fallback",
        section: "pricing",
        errorCode: "NO_KEY",
      },
    };
  }
  if (isTokenBudgetExceeded(vault.dailyTokenCap)) {
    return {
      result: {
        answer: "تم استهلاك الحد اليومي للتوكنز المحدد في الإعدادات.",
        source: "fallback",
        section: "pricing",
        errorCode: "BUDGET_EXCEEDED",
      },
    };
  }

  try {
    const extracted = await extractInvoicesFromImages(
      images,
      cleanCaption || undefined,
      vault,
    );
    const toolContext = await buildMainThreadToolContext({ readOnlyMode });
    const reviewOut = reviewExtractedInvoices(extracted.invoices, toolContext);
    const visionTokens = extracted.tokenUsage.totalTokens;

    // Point 2: When no caption/question was sent, return deterministic review directly (0 extra tokens)
    if (!cleanCaption) {
      return {
        reviewMeta: reviewOut,
        result: {
          ...reviewOut.result,
          source: "llm",
          tokenUsage: extracted.tokenUsage,
          usedProvider: extracted.usedProvider,
          usedModel: extracted.usedModel,
          visionModel: extracted.usedModel,
          visionTokens,
        },
      };
    }

    // Caption / question present: run reasoning LLM constrained to verified audit data + read-only tools
    const digest = await getAgentDigest();
    const tools = getAllAgentTools({ readOnlyOnly: readOnlyMode });
    const relevantFacts = findRelevantFacts(toolContext.longMemory, cleanCaption);
    const auditSnapshot = {
      reviews: reviewOut.reviews.map((r) => ({
        invoiceType: r.invoiceType,
        partyName: r.partyName,
        invoiceDate: r.invoiceDate,
        invoiceNumber: r.invoiceNumber,
        tier: r.tier,
        invoiceTotalKg: r.invoiceTotalKg,
        verdict: r.verdict,
        printedTotal: r.printedTotal,
        expectedNetTotal: r.expectedNetTotal,
        discount: r.discount,
        freight: r.freight,
        tax: r.tax,
        previousBalanceOrReturn: r.previousBalanceOrReturn,
        totalStatus: r.totalStatus,
        totalNote: r.totalNote,
        unclearFields: r.unclearFields,
        lines: r.lines,
      })),
    };

    const reasoningPrompt = `سؤال المستخدم على الفاتورة المرفقة: ${cleanCaption}

نتيجة التدقيق الحتمي من محرك التقرير (التزم بهذه الأرقام حرفياً، ولا تخمّن أي حقل غير واضح):
${JSON.stringify(auditSnapshot)}

الخلاصة الحتمية المختصرة:
${reviewOut.result.answer}

التعليمات:
- أجب عن سؤال المستخدم بدقة واعرض حكم الفاتورة (الأسعار والحسابات) باختصار واضح للموبايل.
- لا تذكر كشف حساب العميل أو رصيد المخزون أو مطابقة السيستم إلا إذا طلبها سؤال المستخدم صراحة.
- إن احتجت لبيانات إضافية للإجابة عن سؤال المستخدم (مثل نطاق أسعار 14/60 يوم أو كشف عميل)، استدعِ الأداة المناسبة أولاً.`;

    const out = await callLlmWithTools({
      prompt: reasoningPrompt,
      digest,
      tools,
      toolContext,
      vault,
      readOnlyMode,
      activeSection: "pricing",
      history: options.history,
      images,
      ...(relevantFacts.length ? { facts: relevantFacts } : {}),
    });

    const verified = await verifyWithSingleRetry({
      draftText: out.text,
      sources: {
        digest,
        prompt: cleanCaption,
        history: options.history,
        meta: out.meta ?? reviewOut.result.meta,
        extraAllowedNumbers: [
          ...reviewOut.extractedNumbers,
          ...(out.toolNumbers ?? []),
        ],
        table: out.table ?? reviewOut.result.table,
        kpis: reviewOut.result.kpis,
        anomalies: out.anomalies ?? reviewOut.result.anomalies,
      },
      vault,
      prompt: cleanCaption,
    });

    const totalUsage = {
      promptTokens:
        extracted.tokenUsage.promptTokens + out.tokenUsage.promptTokens,
      completionTokens:
        extracted.tokenUsage.completionTokens + out.tokenUsage.completionTokens,
      totalTokens:
        extracted.tokenUsage.totalTokens + out.tokenUsage.totalTokens,
    };

    const combinedModel =
      out.usedModel &&
      extracted.usedModel &&
      out.usedModel !== extracted.usedModel
        ? `رؤية: ${extracted.usedModel} + تحليل: ${out.usedModel}`
        : out.usedModel || extracted.usedModel;

    const combinedMeta = out.meta ?? reviewOut.result.meta;
    return {
      reviewMeta: reviewOut,
      result: {
        answer: verified.text,
        source: "llm",
        section: "pricing",
        kpis: reviewOut.result.kpis,
        table: out.table ?? reviewOut.result.table,
        anomalies: out.anomalies ?? reviewOut.result.anomalies,
        citations: out.citations,
        ...(combinedMeta ? { meta: combinedMeta } : {}),
        actions: sanitizeReadOnlyActions(out.actions, readOnlyMode),
        tokenUsage: totalUsage,
        usedProvider: out.usedProvider ?? extracted.usedProvider,
        usedModel: combinedModel,
        visionModel: extracted.usedModel,
        visionTokens,
      },
    };
  } catch (err) {
    const classified =
      err instanceof LlmClientError
        ? err
        : new LlmClientError(
            "NETWORK",
            err instanceof Error ? err.message : String(err),
          );
    return {
      result: {
        answer: `تعذر قراءة أو مراجعة صورة الفاتورة: ${classified.message}`,
        source: "fallback",
        section: "pricing",
        errorCode: classified.code,
      },
    };
  }
}
