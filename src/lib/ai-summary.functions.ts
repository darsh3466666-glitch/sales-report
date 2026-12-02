import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import {
  getUnlockedVaultSync,
  tryAutoUnlockVault,
} from "@/lib/agent/vault-crypto";
import { callSimpleLlmPrompt } from "@/lib/agent/llm-client";

function getFreeLLMConfig() {
  const procEnv = typeof process !== "undefined" ? process.env : undefined;
  const storage = typeof window !== "undefined" ? window.localStorage : undefined;
  const baseUrl =
    storage?.getItem("freellm_base_url") ||
    import.meta.env.VITE_FREELLM_BASE_URL ||
    procEnv?.FREELLM_BASE_URL ||
    "http://localhost:3001/v1";
  const apiKey =
    storage?.getItem("freellm_api_key") ||
    import.meta.env.VITE_FREELLM_API_KEY ||
    procEnv?.FREELLM_API_KEY;
  return { baseUrl, apiKey };
}

// FreeLLMAPI — الموجّه المحلي الموحد (يجمع Gemini + Groq + Cerebras + غيرهم مجاناً)
async function tryFreeLLM(prompt: string): Promise<string | null> {
  const { baseUrl, apiKey } = getFreeLLMConfig();
  if (!apiKey) return null;
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "auto",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return null;
    const json = await res.json() as { choices?: { message?: { content?: string } }[] };
    return json.choices?.[0]?.message?.content ?? null;
  } catch {
    return null;
  }
}

