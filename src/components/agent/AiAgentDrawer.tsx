import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowUpLeft,
  Bell,
  Bot,
  Check,
  Copy,
  FileSpreadsheet,
  FileText,
  Loader2,
  MessageSquarePlus,
  Printer,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  ThumbsDown,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type {
  AgentAction,
  AgentAnomaly,
  AgentChatHistoryItem,
  AgentQueryResult,
  ExportTableSpec,
} from "@/lib/agent/types";
import {
  addOrUpdateCloudKey,
  decryptHistoryText,
  detectAndExtractApiKey,
  encryptHistoryText,
  getUnlockedVaultSync,
  getVaultStatus,
  hasAnyConfiguredAiKey,
  saveVault,
  tryAutoUnlockVault,
  VaultError,
} from "@/lib/agent/vault-crypto";
import {
  fetchLongMemory,
  logRegressionProposal,
  saveLongMemory,
  savePricingConfig,
} from "@/lib/agent/settings-sync";
import {
  addLongMemoryFact,
  type LongMemoryFactKind,
} from "@/lib/agent/long-memory";
import {
  getActiveViewContext,
  refreshAgentSection,
} from "@/lib/agent/data-hub";
import { askAgent, askAiAboutResult } from "@/lib/agent/hybrid-router";
import { sendTelegramAlert } from "@/lib/agent/llm-client";
import { exportDynamicWorkbook, exportTableToExcel } from "@/lib/export-workbook";
import { exportTableToPdf } from "@/lib/export-pdf";
import { PrintReportSheet } from "@/components/export/PrintReportSheet";
import { updateWeeklyGoalOverride } from "@/lib/cashflow.functions";
import { fmtMoney, fmtNumber } from "@/lib/formatters";
import { AlertsTab } from "./AlertsTab";
import { AgentSettingsTab } from "./AgentSettingsTab";
import { FormattedAgentMessage } from "./FormattedAgentMessage";
import {
  copyWhatsAppSummary,
  formatQueryResultForWhatsApp,
} from "./WhatsAppShareHelper";

export type AgentDrawerTab = "chat" | "alerts" | "settings";

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  question?: string;
  result?: AgentQueryResult;
  actionStates?: Record<number, "confirmed" | "cancelled">;
  createdAt: string;
}

export interface AiAgentDrawerProps {
  open: boolean;
  activeTab: AgentDrawerTab;
  onTabChange: (tab: AgentDrawerTab) => void;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLButtonElement | null>;
  activeAlertCount: number;
  dangerAlertCount: number;
  pendingPrompt?: string | null;
  onPendingPromptConsumed?: () => void;
}

const CHAT_HISTORY_KEY = "agent_chat_history_v1";
const MAX_CHAT_MESSAGES = 40;

const QUICK_PROMPTS = [
  "ملخص اليوم",
  "تنبيهات الأسعار والوحدات",
  "تحصيل الكاش فلو الأسبوعي",
  "أصناف المخزون الحرجة",
  "أعلى 10 عملاء مديونية",
];

const HISTORY_ENCRYPTED_MARKER = '"enc":1';

/**
 * Synchronous load for the legacy plaintext format only. Encrypted history
 * (marker `"enc":1`) is loaded asynchronously by loadEncryptedChatHistory()
 * on mount, so an undecryptable or corrupt entry never crashes the drawer —
 * it simply starts empty.
 */
function loadChatHistory(): ChatMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CHAT_HISTORY_KEY);
    if (!raw) return [];
    if (raw.includes(HISTORY_ENCRYPTED_MARKER)) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(-MAX_CHAT_MESSAGES);
  } catch {
    return [];
  }
}

async function loadEncryptedChatHistory(): Promise<ChatMessage[] | null> {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CHAT_HISTORY_KEY);
    if (!raw || !raw.includes(HISTORY_ENCRYPTED_MARKER)) return null;
    const envelope = JSON.parse(raw) as { data?: string };
    if (typeof envelope.data !== "string") return null;
    const decrypted = await decryptHistoryText(envelope.data);
    if (!decrypted) return null;
    const parsed = JSON.parse(decrypted);
    if (!Array.isArray(parsed)) return null;
    return parsed.slice(-MAX_CHAT_MESSAGES);
  } catch {
    return null;
  }
}

