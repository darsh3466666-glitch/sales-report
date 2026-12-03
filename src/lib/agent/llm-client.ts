import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
  type Schema,
} from "@google/genai";
import type {
  AgentAction,
  AgentAnomaly,
  AgentCitation,
  AgentErrorCode,
  AgentQueryResult,
  AgentTokenUsage,
  AgentToolContext,
  AgentToolDefinition,
  AgentToolParamProperty,
  CompactContextDigest,
  ExportTableSpec,
  LocalSecretsVault,
} from "./types";
import {
  addTokenUsage,
  DEFAULT_FREELLM_BASE_URL,
  inferProviderFromKey,
  isTokenBudgetExceeded,
  redactApiKeys,
} from "./vault-crypto";

const REQUEST_TIMEOUT_MS = 25_000;

export const ANTI_HALLUCINATION_SYSTEM_PROMPT = `أنت المساعد المالي والتشغيلي لشركة النور لتجارة وتصنيع الأعلاف.
قواعد صارمة لا تقبل الاستثناء:
1. يُمنع منعاً باتاً اختلاق أي أرقام أو حسابات ذهنية تقريبية أو تخمين بيانات غير موجودة.
2. انقل الأرقام والكميات والأسعار والتواريخ حرفياً من نتائج الأدوات (Tools) أو الملخص المرفق فقط.
3. إذا غاب البيان المطلوب عن الأدوات والملخص، اذكر صراحةً: "البيان غير متوفر".
4. التزم بالفصل التام بين عجز الخامات/الأعلاف (كجم) وعجز الشكاير/المستلزمات (قطعة)، ولا تدمجهما في رقم واحد.
5. استجب باللغة العربية التنفيذية الموجزة والواضحة، مع إبراز التوصيات العملية عند الطلب.`;

export class LlmClientError extends Error {
  readonly code: AgentErrorCode;
  readonly status?: number;

  constructor(code: AgentErrorCode, message: string, status?: number) {
    super(redactApiKeys(message));
    this.name = "LlmClientError";
    this.code = code;
    this.status = status;
  }
}

function classifyError(err: unknown, status?: number): LlmClientError {
  if (err instanceof LlmClientError) return err;
  const rawMsg = err instanceof Error ? err.message : String(err);
  const msg = rawMsg.toLowerCase();

  if (
    status === 429 ||
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("quota") ||
    msg.includes("resource_exhausted")
  ) {
    return new LlmClientError(
      "RATE_LIMIT",
      "تم تجاوز حد الطلبات (429) لمزود الذكاء الاصطناعي، يرجى المحاولة بعد قليل.",
      429,
    );
  }
  if (
    (err instanceof Error &&
      (err.name === "AbortError" || err.name === "TimeoutError")) ||
    msg.includes("timeout") ||
    msg.includes("aborted")
  ) {
    return new LlmClientError(
      "TIMEOUT",
      "انتهت مهلة الاتصال بمزود الذكاء الاصطناعي (25 ثانية).",
    );
  }
  return new LlmClientError(
    "NETWORK",
    `تعذر الاتصال بمزود الذكاء الاصطناعي: ${redactApiKeys(rawMsg)}`,
    status,
  );
}

function ensureVaultAndBudget(vault: LocalSecretsVault): void {
  if (!vault || !vault.apiKey || !vault.apiKey.trim()) {
    throw new LlmClientError(
      "NO_KEY",
      "لا يوجد مفتاح API محفوظ محلياً في الخزنة.",
    );
  }
  if (isTokenBudgetExceeded(vault.dailyTokenCap)) {
    throw new LlmClientError(
      "BUDGET_EXCEEDED",
      "تم استهلاك الحد اليومي للتوكنز المحدد في الإعدادات.",
    );
  }
}