export const generateAiSummary = createServerFn({ method: "POST" })
  .inputValidator((d: unknown) =>
    z
      .object({
        reportId: z.string(),
        stats: z.object({
          report_date: z.string(),
          total_sales: z.number(),
          total_collected: z.number(),
          collection_rate: z.number(),
          total_receivables: z.number(),
          total_qty: z.number(),
          feed_qty: z.number(),
          raw_material_qty: z.number(),
          customer_count: z.number(),
          invoice_count: z.number(),
          average_invoice: z.number(),
        }),
        yesterday: z.any().optional(),
        lastWeek: z.any().optional(),
        lastMonth: z.any().optional(),
        customers: z.any().optional(),
      })
      .parse(d),
  )
  .handler(async ({ data }) => {
    const report = data.stats;
    const yesterday = data.yesterday;
    const lastWeek = data.lastWeek;
    const lastMonth = data.lastMonth;
    const customers = data.customers || [];

    const prompt = `أنت محلل مالي تنفيذي خبير في شركة تصنيع وتوزيع الأعلاف. قم بتحليل البيانات التالية وقدم تقريراً تنفيذياً موجزاً باللغة العربية.

بيانات اليوم (${report.report_date}):
- إجمالي المبيعات: ${report.total_sales.toLocaleString()} ج.م
- إجمالي التحصيل: ${report.total_collected.toLocaleString()} ج.م
- نسبة التحصيل: ${(report.collection_rate * 100).toFixed(1)}%
- إجمالي الذمم: ${report.total_receivables.toLocaleString()} ج.م
- إجمالي الكميات: ${report.total_qty} كيلو (علف: ${report.feed_qty}، خامات: ${report.raw_material_qty})
- عدد العملاء: ${report.customer_count}
- عدد الفواتير: ${report.invoice_count}
- متوسط الفاتورة: ${report.average_invoice.toLocaleString()} ج.م

${yesterday ? `أمس: مبيعات ${yesterday.total_sales.toLocaleString()}، تحصيل ${yesterday.total_collected.toLocaleString()}` : ""}
${lastWeek ? `نفس اليوم الأسبوع الماضي: مبيعات ${lastWeek.total_sales.toLocaleString()}، تحصيل ${lastWeek.total_collected.toLocaleString()}` : ""}
${lastMonth ? `الشهر الماضي: مبيعات ${lastMonth.total_sales.toLocaleString()}، تحصيل ${lastMonth.total_collected.toLocaleString()}` : ""}

أكبر 10 عملاء بالمبيعات:
${customers
  .slice(0, 10)
  .map(
    (c: any) =>
      `- ${c.customer_name}: مبيعات ${c.sales_amount.toLocaleString()}، تحصيل ${c.collected_amount.toLocaleString()}، نسبة ${(c.collection_ratio * 100).toFixed(0)}%`,
  )
  .join("\n")}

أعد الإجابة بصيغة JSON صالحة فقط بدون أي نص آخر بهذا الشكل:
{
  "executiveSummary": "ملخص تنفيذي في 2-3 جمل",
  "risks": ["مخاطرة 1", "مخاطرة 2"],
  "opportunities": ["فرصة 1", "فرصة 2"],
  "recommendations": ["توصية 1", "توصية 2", "توصية 3"],
  "collectionInsights": "تحليل التحصيل في جملتين",
  "salesInsights": "تحليل المبيعات في جملتين"
}`;

    let text = "";

    // 1. الخزنة المحلية المشفرة (Local Vault API Key)
    try {
      const vault = getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
      if (vault && vault.apiKey) {
        const rawRes: unknown = await callSimpleLlmPrompt(prompt, vault);
        const vaultText =
          typeof rawRes === "string"
            ? rawRes
            : rawRes &&
                typeof rawRes === "object" &&
                "text" in rawRes &&
                typeof (rawRes as { text?: unknown }).text === "string"
              ? (rawRes as { text: string }).text
              : "";
        if (vaultText && vaultText.trim()) {
          text = vaultText;
        }
      }
    } catch (err) {
      console.warn("Vault LLM summary fallback:", err);
    }

    // 2. FreeLLMAPI — الموجّه المحلي المجاني (Gemini + Groq + Cerebras + ...)
    if (!text) {
      const freeLLMText = await tryFreeLLM(prompt);
      if (freeLLMText) {
        text = freeLLMText;
        console.log("Generated summary via FreeLLMAPI (local router)");
      }
    }

    // Fallback نهائي — ملخص حسابي بدون AI لو FreeLLMAPI مش شغّال
    if (!text) {
      console.warn(
        "AI generation failed or quota exceeded, using heuristic financial summary fallback.",
      );
      const topCustomer = customers
        .slice()
        .sort(
          (a: any, b: any) => (b.sales_amount || 0) - (a.sales_amount || 0),
        )[0];
      const collPct = (report.collection_rate * 100).toFixed(1);
      return {
        executiveSummary: `بلغت مبيعات اليوم ${report.total_sales.toLocaleString()} ج.م بكمية إجمالية قدرها ${report.total_qty.toLocaleString()} كجم بنسبة تحصيل ${collPct}% ومتحصلات نقدية بلغت ${report.total_collected.toLocaleString()} ج.م، مع بلوغ إجمالي رصيد المديونية ${report.total_receivables.toLocaleString()} ج.م.`,
        risks: [
          report.collection_rate < 0.2
            ? `نسبة التحصيل منخفضة (${collPct}%) وتحتاج لمتابعة فورية للمتحصلات`
            : `متابعة تحصيل الآجل للعملاء ذوي المديونيات المرتفعة`,
          topCustomer
            ? `تركيز نسبي في مبيعات العميل (${topCustomer.customer_name}) بإجمالي ${topCustomer.sales_amount?.toLocaleString()} ج.م`
            : `تذبذب كميات السحب اليومية`,
        ],
        opportunities: [
          `تنشيط تحصيل مستحقات العملاء ذوي الرصيد السابق`,
          `زيادة معدلات دوران أصناف الأعلاف ذات السحب العالي (${report.feed_qty.toLocaleString()} كجم)`,
        ],
        recommendations: [
          `ربط تسليم طلبيات الغد بنسب تحصيل لا تقل عن 50% للعملاء ذوي المديونية المرتفعة`,
          `متابعة مبيعات الخامات والأعلاف ومقارنتها بتكلفة المخزون المتبقي`,
          `تحديث أذون الصرف وسندات القبض يومياً لضبط أرصدة العملاء بدقة`,
        ],
        collectionInsights: `تم تحصيل مبلغ ${report.total_collected.toLocaleString()} ج.م بنسبة بلغت ${collPct}% من مبيعات اليوم.`,
        salesInsights: `بلغ إجمالي المبيعات ${report.total_sales.toLocaleString()} ج.م موزعة على ${report.invoice_count} فاتورة بمتوسط ${report.average_invoice.toLocaleString()} ج.م لكل فاتورة.`,
      };
    }

    type Summary = {
      executiveSummary: string;
      risks: string[];
      opportunities: string[];
      recommendations: string[];
      collectionInsights: string;
      salesInsights: string;
    };
    let parsed: Summary;
    try {
      const match = text.match(/\{[\s\S]*\}/);
      parsed = JSON.parse(match ? match[0] : text) as Summary;
    } catch {
      parsed = {
        executiveSummary: text,
        risks: [],
        opportunities: [],
        recommendations: [],
        collectionInsights: "",
        salesInsights: "",
      };
    }

    return parsed;
  });
