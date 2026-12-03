import type {
  AgentAction,
  AgentQueryResult,
  AgentSectionId,
  CompactContextDigest,
  LocalSecretsVault,
} from "./types";
import { getAllAgentTools } from "./registry";
import { wireDefaultAdapters } from "./adapters";
import {
  buildMainThreadToolContext,
  executeWorkerDeterministicQuery,
  getAgentDigest,
} from "./data-hub";
import {
  getVaultStatus,
  getUnlockedVaultSync,
  hasAnyConfiguredAiKey,
  isTokenBudgetExceeded,
  tryAutoUnlockVault,
} from "./vault-crypto";
import { callLlmWithTools, LlmClientError } from "./llm-client";

export interface AskAgentOptions {
  forceAi?: boolean;
  readOnlyMode?: boolean;
  section?: AgentSectionId;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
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

async function runAiPath(
  prompt: string,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  wireDefaultAdapters();
  const readOnlyMode = Boolean(options.readOnlyMode);
  const digest = await getAgentDigest();
  const vault = await resolveUsableVault(options.vault);
  const vaultStatus = getVaultStatus();

  if (!vault || !hasAnyConfiguredAiKey(vault)) {
    const reason = vaultStatus.isLocked
      ? "الخزنة المحلية مقفلة برمز PIN. افتح تبويب الإعدادات لإدخال الـ PIN أو استخدم الأسئلة الرقمية المباشرة مجاناً (0 توكنز)."
      : "لم يتم حفظ مفتاح AI API محلياً بعد. أضف المفتاح في الإعدادات (أو الصقه في المحادثة) لتفعيل التحليل الاستشاري.";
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
    section: options.section,
  });

  try {
    const out = await callLlmWithTools({
      prompt,
      digest,
      tools,
      toolContext,
      vault,
      readOnlyMode,
      history: options.history,
    });

    const actions = sanitizeReadOnlyActions(out.actions, readOnlyMode);
    if (!actions.some((a) => a.type === "copy_whatsapp")) {
      actions.push({
        type: "copy_whatsapp",
        label: "نسخ لواتساب",
        text: out.text,
      });
    }

    return {
      answer: out.text,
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
 * Primary hybrid router entry point:
 * 1) Attempts 0-token deterministic execution inside the Web Worker unless forceAi is set.
 * 2) Escalates advisory/why/opinion/ambiguous queries (or forceAi) to LLM with compact digest & tools.
 */
export async function askAgent(
  input: string,
  options: AskAgentOptions = {},
): Promise<AgentQueryResult> {
  wireDefaultAdapters();
  const readOnlyMode = Boolean(options.readOnlyMode);

  if (!options.forceAi) {
    const deterministic = await executeWorkerDeterministicQuery(input, {
      readOnlyMode,
    });
    if (deterministic) {
      return {
        ...deterministic,
        actions: deterministic.actions
          ? sanitizeReadOnlyActions(deterministic.actions, readOnlyMode)
          : undefined,
      };
    }
  }

  return runAiPath(input, options);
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
    sampleRows: priorResult.table?.rows.slice(0, 15),
    anomalies: priorResult.anomalies?.slice(0, 10).map((a) => ({
      severity: a.severity,
      category: a.category,
      title: a.title,
      message: a.message,
    })),
  };

  const prompt = `السؤال الأصلي: ${originalQuestion || "تحليل النتيجة التالية"}

البيانات الدقيقة المستخرجة محلياً (التزم بهذه الأرقام حرفياً ولا تخترع أرقاماً أخرى):
${JSON.stringify(compactPrior)}

المطلوب: قدّم قراءة تنفيذية موجزة: ما أبرز المخاطر أو الدلالات في هذه الأرقام، وما القرارات العملية المقترحة؟`;

  const res = await runAiPath(prompt, {
    ...options,
    section: options.section ?? priorResult.section,
  });

  return {
    ...res,
    section: res.section ?? priorResult.section,
    table: res.table ?? priorResult.table,
  };
}