function mapParamPropertyToGeminiSchema(prop: AgentToolParamProperty): Schema {
  const typeMap: Record<AgentToolParamProperty["type"], Type> = {
    string: Type.STRING,
    number: Type.NUMBER,
    integer: Type.INTEGER,
    boolean: Type.BOOLEAN,
    array: Type.ARRAY,
    object: Type.OBJECT,
  };
  return {
    type: typeMap[prop.type] ?? Type.STRING,
    description: prop.description,
    ...(prop.enum ? { enum: prop.enum } : {}),
    ...(prop.items
      ? { items: mapParamPropertyToGeminiSchema(prop.items) }
      : {}),
  };
}

function toGeminiDeclarations(
  tools: AgentToolDefinition[],
): FunctionDeclaration[] {
  return tools.map((t) => {
    const properties: Record<string, Schema> = {};
    for (const [key, prop] of Object.entries(t.parameters.properties || {})) {
      properties[key] = mapParamPropertyToGeminiSchema(prop);
    }
    return {
      name: t.name,
      description: t.description,
      parameters: {
        type: Type.OBJECT,
        properties,
        ...(t.parameters.required?.length
          ? { required: t.parameters.required }
          : {}),
      },
    };
  });
}

function toOpenAiTools(tools: AgentToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function summarizeToolResultForModel(
  result: AgentQueryResult,
): Record<string, unknown> {
  return {
    answer: result.answer,
    section: result.section,
    kpis: result.kpis,
    table: result.table
      ? {
          title: result.table.title,
          columns: result.table.columns.map((c) => c.header),
          rows: result.table.rows.slice(0, 25),
          totalRows: result.table.rows.length,
        }
      : undefined,
    anomaliesCount: result.anomalies?.length ?? 0,
    topAnomalies: result.anomalies?.slice(0, 12).map((a) => ({
      severity: a.severity,
      category: a.category,
      title: a.title,
      message: a.message,
    })),
    pendingConfirmationActions: result.actions
      ?.filter((a) => "requiresConfirmation" in a && a.requiresConfirmation)
      .map((a) => a.label),
  };
}

function resolveOpenAiTarget(vault: LocalSecretsVault): {
  baseUrl: string;
  model: string;
  isFreeLlm: boolean;
} {
  const inferred = inferProviderFromKey(vault.apiKey);
  const isFreeLlm =
    vault.provider === "freellmapi" || inferred?.provider === "freellmapi";
  const cleanRaw = (vault.baseUrl || "").trim().replace(/\/+$/, "");

  let baseUrl = cleanRaw;
  if (isFreeLlm) {
    if (!baseUrl || baseUrl.includes("api.openai.com")) {
      baseUrl = DEFAULT_FREELLM_BASE_URL.replace(/\/+$/, "");
    }
  } else if (!baseUrl) {
    baseUrl = (inferred?.baseUrl || "https://api.openai.com/v1").replace(
      /\/+$/,
      "",
    );
  }

  let model = (vault.model || "").trim();
  if (isFreeLlm) {
    if (!model || model === "gpt-4o-mini") model = "auto";
  } else if (!model) {
    model = inferred?.model || "gpt-4o-mini";
  }

  return { baseUrl, model, isFreeLlm };
}

async function callOpenAiChat(
  vault: LocalSecretsVault,
  messages: Array<Record<string, unknown>>,
  tools?: ReturnType<typeof toOpenAiTools>,
  allowToolFallback = true,
): Promise<{
  content: string;
  toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>;
  usage: AgentTokenUsage;
}> {
  const { baseUrl, model, isFreeLlm } = resolveOpenAiTarget(vault);
  const url = `${baseUrl}/chat/completions`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${vault.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        ...(tools && tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const classified = classifyError(err);
    if (
      isFreeLlm ||
      baseUrl.includes("localhost") ||
      baseUrl.includes("127.0.0.1")
    ) {
      throw new LlmClientError(
        classified.code,
        `تعذر الوصول إلى خادم FreeLLMAPI المحلي (${baseUrl}). تأكد من تشغيل برنامج FreeLLMAPI على هذا الجهاز، أو استخدم رابط Tunnel سحابي أو مفتاح Gemini/Groq للعمل من الموبايل.`,
      );
    }
    throw classified;
  }

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    // Some free/auto upstream backends reject OpenAI `tools` payload — retry once without tools
    if (
      allowToolFallback &&
      tools &&
      tools.length > 0 &&
      (res.status === 400 ||
        res.status === 404 ||
        res.status === 422 ||
        res.status === 501)
    ) {
      return callOpenAiChat(vault, messages, undefined, false);
    }
    throw classifyError(
      new Error(`HTTP ${res.status}: ${errBody.slice(0, 220)}`),
      res.status,
    );
  }

  const json = (await res.json()) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
  };

  const msg = json.choices?.[0]?.message;
  const toolCalls = (msg?.tool_calls || []).map((tc, idx) => {
    let parsedArgs: Record<string, unknown> = {};
    try {
      parsedArgs = tc.function?.arguments
        ? (JSON.parse(tc.function.arguments) as Record<string, unknown>)
        : {};
    } catch {
      parsedArgs = {};
    }
    return {
      id: tc.id || `tc_${idx}`,
      name: String(tc.function?.name || ""),
      args: parsedArgs,
    };
  });

  const promptTokens = Number(json.usage?.prompt_tokens) || 0;
  const completionTokens = Number(json.usage?.completion_tokens) || 0;
  const totalTokens =
    Number(json.usage?.total_tokens) || promptTokens + completionTokens;

  addTokenUsage({ promptTokens, completionTokens, totalTokens });

  return {
    content: String(msg?.content || ""),
    toolCalls,
    usage: { promptTokens, completionTokens, totalTokens },
  };
}