function saveChatHistory(messages: ChatMessage[]): void {
  if (typeof window === "undefined") return;
  const trimmed = messages.slice(-MAX_CHAT_MESSAGES);
  const storePlain = (msgs: ChatMessage[]) => {
    try {
      window.localStorage.setItem(CHAT_HISTORY_KEY, JSON.stringify(msgs));
    } catch {
      try {
        window.localStorage.setItem(
          CHAT_HISTORY_KEY,
          JSON.stringify(msgs.slice(-10)),
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  };
  // Prefer AES-256-GCM device-keyed encryption; fall back to the legacy
  // plaintext format when WebCrypto is unavailable (never lose history).
  void encryptHistoryText(JSON.stringify(trimmed))
    .then((encrypted) => {
      if (!encrypted) {
        storePlain(trimmed);
        return;
      }
      try {
        window.localStorage.setItem(
          CHAT_HISTORY_KEY,
          JSON.stringify({ enc: 1, data: encrypted }),
        );
      } catch {
        storePlain(trimmed);
      }
    })
    .catch(() => storePlain(trimmed));
}

function makeMessageId(): string {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function buildAgentHistory(
  items: ChatMessage[],
  maxItems = 12,
): AgentChatHistoryItem[] {
  const out: AgentChatHistoryItem[] = [];
  for (const m of items.slice(-maxItems)) {
    let content = (m.text || "").trim();
    if (!content) continue;
    const tableTitle = m.result?.table?.title?.trim();
    if (m.role === "assistant") {
      const kpiSummary = m.result?.kpis?.length
        ? m.result.kpis
            .slice(0, 4)
            .map((k) => `${k.label}: ${k.value}`)
            .join(" | ")
        : "";
      const rowsCount = m.result?.table?.rows?.length ?? 0;
      if (kpiSummary) {
        content = `${content}\n[مؤشرات: ${kpiSummary}]`;
      }
      if (tableTitle && !content.includes(tableTitle)) {
        content = `${content}\n[جدول: ${tableTitle} (${rowsCount} صف)]`;
      }
    }
    out.push({ role: m.role, content });
  }
  return out;
}

function detectMobileView(): boolean {
  if (typeof window === "undefined") return false;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (/Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua)) return true;
  return window.innerWidth < 768;
}

export function AiAgentDrawer({
  open,
  activeTab,
  onTabChange,
  onClose,
  returnFocusRef,
  activeAlertCount,
  dangerAlertCount,
  pendingPrompt,
  onPendingPromptConsumed,
}: AiAgentDrawerProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pathname = useRouterState({
    select: (s) => s.location.pathname || "",
  });
  const isReadOnlyView =
    pathname.includes("/view") ||
    (typeof window !== "undefined" &&
      window.location.pathname.includes("/view"));

  const [messages, setMessages] = useState<ChatMessage[]>(() =>
    loadChatHistory(),
  );
  // True once the async encrypted-history load has resolved. The save
  // effect must wait for it, or it would overwrite stored history with the
  // still-empty initial state before decryption finishes.
  const [historyHydrated, setHistoryHydrated] = useState(false);
  const messagesRef = useRef<ChatMessage[]>(messages);
  messagesRef.current = messages;
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [aiOpinionLoadingId, setAiOpinionLoadingId] = useState<string | null>(
    null,
  );
  // "الإجابة غلط" — teach the shared long-term memory a correction.
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  const [correctionText, setCorrectionText] = useState("");
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [printSheetTable, setPrintSheetTable] =
    useState<ExportTableSpec | null>(null);
  const [hasLocalKey, setHasLocalKey] = useState<boolean>(() =>
    hasAnyConfiguredAiKey(getUnlockedVaultSync()),
  );

  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const [isMobileView, setIsMobileView] = useState<boolean>(detectMobileView);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsMobileView(detectMobileView());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const hideSettingsTab = isReadOnlyView || isMobileView;
  const effectiveTab: AgentDrawerTab =
    hideSettingsTab && activeTab === "settings" ? "chat" : activeTab;

  const refreshLocalKeyStatus = useCallback(async () => {
    const syncVault = getUnlockedVaultSync();
    if (syncVault) {
      setHasLocalKey(hasAnyConfiguredAiKey(syncVault));
      return;
    }
    const unlocked = await tryAutoUnlockVault();
    setHasLocalKey(hasAnyConfiguredAiKey(unlocked));
  }, []);

  useEffect(() => {
    void refreshLocalKeyStatus();
    const onVaultChanged = () => {
      void refreshLocalKeyStatus();
    };
    window.addEventListener("agent:vault-changed", onVaultChanged);
    return () => {
      window.removeEventListener("agent:vault-changed", onVaultChanged);
    };
  }, [refreshLocalKeyStatus]);

  useEffect(() => {
    let cancelled = false;
    void loadEncryptedChatHistory().then((msgs) => {
      if (cancelled) return;
      if (msgs) setMessages(msgs);
      setHistoryHydrated(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!historyHydrated) return;
    saveChatHistory(messages);
  }, [messages, historyHydrated]);

  useEffect(() => {
    if (!open) return;
    if (effectiveTab === "chat") {
      setTimeout(() => {
        chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
        inputRef.current?.focus();
      }, 60);
    } else {
      setTimeout(() => closeBtnRef.current?.focus(), 60);
    }
  }, [open, effectiveTab, messages.length]);

  const handleClose = useCallback(() => {
    onClose();
    setTimeout(() => {
      returnFocusRef?.current?.focus();
    }, 30);
  }, [onClose, returnFocusRef]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (printSheetTable) return;
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, printSheetTable, handleClose]);

  const submitQuestion = useCallback(
    async (rawText: string, options?: { forceAi?: boolean }) => {
      const trimmed = rawText.trim();
      if (!trimmed || sending) return;

      // Detect and redact any API keys / Telegram tokens before storing in chat history
      const detected = detectAndExtractApiKey(trimmed);
      const safeUserText = detected.found ? detected.redactedText : trimmed;

      const userMsg: ChatMessage = {
        id: makeMessageId(),
        role: "user",
        text: safeUserText,
        createdAt: new Date().toISOString(),
      };

      if (detected.found) {
        const status = getVaultStatus();
        if (status.mode === "pin" && status.isLocked) {
          const lockedMsg: ChatMessage = {
            id: makeMessageId(),
            role: "assistant",
            text: "تم إخفاء المفتاح من سجل المحادثة لحمايتك، لكن الخزنة مقفلة حالياً برمز PIN. افتح الخزنة من تبويب الإعدادات أولاً ثم أعد لصق المفتاح.",
            question: safeUserText,
            result: {
              answer:
                "تم إخفاء المفتاح من سجل المحادثة لحمايتك، لكن الخزنة مقفلة حالياً برمز PIN. افتح الخزنة من تبويب الإعدادات أولاً ثم أعد لصق المفتاح.",
              source: "deterministic",
            },
            createdAt: new Date().toISOString(),
          };
          setMessages((prev) => [...prev, userMsg, lockedMsg].slice(-MAX_CHAT_MESSAGES));
          setInput("");
          toast.warning("الخزنة مقفلة بـ PIN — افتحها من الإعدادات أولاً");
          return;
        }

        try {
          const currentVault =
            getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
          const nextProvider: Exclude<
            import("@/lib/agent/types").AiProviderId,
            "auto-cloud"
          > =
            detected.provider && detected.provider !== "auto-cloud"
              ? detected.provider
              : currentVault?.provider && currentVault.provider !== "auto-cloud"
                ? currentVault.provider
                : "gemini";

          const keysToSave =
            detected.detectedKeys && detected.detectedKeys.length > 0
              ? detected.detectedKeys
              : detected.apiKey
                ? [
                    {
                      apiKey: detected.apiKey,
                      provider: nextProvider,
                      model: detected.model ?? "auto",
                      baseUrl: detected.baseUrl ?? "",
                    },
                  ]
                : [];

          for (const item of keysToSave) {
            await addOrUpdateCloudKey({
              provider: item.provider,
              apiKey: item.apiKey,
              model: item.model,
              baseUrl: item.baseUrl,
            });
          }

          if (detected.telegramBotToken) {
            const latest =
              getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
            await saveVault({
              ...(latest ?? {}),
              telegramBotToken: detected.telegramBotToken,
            });
          }

          window.dispatchEvent(new CustomEvent("agent:vault-changed"));
          if (keysToSave.length > 1) {
            toast.success(
              `تم حفظ ${keysToSave.length} مفاتيح في الموجه السحابي التلقائي بالترتيب (FreeLLMAPI -> Gemini -> Groq)`,
            );
          } else if (detected.provider === "freellmapi") {
            toast.success(
              "تم حفظ مفتاح FreeLLMAPI — يعمل تلقائياً عبر نفق الكمبيوتر السحابي على كل الأجهزة",
            );
          } else {
            toast.success("تم إضافة المفتاح إلى الموجه السحابي التلقائي (auto)");
          }
        } catch (err) {
          toast.error(
            err instanceof VaultError
              ? err.message
              : "تعذر حفظ المفتاح المكتشف في الخزنة",
          );
        }

        const remainingWithoutKey = safeUserText
          .replace(/••••/g, "")
          .replace(/\s+/g, " ")
          .trim();

        if (!remainingWithoutKey) {
          const confirmMsg: ChatMessage = {
            id: makeMessageId(),
            role: "assistant",
            text: "تم حفظ المفتاح بأمان في الخزنة المحلية المشفرة (AES-256-GCM) وإخفاؤه من سجل المحادثة. يمكنك الآن طرح أي سؤال تحليلي.",
            question: safeUserText,
            result: {
              answer:
                "تم حفظ المفتاح بأمان في الخزنة المحلية المشفرة (AES-256-GCM) وإخفاؤه من سجل المحادثة. يمكنك الآن طرح أي سؤال تحليلي.",
              source: "deterministic",
            },
            createdAt: new Date().toISOString(),
          };
          setMessages((prev) =>
            [...prev, userMsg, confirmMsg].slice(-MAX_CHAT_MESSAGES),
          );
          setInput("");
          return;
        }
      }

      const cleanQuestion = safeUserText;
      const history = buildAgentHistory(messagesRef.current);
      setMessages((prev) => [...prev, userMsg].slice(-MAX_CHAT_MESSAGES));
      setInput("");
      setSending(true);

      try {
        const viewCtx = getActiveViewContext();
        const result = await askAgent(cleanQuestion, {
          readOnlyMode: isReadOnlyView,
          forceAi: options?.forceAi,
          section: viewCtx.activeSection,
          history,
        });
        const assistantMsg: ChatMessage = {
          id: makeMessageId(),
          role: "assistant",
          text: result.answer,
          question: cleanQuestion,
          result,
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) =>
          [...prev, assistantMsg].slice(-MAX_CHAT_MESSAGES),
        );
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : "تعذر تنفيذ الاستعلام في المساعد الذكي";
        const errMsg: ChatMessage = {
          id: makeMessageId(),
          role: "assistant",
          text: msg,
          question: cleanQuestion,
          result: {
            answer: msg,
            source: "fallback",
            errorCode: "NETWORK",
          },
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) => [...prev, errMsg].slice(-MAX_CHAT_MESSAGES));
      } finally {
        setSending(false);
      }
    },
    [sending, isReadOnlyView],
  );

  useEffect(() => {
    if (open && pendingPrompt && effectiveTab === "chat") {
      const promptToRun = pendingPrompt;
      onPendingPromptConsumed?.();
      void submitQuestion(promptToRun);
    }
  }, [
    open,
    pendingPrompt,
    effectiveTab,
    onPendingPromptConsumed,
    submitQuestion,
  ]);

  const handleExplainAnomaly = useCallback(
    (anomaly: AgentAnomaly) => {
      onTabChange("chat");
      const prompt = `اشرح لي هذا التنبيه بالتفصيل وما الإجراء المقترح: ${anomaly.title} — ${anomaly.message}${
        anomaly.customerName ? ` (العميل: ${anomaly.customerName})` : ""
      }${anomaly.productName ? ` (الصنف: ${anomaly.productName})` : ""}${
        anomaly.date ? ` بتاريخ ${anomaly.date}` : ""
      }`;
      void submitQuestion(prompt, { forceAi: hasLocalKey });
    },
    [onTabChange, submitQuestion, hasLocalKey],
  );

  const handleAskAiOpinion = async (msg: ChatMessage) => {
    if (!msg.result) return;
    if (isReadOnlyView && !hasLocalKey) {
      toast.error("يتطلب مفتاح AI محلي على هذا الجهاز");
      return;
    }
    if (!hasLocalKey && !isReadOnlyView) {
      toast.info("أضف مفتاح AI من تبويب الإعدادات لتفعيل رأي الذكاء الاصطناعي");
      onTabChange("settings");
      return;
    }
    setAiOpinionLoadingId(msg.id);
    try {
      const viewCtx = getActiveViewContext();
      const msgIdx = messagesRef.current.findIndex((m) => m.id === msg.id);
      const historySource =
        msgIdx >= 0 ? messagesRef.current.slice(0, msgIdx + 1) : messagesRef.current;
      const opinion = await askAiAboutResult(
        msg.question || msg.text,
        msg.result,
        {
          readOnlyMode: isReadOnlyView,
          section: viewCtx.activeSection,
          history: buildAgentHistory(historySource),
        },
      );
      const reply: ChatMessage = {
        id: makeMessageId(),
        role: "assistant",
        text: opinion.answer,
        question: `رأي AI حول: ${msg.question || msg.text}`,
        result: opinion,
        createdAt: new Date().toISOString(),
      };
      setMessages((prev) => [...prev, reply].slice(-MAX_CHAT_MESSAGES));
    } catch {
      toast.error("تعذر الحصول على رأي الـ AI حالياً");
    } finally {
      setAiOpinionLoadingId(null);
    }
  };

  const handleSaveCorrection = async (msg: ChatMessage) => {
    const text = correctionText.trim();
    if (!text) {
      toast.error("اكتب التصحيح أولاً");
      return;
    }
    // "أ = ب" is a customer-alias fact; anything else is a correction.
    const kind: LongMemoryFactKind =
      text.includes("=") ? "customer-alias" : "correction";
    setSavingCorrection(true);
    try {
      const current = await fetchLongMemory();
      await saveLongMemory(
        addLongMemoryFact(current, {
          text,
          kind,
          source: `correction:${msg.question || msg.text}`.slice(0, 120),
        }),
      );
      logRegressionProposal(msg.question || msg.text, text);
      toast.success(
        "تم حفظ التصحيح في الذاكرة المشتركة — سيستخدمه البوت من المرة القادمة",
      );
      setCorrectingId(null);
      setCorrectionText("");
      void refreshAgentSection();
    } catch {
      toast.error("تعذر حفظ التصحيح");
    } finally {
      setSavingCorrection(false);
    }
  };

  const handleConfirmAction = async (
    msgId: string,
    actionIdx: number,
    action: AgentAction,
  ) => {
    if (isReadOnlyView) return;
    const key = `${msgId}_${actionIdx}`;
    setBusyActionKey(key);
    try {
      if (action.type === "mutate_cashflow_goal") {
        await updateWeeklyGoalOverride(action.newGoal, action.reason);
        await queryClient.invalidateQueries({ queryKey: ["liveCashFlow"] });
        await refreshAgentSection("cashflow");
        toast.success(
          `تم تحديث المستهدف الأسبوعي إلى ${fmtMoney(action.newGoal)}`,
        );
      } else if (action.type === "mutate_pricing_config") {
        await savePricingConfig(action.patch);
        await refreshAgentSection("sales");
        toast.success("تم حفظ تعديلات قواعد التسعير ومزامنتها");
      } else if (action.type === "send_telegram") {
        const vault =
          getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
        if (!vault?.telegramBotToken || !vault?.telegramChatId) {
          toast.error("أكمل إعدادات تليجرام في تبويب الإعدادات أولاً");
          setBusyActionKey(null);
          return;
        }
        const res = await sendTelegramAlert(action.text, vault);
        if (!res.ok) {
          toast.error(res.error || "فشل الإرسال عبر تليجرام");
          setBusyActionKey(null);
          return;
        }
        toast.success("تم إرسال الإشعار عبر تليجرام");
      }

      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? {
                ...m,
                actionStates: {
                  ...(m.actionStates ?? {}),
                  [actionIdx]: "confirmed",
                },
              }
            : m,
        ),
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "تعذر تنفيذ الإجراء المطلوب",
      );
    } finally {
      setBusyActionKey(null);
    }
  };

  const handleCancelAction = (msgId: string, actionIdx: number) => {
    setMessages((prev) =>
      prev.map((m) =>
        m.id === msgId
          ? {
              ...m,
              actionStates: {
                ...(m.actionStates ?? {}),
                [actionIdx]: "cancelled",
              },
            }
          : m,
      ),
    );
  };

  const handleExportPdf = async (table: ExportTableSpec) => {
    try {
      const res = await exportTableToPdf(table, {
        filename: table.id || table.title,
        onFallbackToPrint: (tbl, reason) => {
          toast.info(
            reason ||
              "الجدول يتجاوز 80 صف؛ تم التحويل للطباعة المتجهة لحماية ذاكرة المتصفح",
          );
          setPrintSheetTable(tbl);
        },
      });
      if (res?.ok) {
        toast.success("تم تنزيل ملف PDF بنجاح");
      } else if (res?.fallbackToPrint) {
        setPrintSheetTable((prev) => prev ?? table);
      } else if (res && !res.ok) {
        toast.error(res.reason || "تعذر إنشاء ملف PDF");
      }
    } catch {
      toast.error("حدث خطأ أثناء تصدير PDF");
    }
  };

  const handleClearChat = () => {
    setMessages([]);
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(CHAT_HISTORY_KEY);
    }
    toast.success("تم بدء محادثة جديدة");
  };

  const tabs = useMemo(() => {
    const base: Array<{
      id: AgentDrawerTab;
      label: string;
      icon: typeof Bot;
      badge?: number;
    }> = [
      { id: "chat", label: "المساعد الذكي", icon: Bot },
      {
        id: "alerts",
        label: "التنبيهات",
        icon: Bell,
        badge: activeAlertCount,
      },
    ];
    if (!hideSettingsTab) {
      base.push({ id: "settings", label: "الإعدادات", icon: Settings });
    }
    return base;
  }, [activeAlertCount, hideSettingsTab]);

  return (
    <>
      {open && (
        <div className="fixed inset-0 z-50 overflow-hidden no-print" dir="rtl">
          {/* Backdrop */}
          <div
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs transition-opacity duration-200 cursor-pointer"
            onClick={handleClose}
            aria-hidden="true"
          />

          {/* Slide-over Pure React Panel */}
          <div className="fixed inset-y-0 left-0 max-w-full flex z-50">
            <section
              role="dialog"
              aria-modal="true"
              aria-labelledby="ai-drawer-title"
              className="w-screen max-w-md sm:max-w-lg md:max-w-xl bg-[var(--drawer-bg)] text-[var(--drawer-fg)] shadow-2xl border-r-2 border-[var(--drawer-border)] flex flex-col h-full animate-in slide-in-from-left duration-200 pb-[env(safe-area-inset-bottom)]"
            >
              {/* Drawer Header */}
              <header className="px-4 py-3 border-b border-border/50 bg-[var(--drawer-header-bg)] flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 rounded-xl bg-primary text-primary-foreground shrink-0">
                    <Bot className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h2
                      id="ai-drawer-title"
                      className="text-base font-black text-foreground truncate"
                    >
                      المساعد المالي والرقابي الذكي
                    </h2>
                    {isReadOnlyView && (
                      <div className="flex items-center gap-2 text-[11px] font-bold text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <ShieldCheck className="w-3.5 h-3.5 text-primary" />
                          وضع الإدارة (للقراءة فقط)
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {effectiveTab === "chat" && messages.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearChat}
                      className="min-h-[38px] px-2.5 py-1 rounded-xl text-xs font-extrabold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
                      title="مسح المحادثة الحالية والبدء من جديد"
                    >
                      <MessageSquarePlus className="w-3.5 h-3.5 text-primary" />
                      <span className="hidden sm:inline">محادثة جديدة</span>
                    </button>
                  )}

                  <button
                    ref={closeBtnRef}
                    type="button"
                    onClick={handleClose}
                    className="h-10 w-10 rounded-xl hover:bg-card text-muted-foreground hover:text-foreground flex items-center justify-center cursor-pointer transition-colors"
                    aria-label="إغلاق نافذة المساعد"
                    title="إغلاق (Esc)"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </header>

              {/* 3-Tab Navigation Bar */}
              <div
                role="tablist"
                aria-label="تبويبات المساعد الذكي"
                className="grid grid-flow-col auto-cols-fr border-b border-border/40 bg-card px-2 pt-2 gap-1.5 shrink-0"
              >
                {tabs.map((tab) => {
                  const Icon = tab.icon;
                  const selected = effectiveTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => onTabChange(tab.id)}
                      className={`min-h-[44px] px-3 py-2 rounded-t-xl text-xs sm:text-sm font-black inline-flex items-center justify-center gap-1.5 border-b-2 transition-colors cursor-pointer ${
                        selected
                          ? "border-primary bg-[var(--surface-elevated)] text-primary-dark"
                          : "border-transparent text-muted-foreground hover:text-foreground hover:bg-[var(--surface-elevated)]/50"
                      }`}
                    >
                      <Icon className="w-4 h-4 shrink-0" />
                      <span>{tab.label}</span>
                      {typeof tab.badge === "number" && tab.badge > 0 && (
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[10px] font-black tabular-nums ${
                            dangerAlertCount > 0
                              ? "bg-[var(--dock-badge-bg)] text-[var(--dock-badge-fg)]"
                              : "bg-accent text-accent-foreground"
                          }`}
                        >
                          {fmtNumber(tab.badge)}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Tab Panels */}
              <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                {effectiveTab === "chat" && (
                  <>
                    {/* Messages Area */}
                    <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-3.5">
                      {messages.length === 0 && (
                        <div className="rounded-2xl border border-border/50 bg-[var(--surface-elevated)] p-4 space-y-3">
                          <div className="flex items-center gap-2">
                            <Sparkles className="w-5 h-5 text-primary shrink-0" />
                            <h3 className="text-sm font-black text-foreground">
                              اسأل عن المبيعات، الأسعار، الكاش فلو، أو المخزون
                            </h3>
                          </div>
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {QUICK_PROMPTS.map((qp) => (
                              <button
                                key={qp}
                                type="button"
                                onClick={() => void submitQuestion(qp)}
                                className="min-h-[36px] px-3 py-1 rounded-full text-xs font-extrabold bg-card border border-border/50 hover:border-primary text-foreground transition-colors cursor-pointer"
                              >
                                {qp}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {messages.map((msg) => {
                        if (msg.role === "user") {
                          return (
                            <div key={msg.id} className="flex justify-start">
                              <div className="max-w-[85%] rounded-2xl rounded-tr-sm px-3.5 py-2.5 bg-[var(--bubble-user-bg)] text-[var(--bubble-user-fg)] text-xs sm:text-sm font-bold shadow-xs">
                                {msg.text}
                              </div>
                            </div>
                          );
                        }

                        const res = msg.result;
                        const exportWorkbookFromAction = res?.actions?.find(
                          (
                            a,
                          ): a is Extract<
                            AgentAction,
                            { type: "export_excel" }
                          > => a.type === "export_excel",
                        )?.workbook;
                        const exportPdfTableFromAction = res?.actions?.find(
                          (
                            a,
                          ): a is Extract<
                            AgentAction,
                            { type: "export_pdf" }
                          > => a.type === "export_pdf",
                        )?.table;
                        const printTableFromAction = res?.actions?.find(
                          (a): a is Extract<AgentAction, { type: "print" }> =>
                            a.type === "print",
                        )?.table;
                        const effectiveWorkbook =
                          res?.workbook ?? exportWorkbookFromAction;
                        const primaryTable =
                          res?.table ??
                          effectiveWorkbook?.tables?.[0] ??
                          exportPdfTableFromAction ??
                          printTableFromAction;
                        const isLlm = res?.source === "llm";
                        const tokenCount = res?.tokenUsage?.totalTokens ?? 0;

                        const confirmableActions = (res?.actions ?? [])
                          .map((act, idx) => ({ act, idx }))
                          .filter(
                            ({ act }) =>
                              act.type === "mutate_cashflow_goal" ||
                              act.type === "mutate_pricing_config" ||
                              act.type === "send_telegram",
                          );

                        const navActions = (res?.actions ?? []).filter(
                          (a): a is Extract<AgentAction, { type: "navigate" }> =>
                            a.type === "navigate",
                        );

                        return (
                          <div key={msg.id} className="flex justify-end">
                            <div className="w-full max-w-[96%] rounded-2xl rounded-tl-sm border border-[var(--bubble-ai-border)] bg-[var(--bubble-ai-bg)] text-[var(--bubble-ai-fg)] p-3.5 space-y-3 shadow-xs">
                              {/* Mode / Token Badge + Error Code */}
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <span
                                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-black tabular-nums ${
                                    isLlm
                                      ? "bg-accent text-accent-foreground"
                                      : "bg-primary/15 text-primary-dark border border-primary/30"
                                  }`}
                                >
                                  {isLlm
                                    ? `AI API${res?.usedModel ? ` · ${res.usedModel}` : ""} · ${fmtNumber(tokenCount)} توكنز`
                                    : "محلي · 0 توكنز"}
                                </span>

                                {res?.errorCode && (
                                  <span className="inline-flex items-center gap-1 text-[10px] font-black text-[var(--coral-ink)]">
                                    <AlertCircle className="w-3 h-3" />
                                    {res.errorCode}
                                  </span>
                                )}
                              </div>

                              {/* Answer Text */}
                              <FormattedAgentMessage
                                text={res?.answer || msg.text}
                                onRunCommand={(action) => {
                                  if (action.openTab) {
                                    onTabChange(action.openTab);
                                    return;
                                  }
                                  if (action.prompt) {
                                    void submitQuestion(action.prompt);
                                  }
                                }}
                              />

                              {/* Inline KPI Cards */}
                              {res?.kpis && res.kpis.length > 0 && (
                                <div className="grid grid-cols-2 gap-2">
                                  {res.kpis.map((kpi, idx) => {
                                    const toneClass =
                                      kpi.tone === "danger"
                                        ? "border-[var(--coral-ink)]/40 text-[var(--coral-ink)]"
                                        : kpi.tone === "warning"
                                          ? "border-[var(--warning-ink)]/40 text-[var(--warning-ink)]"
                                          : kpi.tone === "success"
                                            ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-300"
                                            : "border-border/40 text-foreground";
                                    return (
                                      <div
                                        key={`${kpi.label}-${idx}`}
                                        className={`rounded-xl border bg-card px-2.5 py-2 ${toneClass}`}
                                      >
                                        <div className="text-[10px] font-bold text-muted-foreground truncate">
                                          {kpi.label}
                                        </div>
                                        <div className="text-xs sm:text-sm font-black tabular-nums mt-0.5">
                                          {kpi.value}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {/* Compact Table Preview */}
                              {primaryTable && primaryTable.rows.length > 0 && (
                                <div className="rounded-xl border border-border/40 bg-card overflow-hidden">
                                  <div className="px-2.5 py-1.5 bg-[var(--surface-elevated)] border-b border-border/30 flex items-center justify-between gap-2 text-[11px] font-black text-foreground">
                                    <span className="truncate">
                                      {primaryTable.title}
                                    </span>
                                    <span className="text-muted-foreground tabular-nums shrink-0">
                                      {fmtNumber(primaryTable.rows.length)} صف
                                    </span>
                                  </div>
                                  <div className="overflow-x-auto">
                                    <table className="w-full text-right text-[11px] border-collapse">
                                      <thead>
                                        <tr className="bg-[var(--surface-elevated)]/60 border-b border-border/30 text-muted-foreground font-black">
                                          {primaryTable.columns.map((col) => (
                                            <th
                                              key={col.key}
                                              className="py-1.5 px-2 whitespace-nowrap"
                                            >
                                              {col.header}
                                            </th>
                                          ))}
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-border/20">
                                        {primaryTable.rows
                                          .slice(0, 8)
                                          .map((row, rIdx) => (
                                            <tr key={rIdx}>
                                              {primaryTable.columns.map(
                                                (col) => {
                                                  const v = row[col.key];
                                                  let disp = "—";
                                                  if (
                                                    v !== null &&
                                                    v !== undefined &&
                                                    v !== ""
                                                  ) {
                                                    if (typeof v === "number") {
                                                      if (
                                                        col.type === "percent"
                                                      ) {
                                                        const pct =
                                                          Math.abs(v) <= 1
                                                            ? v * 100
                                                            : v;
                                                        disp = `${pct.toFixed(1)}%`;
                                                      } else {
                                                        disp = fmtNumber(
                                                          v,
                                                          Number.isInteger(v)
                                                            ? 0
                                                            : 2,
                                                        );
                                                      }
                                                    } else {
                                                      disp = String(v);
                                                    }
                                                  }
                                                  return (
                                                    <td
                                                      key={col.key}
                                                      className="py-1.5 px-2 whitespace-nowrap font-semibold tabular-nums"
                                                    >
                                                      {disp}
                                                    </td>
                                                  );
                                                },
                                              )}
                                            </tr>
                                          ))}
                                      </tbody>
                                    </table>
                                  </div>
                                  {primaryTable.rows.length > 8 && (
                                    <div className="px-2.5 py-1 text-[10px] font-bold text-muted-foreground bg-[var(--surface-elevated)]/40 border-t border-border/20">
                                      عرض أول 8 صفوف من أصل{" "}
                                      {fmtNumber(primaryTable.rows.length)} —
                                      صدّر Excel أو PDF لعرض الكل.
                                    </div>
                                  )}
                                </div>
                              )}

                              {/* Confirm / Cancel Cards (Hidden on /view) */}
                              {!isReadOnlyView &&
                                confirmableActions.length > 0 && (
                                  <div className="space-y-2">
                                    {confirmableActions.map(({ act, idx }) => {
                                      const st = msg.actionStates?.[idx];
                                      const isBusy =
                                        busyActionKey === `${msg.id}_${idx}`;
                                      return (
                                        <div
                                          key={idx}
                                          className="rounded-xl border-2 border-accent/60 bg-card p-3 space-y-2"
                                        >
                                          <div className="text-xs font-black text-foreground">
                                            {act.label}
                                          </div>
                                          {act.type ===
                                            "mutate_cashflow_goal" && (
                                            <div className="text-[11px] font-bold text-muted-foreground space-y-0.5 tabular-nums">
                                              <div>
                                                الحالي:{" "}
                                                {fmtMoney(act.currentGoal)} ←
                                                الجديد:{" "}
                                                <span className="text-emerald-700 dark:text-emerald-300 font-black">
                                                  {fmtMoney(act.newGoal)}
                                                </span>
                                              </div>
                                              {act.reason && (
                                                <div>السبب: {act.reason}</div>
                                              )}
                                            </div>
                                          )}
                                          {act.type ===
                                            "mutate_pricing_config" && (
                                            <div className="text-[11px] font-bold text-muted-foreground">
                                              تعديل قواعد التسعير:{" "}
                                              {JSON.stringify(act.patch)}
                                            </div>
                                          )}
                                          {act.type === "send_telegram" && (
                                            <div className="text-[11px] font-semibold text-muted-foreground bg-[var(--surface-elevated)] p-2 rounded-lg whitespace-pre-line">
                                              {act.text}
                                            </div>
                                          )}

                                          {st ? (
                                            <div
                                              className={`text-[11px] font-black inline-flex items-center gap-1 ${
                                                st === "confirmed"
                                                  ? "text-emerald-700 dark:text-emerald-300"
                                                  : "text-muted-foreground"
                                              }`}
                                            >
                                              <Check className="w-3.5 h-3.5" />
                                              <span>
                                                {st === "confirmed"
                                                  ? "تم تنفيذ الإجراء بنجاح"
                                                  : "تم إلغاء الإجراء"}
                                              </span>
                                            </div>
                                          ) : (
                                            <div className="flex items-center gap-2">
                                              <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() =>
                                                  handleConfirmAction(
                                                    msg.id,
                                                    idx,
                                                    act,
                                                  )
                                                }
                                                className="min-h-[36px] px-3 py-1 rounded-lg bg-primary text-primary-foreground text-xs font-black inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                              >
                                                {isBusy ? (
                                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                                ) : (
                                                  <Check className="w-3.5 h-3.5" />
                                                )}
                                                <span>تأكيد التنفيذ</span>
                                              </button>
                                              <button
                                                type="button"
                                                disabled={isBusy}
                                                onClick={() =>
                                                  handleCancelAction(
                                                    msg.id,
                                                    idx,
                                                  )
                                                }
                                                className="min-h-[36px] px-3 py-1 rounded-lg bg-[var(--surface-elevated)] border border-border/50 text-xs font-bold text-foreground cursor-pointer"
                                              >
                                                إلغاء
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}

                              {/* Citations */}
                              {res?.citations && res.citations.length > 0 && (
                                <div className="flex flex-wrap gap-1.5 text-[10px] font-bold text-muted-foreground">
                                  {res.citations.map((cit, cIdx) => (
                                    <span
                                      key={cIdx}
                                      className="px-2 py-0.5 rounded-md bg-card border border-border/30"
                                    >
                                      {cit.label}
                                      {cit.date ? ` (${cit.date})` : ""}
                                    </span>
                                  ))}
                                </div>
                              )}

                              {/* Response Action Buttons: Excel, PDF, Print, WhatsApp, AI Opinion */}
                              {res && (
                                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-border/30">
                                  {(effectiveWorkbook || primaryTable) && (
                                    <button
                                      type="button"
                                      onClick={async () => {
                                        try {
                                          if (effectiveWorkbook) {
                                            await exportDynamicWorkbook(
                                              effectiveWorkbook,
                                            );
                                          } else if (primaryTable) {
                                            await exportTableToExcel(
                                              primaryTable,
                                              primaryTable.id ||
                                                primaryTable.title,
                                            );
                                          }
                                          toast.success(
                                            "تم تنزيل ملف Excel ملوّن",
                                          );
                                        } catch {
                                          toast.error("تعذر تصدير ملف Excel");
                                        }
                                      }}
                                      className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-emerald-500 text-foreground inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                      <span>Excel ملوّن</span>
                                    </button>
                                  )}

                                  {primaryTable && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleExportPdf(primaryTable)
                                        }
                                        className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
                                      >
                                        <FileText className="w-3.5 h-3.5 text-[var(--coral-ink)]" />
                                        <span>تنزيل PDF</span>
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() =>
                                          setPrintSheetTable(primaryTable)
                                        }
                                        className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
                                      >
                                        <Printer className="w-3.5 h-3.5 text-primary" />
                                        <span>طباعة PDF</span>
                                      </button>
                                    </>
                                  )}

                                  <button
                                    type="button"
                                    onClick={async () => {
                                      const text = formatQueryResultForWhatsApp(
                                        res,
                                        msg.question,
                                      );
                                      const ok =
                                        await copyWhatsAppSummary(text);
                                      if (ok) {
                                        toast.success(
                                          "تم نسخ التقرير لواتساب",
                                        );
                                      } else {
                                        toast.error("تعذر النسخ للحافظة");
                                      }
                                    }}
                                    className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-emerald-500 text-foreground inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Copy className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                                    <span>نسخ لواتساب</span>
                                  </button>

                                  {!isLlm && (!isReadOnlyView || hasLocalKey) && (
                                    <button
                                      type="button"
                                      disabled={aiOpinionLoadingId === msg.id}
                                      onClick={() =>
                                        void handleAskAiOpinion(msg)
                                      }
                                      className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-black bg-primary/15 border border-primary/40 hover:bg-primary/25 text-primary-dark inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                    >
                                      {aiOpinionLoadingId === msg.id ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Sparkles className="w-3.5 h-3.5" />
                                      )}
                                      <span>اسأل رأي AI</span>
                                    </button>
                                  )}

                                  {!isLlm && !isReadOnlyView && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setCorrectingId(
                                          correctingId === msg.id ? null : msg.id,
                                        );
                                        setCorrectionText("");
                                      }}
                                      className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-destructive text-foreground inline-flex items-center gap-1 cursor-pointer"
                                      title="علّم البوت التصحيح — يُحفظ في الذاكرة المشتركة"
                                    >
                                      <ThumbsDown className="w-3.5 h-3.5 text-destructive" />
                                      <span>الإجابة غلط</span>
                                    </button>
                                  )}

                                  {correctingId === msg.id && (
                                    <div className="w-full rounded-xl border border-border/40 bg-[var(--surface-elevated)] p-2 space-y-2">
                                      <p className="text-[11px] font-bold text-muted-foreground">
                                        اكتب التصحيح الصحيح. لاسم عميل استخدم
                                        الصيغة: الاسم المختصر = الاسم الكامل
                                        (مثال: الحمد = الحمد للاعلاف). يُحفظ في
                                        الذاكرة المشتركة ويُقترح كسؤال اختبار.
                                      </p>
                                      <div className="flex gap-1.5">
                                        <input
                                          value={correctionText}
                                          onChange={(e) =>
                                            setCorrectionText(e.target.value)
                                          }
                                          placeholder="التصحيح الصحيح..."
                                          className="flex-1 min-w-0 rounded-lg border border-border bg-card px-2 py-1.5 text-[11px] font-semibold text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                                        />
                                        <button
                                          type="button"
                                          disabled={savingCorrection}
                                          onClick={() =>
                                            void handleSaveCorrection(msg)
                                          }
                                          className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-primary text-primary-foreground cursor-pointer disabled:opacity-50"
                                        >
                                          {savingCorrection ? "جاري الحفظ..." : "حفظ التصحيح"}
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setCorrectingId(null);
                                            setCorrectionText("");
                                          }}
                                          className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 text-foreground cursor-pointer"
                                        >
                                          إلغاء
                                        </button>
                                      </div>
                                    </div>
                                  )}

                                  {navActions.map((navAct, nIdx) => (
                                    <button
                                      key={nIdx}
                                      type="button"
                                      onClick={() => {
                                        navigate({
                                          to: navAct.to as never,
                                          search: navAct.search as never,
                                        });
                                        handleClose();
                                      }}
                                      className="min-h-[34px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/40 hover:border-primary text-primary-dark inline-flex items-center gap-1 cursor-pointer"
                                    >
                                      <ArrowUpLeft className="w-3.5 h-3.5" />
                                      <span>{navAct.label}</span>
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}

                      {sending && (
                        <div className="flex justify-end">
                          <div className="rounded-2xl border border-[var(--bubble-ai-border)] bg-[var(--bubble-ai-bg)] px-4 py-2.5 text-xs font-bold text-foreground inline-flex items-center gap-2">
                            <Loader2 className="w-4 h-4 animate-spin text-primary" />
                            <span>جاري تحليل البيانات...</span>
                          </div>
                        </div>
                      )}

                      <div ref={chatEndRef} />
                    </div>

                    {/* Chat Input Footer */}
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitQuestion(input);
                      }}
                      className="p-3 border-t border-border/50 bg-[var(--surface-elevated)] space-y-2 shrink-0"
                    >
                      {messages.length > 0 && (
                        <div className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] pb-0.5">
                          {QUICK_PROMPTS.slice(0, 4).map((qp) => (
                            <button
                              key={qp}
                              type="button"
                              onClick={() => void submitQuestion(qp)}
                              className="min-h-[30px] px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-card border border-border/40 hover:border-primary text-foreground whitespace-nowrap cursor-pointer"
                            >
                              {qp}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="flex items-end gap-2">
                        <textarea
                          ref={inputRef}
                          rows={2}
                          value={input}
                          onChange={(e) => setInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              void submitQuestion(input);
                            }
                          }}
                          placeholder="اكتب سؤالك هنا..."
                          className="flex-1 min-h-[44px] max-h-32 resize-none rounded-xl border border-border bg-card px-3 py-2 text-xs sm:text-sm font-semibold text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                        />
                        <button
                          type="submit"
                          disabled={sending || !input.trim()}
                          aria-label="إرسال السؤال"
                          className="h-[44px] w-[44px] shrink-0 rounded-xl bg-primary text-primary-foreground flex items-center justify-center shadow-xs hover:opacity-95 disabled:opacity-40 cursor-pointer"
                        >
                          {sending ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Send className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </form>
                  </>
                )}

                {effectiveTab === "alerts" && (
                  <AlertsTab
                    readOnlyMode={isReadOnlyView}
                    onExplainWithAi={handleExplainAnomaly}
                    onCloseDrawer={handleClose}
                  />
                )}

                {effectiveTab === "settings" && !hideSettingsTab && (
                  <AgentSettingsTab />
                )}
              </div>
            </section>
          </div>
        </div>
      )}

      {/* High-DPI Print / Save-PDF Sheet */}
      <PrintReportSheet
        table={printSheetTable}
        onClose={() => setPrintSheetTable(null)}
      />
    </>
  );
}
