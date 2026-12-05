import type {
  AgentAction,
  AgentChatHistoryItem,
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
import { callLlmWithTools, LlmClientError } from "./llm-client";
import { verifyLlmAnswerNumbers } from "./answer-verify";
import { appendAgentQueryLog } from "./query-log";
import { findRelevantFacts } from "./long-memory";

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
    // the tool results/digest before display. Unverifiable numbers are
    // flagged with a warning line, never silently dropped. Deterministic
    // answers never pass through here.
    const verified = verifyLlmAnswerNumbers(out.text, {
      digest,
      prompt,
      table: out.table,
      kpis: out.kpis,
      anomalies: out.anomalies,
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
      actions,
      tokenUsage: out.tokenUsage,
      usedProvider: out.usedProvider,
      usedModel: out.usedModel,
    };
  } catch (err) {
    const classified =
      err instanceof LlmClientError
        ? err
        : new LlmClientError(
            "NETWORK",
            err instanceof Error ? err.message : String(err),
          );
    // Same rule as the no-key branch: a factual lookup must not be answered
    // with a generic digest summary containing an unrelated inventory line.
    if (!isAdvisoryQuery(normalizeQueryText(prompt))) {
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

    // 0-token SQLite source-file search before escalating non-advisory lookups to AI
    const norm = normalizeQueryText(input);
    if (!isAdvisoryQuery(norm)) {
      const toolContext = await buildMainThreadToolContext({ readOnlyMode });
      const reports = Array.isArray(toolContext.datasets?.sales)
        ? (toolContext.datasets.sales as any[])
        : [];
      const explicitSource = isExplicitSourceDbIntent(norm, reports);
      const { q, date } = extractSourceSearchParams(input, toolContext);

      if (q || date) {
        try {
          const searchRes = await searchSourceDb({ q, date, limit: 50 });
          if (searchRes.ok && (searchRes.rows.length > 0 || explicitSource)) {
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
          if (explicitSource) {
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