/**
 * Single-turn prompt helper (used by AiSummaryCard & lightweight AI explanations).
 * Uses local vault provider (Gemini via @google/genai or OpenAI-compatible /chat/completions).
 */
export async function callSimpleLlmPrompt(
  prompt: string,
  vault: LocalSecretsVault,
): Promise<string> {
  ensureVaultAndBudget(vault);

  const useOpenAiProtocol =
    vault.provider === "openai-compatible" ||
    vault.provider === "freellmapi" ||
    inferProviderFromKey(vault.apiKey)?.provider === "freellmapi";

  if (useOpenAiProtocol) {
    const out = await callOpenAiChat(vault, [
      { role: "system", content: ANTI_HALLUCINATION_SYSTEM_PROMPT },
      { role: "user", content: prompt },
    ]);
    return out.content;
  }

  const ai = new GoogleGenAI({ apiKey: vault.apiKey });
  const model = (vault.model || "").trim() || "gemini-2.5-flash";
  try {
    const response = await ai.models.generateContent({
      model,
      contents: prompt,
      config: {
        systemInstruction: ANTI_HALLUCINATION_SYSTEM_PROMPT,
        temperature: 0.2,
        abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    });
    const promptTokens = Number(response.usageMetadata?.promptTokenCount) || 0;
    const completionTokens =
      Number(response.usageMetadata?.candidatesTokenCount) || 0;
    const totalTokens =
      Number(response.usageMetadata?.totalTokenCount) ||
      promptTokens + completionTokens;
    addTokenUsage({ promptTokens, completionTokens, totalTokens });
    return response.text || "";
  } catch (err) {
    throw classifyError(err);
  }
}

export interface CallLlmWithToolsParams {
  prompt: string;
  digest: CompactContextDigest;
  tools: AgentToolDefinition[];
  toolContext: AgentToolContext;
  vault: LocalSecretsVault;
  readOnlyMode?: boolean;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface CallLlmWithToolsOutput {
  text: string;
  tokenUsage: AgentTokenUsage;
  table?: ExportTableSpec;
  anomalies?: AgentAnomaly[];
  actions: AgentAction[];
  citations: AgentCitation[];
}

/**
 * Multi-turn tool-calling LLM orchestration grounded in compact context digest
 * and deterministic section tools.
 */
export async function callLlmWithTools(
  params: CallLlmWithToolsParams,
): Promise<CallLlmWithToolsOutput> {
  const { prompt, digest, tools, toolContext, vault, readOnlyMode, history } =
    params;
  ensureVaultAndBudget(vault);

  const allowedTools = readOnlyMode
    ? tools.filter((t) => t.readOnly !== false)
    : tools;
  const toolByName = new Map(allowedTools.map((t) => [t.name, t]));

  const systemPrompt = `${ANTI_HALLUCINATION_SYSTEM_PROMPT}\n\nملخص البيانات الحية المرجعي (JSON):\n${JSON.stringify(digest)}`;

  const collectedActions: AgentAction[] = [];
  const collectedCitations: AgentCitation[] = [];
  let collectedTable: ExportTableSpec | undefined;
  let collectedAnomalies: AgentAnomaly[] | undefined;

  const totalUsage: AgentTokenUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  };

  async function executeToolCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const tool = toolByName.get(name);
    if (!tool) {
      return { error: `الأداة "${name}" غير متاحة في الوضع الحالي.` };
    }
    if (readOnlyMode && tool.readOnly === false) {
      return { error: "هذا الإجراء غير مسموح في وضع القراءة فقط." };
    }
    const res = await tool.execute(args || {}, {
      ...toolContext,
      readOnlyMode: Boolean(readOnlyMode),
    });
    if (res.table && !collectedTable) collectedTable = res.table;
    if (res.anomalies?.length) {
      collectedAnomalies = [...(collectedAnomalies ?? []), ...res.anomalies];
    }
    if (res.citations?.length) collectedCitations.push(...res.citations);
    if (res.actions?.length) {
      for (const act of res.actions) {
        if (
          readOnlyMode &&
          (act.type === "mutate_cashflow_goal" ||
            act.type === "mutate_pricing_config" ||
            act.type === "send_telegram")
        ) {
          continue;
        }
        collectedActions.push(act);
      }
    }
    return summarizeToolResultForModel(res);
  }

  const maxRounds = 4;

  const useOpenAiProtocol =
    vault.provider === "openai-compatible" ||
    vault.provider === "freellmapi" ||
    inferProviderFromKey(vault.apiKey)?.provider === "freellmapi";

  if (useOpenAiProtocol) {
    const openAiMessages: Array<Record<string, unknown>> = [
      { role: "system", content: systemPrompt },
      ...(history ?? []).slice(-6).map((h) => ({
        role: h.role,
        content: h.content,
      })),
      { role: "user", content: prompt },
    ];
    const openAiTools = toOpenAiTools(allowedTools);
    let finalText = "";

    for (let round = 0; round < maxRounds; round++) {
      if (isTokenBudgetExceeded(vault.dailyTokenCap)) {
        throw new LlmClientError(
          "BUDGET_EXCEEDED",
          "تم استهلاك الحد اليومي للتوكنز أثناء تنفيذ التحليل.",
        );
      }
      const res = await callOpenAiChat(vault, openAiMessages, openAiTools);
      totalUsage.promptTokens += res.usage.promptTokens;
      totalUsage.completionTokens += res.usage.completionTokens;
      totalUsage.totalTokens += res.usage.totalTokens;

      if (res.toolCalls.length === 0) {
        finalText = res.content;
        break;
      }

      openAiMessages.push({
        role: "assistant",
        content: res.content || null,
        tool_calls: res.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        })),
      });

      for (const tc of res.toolCalls) {
        const output = await executeToolCall(tc.name, tc.args);
        openAiMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(output),
        });
      }
    }

    return {
      text: finalText || "البيان غير متوفر.",
      tokenUsage: totalUsage,
      table: collectedTable,
      anomalies: collectedAnomalies,
      actions: collectedActions,
      citations: collectedCitations,
    };
  }

  // Gemini provider via @google/genai
  const ai = new GoogleGenAI({ apiKey: vault.apiKey });
  const model = (vault.model || "").trim() || "gemini-2.5-flash";
  const declarations = toGeminiDeclarations(allowedTools);

  const contents: Content[] = [
    ...(history ?? []).slice(-6).map((h) => ({
      role: h.role === "assistant" ? "model" : "user",
      parts: [{ text: h.content }],
    })),
    { role: "user", parts: [{ text: prompt }] },
  ];

  let finalText = "";
  for (let round = 0; round < maxRounds; round++) {
    if (isTokenBudgetExceeded(vault.dailyTokenCap)) {
      throw new LlmClientError(
        "BUDGET_EXCEEDED",
        "تم استهلاك الحد اليومي للتوكنز أثناء تنفيذ التحليل.",
      );
    }

    let response;
    try {
      response = await ai.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.2,
          abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          ...(declarations.length > 0
            ? { tools: [{ functionDeclarations: declarations }] }
            : {}),
        },
      });
    } catch (err) {
      throw classifyError(err);
    }

    const pTok = Number(response.usageMetadata?.promptTokenCount) || 0;
    const cTok = Number(response.usageMetadata?.candidatesTokenCount) || 0;
    const tTok = Number(response.usageMetadata?.totalTokenCount) || pTok + cTok;
    addTokenUsage({
      promptTokens: pTok,
      completionTokens: cTok,
      totalTokens: tTok,
    });
    totalUsage.promptTokens += pTok;
    totalUsage.completionTokens += cTok;
    totalUsage.totalTokens += tTok;

    const calls = response.functionCalls;
    if (!calls || calls.length === 0) {
      finalText = response.text || "";
      break;
    }

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    } else {
      contents.push({
        role: "model",
        parts: calls.map((fc) => ({ functionCall: fc })),
      });
    }

    const responseParts = [];
    for (const fc of calls) {
      const output = await executeToolCall(
        String(fc.name || ""),
        (fc.args as Record<string, unknown>) || {},
      );
      responseParts.push({
        functionResponse: {
          name: String(fc.name || ""),
          response: output,
          ...(fc.id ? { id: fc.id } : {}),
        },
      });
    }
    contents.push({ role: "user", parts: responseParts });
  }

  return {
    text: finalText || "البيان غير متوفر.",
    tokenUsage: totalUsage,
    table: collectedTable,
    anomalies: collectedAnomalies,
    actions: collectedActions,
    citations: collectedCitations,
  };
}

/**
 * Sends a Telegram alert using application/x-www-form-urlencoded (URLSearchParams)
 * to avoid static-SPA CORS preflight errors on GitHub Pages.
 */
export async function sendTelegramAlert(
  text: string,
  vault: LocalSecretsVault,
): Promise<{ ok: boolean; error?: string }> {
  const token = String(vault?.telegramBotToken || "").trim();
  const chatId = String(vault?.telegramChatId || "").trim();
  if (!token || !chatId) {
    return {
      ok: false,
      error:
        "يرجى إدخال رمز بوت تيليجرام (Bot Token) ومعرف المحادثة (Chat ID) أولاً.",
    };
  }

  const cleanText = String(text || "")
    .trim()
    .slice(0, 4000);
  if (!cleanText) {
    return { ok: false, error: "نص التنبيه فارغ." };
  }

  const body = new URLSearchParams({
    chat_id: chatId,
    text: cleanText,
  });

  try {
    const res = await fetch(
      `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: body.toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      const errData = await res.text().catch(() => "");
      return {
        ok: false,
        error: redactApiKeys(
          `فشل إرسال تيليجرام (${res.status}): ${errData.slice(0, 160)}`,
        ),
      };
    }
    return { ok: true };
  } catch (err) {
    const classified = classifyError(err);
    return { ok: false, error: classified.message };
  }
}
