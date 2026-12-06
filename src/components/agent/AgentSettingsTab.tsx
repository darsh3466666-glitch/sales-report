import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Gauge,
  KeyRound,
  ListChecks,
  Lock,
  Plus,
  RotateCcw,
  Save,
  Send,
  ShieldCheck,
  Sliders,
  Trash2,
  Unlock,
} from "lucide-react";
import { toast } from "sonner";
import {
  DEFAULT_PRICE_RANGE_CONFIG,
  type AiProviderId,
  type LocalSecretsVault,
  type PriceRangeConfig,
  type ProductPriceOverride,
} from "@/lib/agent/types";
import {
  addOrUpdateCloudKey,
  buildOrderedCloudPool,
  clearVault,
  DEFAULT_DAILY_TOKEN_CAP,
  DEFAULT_FREELLM_BASE_URL,
  defaultBaseUrlForProvider,
  getDailyTokenUsage,
  getUnlockedVaultSync,
  getVaultStatus,
  inferProviderFromKey,
  isLocalhostUrl,
  lockVault,
  removeCloudKey,
  removeVaultPin,
  resetDailyTokenUsage,
  saveVault,
  setVaultPin,
  tryAutoUnlockVault,
  unlockVault,
  VaultError,
  type VaultStatus,
} from "@/lib/agent/vault-crypto";
import {
  clearRegressionProposals,
  fetchFreellmTunnelUrl,
  fetchLongMemory,
  fetchPricingConfig,
  getLocalFreellmTunnelUrl,
  getLocalLongMemorySync,
  getLocalPricingConfig,
  getLocalRegressionProposals,
  saveLongMemory,
  savePricingConfig,
  subscribeFreellmTunnelUrl,
  subscribeLongMemory,
  subscribePricingConfig,
  type FreellmTunnelInfo,
} from "@/lib/agent/settings-sync";
import {
  addLongMemoryFact,
  deleteLongMemoryFact,
  type LongMemoryFact,
  type LongMemoryFactKind,
  type RegressionProposal,
} from "@/lib/agent/long-memory";
import { fetchTelegramChatId, sendTelegramAlert } from "@/lib/agent/llm-client";
import {
  clearAgentQueryLog,
  readAgentQueryLog,
  type AgentQueryLogEntry,
} from "@/lib/agent/query-log";
import { refreshAgentSection } from "@/lib/agent/data-hub";
import { TARGET_PRICING_PRODUCTS } from "@/components/dashboard/daily-pricing/pricing-types";
import { fmtNumber } from "@/lib/formatters";

const MODEL_PRESETS: Record<AiProviderId, string[]> = {
  "auto-cloud": ["auto"],
  gemini: ["auto", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
  groq: [
    "auto",
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile",
  ],
  openrouter: ["auto", "openrouter/auto", "meta-llama/llama-3.3-70b-instruct:free"],
  "openai-compatible": ["gpt-4o-mini", "auto", "deepseek-chat"],
  freellmapi: ["auto"],
};

function defaultModelForProvider(p: AiProviderId): string {
  if (p === "openai-compatible") return "gpt-4o-mini";
  return "auto";
}

function notifyVaultChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("agent:vault-changed"));
  }
}

export function AgentSettingsTab() {
  // 1. Local Vault state (100% device-local, never synced to Firestore)
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>(() =>
    getVaultStatus(),
  );
  const [unlockedVault, setUnlockedVault] = useState<LocalSecretsVault | null>(
    () => getUnlockedVaultSync(),
  );
  const [provider, setProvider] = useState<AiProviderId>("gemini");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [detectedLabel, setDetectedLabel] = useState<string | null>(null);
  const [showApiKey, setShowApiKey] = useState(false);
  const [model, setModel] = useState("auto");
  const [baseUrl, setBaseUrl] = useState("");
  const [tgTokenInput, setTgTokenInput] = useState("");
  const [showTgToken, setShowTgToken] = useState(false);
  const [tgChatId, setTgChatId] = useState("");
  // Management's own personal Telegram Chat ID (separate recipient for the
  // automatic messages, user decision 2026-12-04). Empty = user only.
  const [tgMgmtChatId, setTgMgmtChatId] = useState("");
  const [dailyTokenCap, setDailyTokenCap] = useState(DEFAULT_DAILY_TOKEN_CAP);
  const [pinInput, setPinInput] = useState("");
  const [unlockPinInput, setUnlockPinInput] = useState("");
  const [savingVault, setSavingVault] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [testingTelegramMgmt, setTestingTelegramMgmt] = useState(false);
  const [fetchingChatId, setFetchingChatId] = useState(false);
  const [tokenUsage, setTokenUsage] = useState(() => getDailyTokenUsage());

  // 2. Synced Non-Secret Pricing Config & FreeLLM Tunnel state
  const [pricingConfig, setPricingConfig] = useState<PriceRangeConfig>(() =>
    getLocalPricingConfig(),
  );
  const [tunnelInfo, setTunnelInfo] = useState<FreellmTunnelInfo | null>(() =>
    getLocalFreellmTunnelUrl(),
  );
  const [savingPricing, setSavingPricing] = useState(false);

  // Per-product override editor
  const [overrideProduct, setOverrideProduct] = useState<string>(
    TARGET_PRICING_PRODUCTS[0],
  );

  // 3. Local-only query log (point 7): last 100 bot queries, never synced.
  const [queryLog, setQueryLog] = useState<AgentQueryLogEntry[]>(() =>
    readAgentQueryLog(),
  );
  const [showQueryLog, setShowQueryLog] = useState(false);

  // 4. Unified shared long-term memory: ONE memory for everyone who opens
  // the report (user decision 2026-12-04) — synced via ai_settings/long_memory.
  const [facts, setFacts] = useState<LongMemoryFact[]>(() =>
    getLocalLongMemorySync(),
  );
  const [showFacts, setShowFacts] = useState(false);
  const [newFactText, setNewFactText] = useState("");
  const [newFactKind, setNewFactKind] =
    useState<LongMemoryFactKind>("correction");
  const [savingFact, setSavingFact] = useState(false);
  const [proposals, setProposals] = useState<RegressionProposal[]>(() =>
    getLocalRegressionProposals(),
  );

  const kindLabel = (kind: LongMemoryFactKind) =>
    kind === "customer-alias"
      ? "اسم عميل"
      : kind === "preference"
        ? "تفضيل"
        : kind === "price-note"
          ? "ملاحظة سعر"
          : "تصحيح";
  const [overrideMin, setOverrideMin] = useState("");
  const [overrideMax, setOverrideMax] = useState("");
  const [overrideWholesaleMin, setOverrideWholesaleMin] = useState("");
  const [overrideWholesaleMax, setOverrideWholesaleMax] = useState("");
  const [overrideDevPct, setOverrideDevPct] = useState("");
  const [overrideNote, setOverrideNote] = useState("");

  const syncFromUnlockedVault = (v: LocalSecretsVault | null) => {
    setUnlockedVault(v);
    setVaultStatus(getVaultStatus());
    if (v) {
      const firstCloud =
        v.cloudKeys?.find((k) => k.enabled !== false && k.provider === "freellmapi") ??
        v.cloudKeys?.find((k) => k.enabled !== false) ??
        v.cloudKeys?.[0];
      const nextProv: AiProviderId =
        firstCloud?.provider ??
        (v.provider === "auto-cloud" ? "gemini" : v.provider);
      setProvider(nextProv);
      setModel(firstCloud?.model || v.model || "auto");
      setBaseUrl(firstCloud?.baseUrl ?? v.baseUrl ?? "");
      setTgChatId(v.telegramChatId || "");
      setTgMgmtChatId(v.telegramManagementChatId || "");
      setDailyTokenCap(v.dailyTokenCap ?? DEFAULT_DAILY_TOKEN_CAP);
    }
    // NEVER pre-populate apiKeyInput or tgTokenInput with plaintext!
    setApiKeyInput("");
    setTgTokenInput("");
  };

  useEffect(() => {
    void tryAutoUnlockVault().then((v) => {
      syncFromUnlockedVault(v);
    });
    void fetchPricingConfig()
      .then(setPricingConfig)
      .catch(() => {});
    const unsubPricing = subscribePricingConfig(setPricingConfig);
    void fetchFreellmTunnelUrl()
      .then(setTunnelInfo)
      .catch(() => {});
    const unsubTunnel = subscribeFreellmTunnelUrl(setTunnelInfo);
    void fetchLongMemory()
      .then(setFacts)
      .catch(() => {});
    const unsubMemory = subscribeLongMemory(setFacts);
    return () => {
      unsubPricing();
      unsubTunnel();
      unsubMemory();
    };
  }, []);

  const handleAddFact = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = newFactText.trim();
    if (!text) {
      toast.error("اكتب نص الحقيقة أولاً");
      return;
    }
    if (newFactKind === "customer-alias" && !text.includes("=")) {
      toast.error("اسم العميل يُكتب بصيغة: الاسم المختصر = الاسم الكامل");
      return;
    }
    setSavingFact(true);
    try {
      const next = await saveLongMemory(
        addLongMemoryFact(facts, { text, kind: newFactKind, source: "settings" }),
      );
      setFacts(next);
      setNewFactText("");
      toast.success("تم حفظ الحقيقة في الذاكرة المشتركة");
      void refreshAgentSection();
    } catch {
      toast.error("تعذر حفظ الحقيقة");
    } finally {
      setSavingFact(false);
    }
  };

  const handleDeleteFact = async (id: string) => {
    try {
      const next = await saveLongMemory(deleteLongMemoryFact(facts, id));
      setFacts(next);
      toast.success("تم حذف الحقيقة من الذاكرة المشتركة");
      void refreshAgentSection();
    } catch {
      toast.error("تعذر حذف الحقيقة");
    }
  };

  const handleUnlockVault = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const v = await unlockVault(unlockPinInput);
      syncFromUnlockedVault(v);
      setUnlockPinInput("");
      notifyVaultChanged();
      toast.success("تم فتح الخزنة المحلية بنجاح");
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر فتح الخزنة المحلية",
      );
    }
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingVault(true);
    try {
      const enteredKey = apiKeyInput.trim();
      const pinOpt = pinInput.trim() ? { pin: pinInput.trim() } : undefined;
      let saved: LocalSecretsVault;

      if (enteredKey) {
        const inferred = inferProviderFromKey(enteredKey);
        const resolvedProv: Exclude<AiProviderId, "auto-cloud"> =
          inferred?.provider ??
          (provider === "auto-cloud" ? "gemini" : provider);
        const resolvedBaseUrl =
          baseUrl.trim() ||
          inferred?.baseUrl ||
          defaultBaseUrlForProvider(resolvedProv);
        const resolvedModel =
          model.trim() || inferred?.model || defaultModelForProvider(resolvedProv);

        const withKey = await addOrUpdateCloudKey(
          {
            provider: resolvedProv,
            label: inferred?.label || resolvedProv,
            apiKey: enteredKey,
            model: resolvedModel,
            baseUrl: resolvedBaseUrl,
            enabled: true,
          },
          pinOpt,
        );
        saved = await saveVault(
          {
            ...withKey,
            telegramBotToken:
              tgTokenInput.trim() || unlockedVault?.telegramBotToken || "",
            telegramChatId: tgChatId.trim(),
            telegramManagementChatId: tgMgmtChatId.trim(),
            dailyTokenCap: Math.max(0, Number(dailyTokenCap) || 0),
          },
          pinOpt,
        );
      } else {
        const fallbackProv: Exclude<AiProviderId, "auto-cloud"> =
          provider === "auto-cloud" ? "gemini" : provider;
        saved = await saveVault(
          {
            ...(unlockedVault ?? {}),
            provider:
              (unlockedVault?.cloudKeys?.length ?? 0) > 1
                ? "auto-cloud"
                : unlockedVault?.provider ?? fallbackProv,
            apiKey: unlockedVault?.apiKey || "",
            model: model.trim() || unlockedVault?.model || "auto",
            baseUrl: baseUrl.trim(),
            telegramBotToken:
              tgTokenInput.trim() || unlockedVault?.telegramBotToken || "",
            telegramChatId: tgChatId.trim(),
            telegramManagementChatId: tgMgmtChatId.trim(),
            dailyTokenCap: Math.max(0, Number(dailyTokenCap) || 0),
          },
          pinOpt,
        );
      }

      // Management Chat ID: on FIRST entry (or a change) send a test message
      // to management immediately, exactly like the user's own Chat ID did
      // when he first entered it (user decision 2026-12-04).
      const prevMgmtChatId = unlockedVault?.telegramManagementChatId || "";
      const nextMgmtChatId = tgMgmtChatId.trim();
      syncFromUnlockedVault(saved);
      setDetectedLabel(null);
      setPinInput("");
      notifyVaultChanged();
      toast.success("تم حفظ الموجه السحابي والخزنة المشفرة محلياً");
      if (nextMgmtChatId && nextMgmtChatId !== prevMgmtChatId) {
        const testRes = await sendTelegramAlert(
          "🔔 رسالة اختبار للإدارة من المساعد المالي الذكي — شركة النور للأعلاف",
          saved,
          { onlyChatId: nextMgmtChatId },
        );
        if (testRes.ok) {
          toast.success("تم إرسال رسالة اختبار إلى تليجرام الإدارة");
        } else {
          toast.error(
            testRes.error || "تعذر إرسال رسالة الاختبار إلى الإدارة",
          );
        }
      }
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر حفظ إعدادات الخزنة",
      );
    } finally {
      setSavingVault(false);
    }
  };

  const handleRemovePoolKey = async (idOrKey: string) => {
    try {
      const saved = await removeCloudKey(idOrKey);
      syncFromUnlockedVault(saved);
      notifyVaultChanged();
      toast.success("تم حذف المفتاح من الموجه السحابي");
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر حذف المفتاح",
      );
    }
  };

  const handleClearApiKey = async () => {
    if (!unlockedVault) return;
    try {
      const saved = await saveVault({
        ...unlockedVault,
        apiKey: "",
        cloudKeys: [],
      });
      syncFromUnlockedVault(saved);
      notifyVaultChanged();
      toast.success("تم حذف مفاتيح الـ AI من الخزنة");
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر حذف المفتاح",
      );
    }
  };

  const handleEnableOrUpdatePin = async () => {
    if (pinInput.trim().length < 4) {
      toast.error("يجب أن يتكون رمز الـ PIN من 4 أحرف أو أرقام على الأقل");
      return;
    }
    try {
      const saved = await setVaultPin(pinInput.trim());
      syncFromUnlockedVault(saved);
      setPinInput("");
      notifyVaultChanged();
      toast.success("تم تفعيل/تحديث قفل PIN للخزنة المحلية");
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر تعيين رمز الـ PIN",
      );
    }
  };

  const handleRemovePin = async () => {
    try {
      const saved = await removeVaultPin();
      syncFromUnlockedVault(saved);
      notifyVaultChanged();
      toast.success("تم إزالة رمز PIN مع بقاء التشفير المحلي للجهاز");
    } catch (err) {
      toast.error(
        err instanceof VaultError ? err.message : "تعذر إزالة رمز الـ PIN",
      );
    }
  };

  const handleLockVault = () => {
    lockVault();
    syncFromUnlockedVault(null);
    notifyVaultChanged();
    toast.info("تم قفل الخزنة في هذه الجلسة");
  };

  const handleEraseVault = () => {
    clearVault();
    syncFromUnlockedVault(null);
    setProvider("gemini");
    setModel("auto");
    setBaseUrl("");
    setDetectedLabel(null);
    setTgChatId("");
    setTgMgmtChatId("");
    setDailyTokenCap(DEFAULT_DAILY_TOKEN_CAP);
    notifyVaultChanged();
    toast.success("تم مسح الخزنة المحلية بالكامل");
  };

  const handleAutoDetectTelegramChatId = async () => {
    const botToken =
      tgTokenInput.trim() || unlockedVault?.telegramBotToken || "";
    if (!botToken) {
      toast.error("أدخل Telegram Bot Token أولاً");
      return;
    }
    setFetchingChatId(true);
    try {
      const res = await fetchTelegramChatId(botToken);
      if (res.ok && res.chatId) {
        setTgChatId(res.chatId);
        toast.success(
          `تم جلب Chat ID (${res.chatId}${res.chatName ? ` — ${res.chatName}` : ""}) — اضغط حفظ الخزنة`,
        );
      } else {
        toast.error(res.error || "تعذر جلب Chat ID تلقائياً");
      }
    } catch {
      toast.error("تعذر الاتصال بواجهة تيليجرام");
    } finally {
      setFetchingChatId(false);
    }
  };

  const handleTestTelegram = async () => {
    const botToken =
      tgTokenInput.trim() || unlockedVault?.telegramBotToken || "";
    const chatId = tgChatId.trim() || unlockedVault?.telegramChatId || "";
    if (!botToken || !chatId) {
      toast.error("أدخل Telegram Bot Token و Chat ID أولاً");
      return;
    }
    setTestingTelegram(true);
    try {
      const testVault: LocalSecretsVault = {
        provider,
        apiKey: unlockedVault?.apiKey || "",
        model,
        baseUrl,
        telegramBotToken: botToken,
        telegramChatId: chatId,
        telegramManagementChatId:
          unlockedVault?.telegramManagementChatId || "",
        dailyTokenCap,
      };
      const res = await sendTelegramAlert(
        "🔔 رسالة اختبار من المساعد المالي الذكي — شركة النور للأعلاف",
        testVault,
      );
      if (res.ok) {
        toast.success("تم إرسال رسالة الاختبار إلى تليجرام بنجاح");
      } else {
        toast.error(res.error || "فشل اختبار تليجرام");
      }
    } catch {
      toast.error("تعذر الاتصال بواجهة تليجرام");
    } finally {
      setTestingTelegram(false);
    }
  };

  const handleTestTelegramMgmt = async () => {
    const botToken =
      tgTokenInput.trim() || unlockedVault?.telegramBotToken || "";
    const chatId =
      tgMgmtChatId.trim() || unlockedVault?.telegramManagementChatId || "";
    if (!botToken || !chatId) {
      toast.error("أدخل Telegram Bot Token و Chat ID للإدارة أولاً");
      return;
    }
    setTestingTelegramMgmt(true);
    try {
      const res = await sendTelegramAlert(
        "🔔 رسالة اختبار للإدارة من المساعد المالي الذكي — شركة النور للأعلاف",
        {
          provider,
          apiKey: unlockedVault?.apiKey || "",
          model,
          baseUrl,
          telegramBotToken: botToken,
          telegramChatId: "",
          telegramManagementChatId: chatId,
          dailyTokenCap,
        },
        { onlyChatId: chatId },
      );
      if (res.ok) {
        toast.success("تم إرسال رسالة الاختبار إلى تليجرام الإدارة بنجاح");
      } else {
        toast.error(res.error || "فشل اختبار تليجرام للإدارة");
      }
    } catch {
      toast.error("تعذر الاتصال بواجهة تيليجرام");
    } finally {
      setTestingTelegramMgmt(false);
    }
  };

  const handleAddOrUpdateOverride = () => {
    const prodName = overrideProduct.trim();
    if (!prodName) {
      toast.error("أدخل اسم الصنف أولاً");
      return;
    }
    const entry: ProductPriceOverride = {};
    const toNum = (s: string) => {
      const n = Number(s);
      return s.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
    };
    const minP = toNum(overrideMin);
    const maxP = toNum(overrideMax);
    const wMin = toNum(overrideWholesaleMin);
    const wMax = toNum(overrideWholesaleMax);
    const devP = toNum(overrideDevPct);

    if (minP !== undefined) entry.minPrice = minP;
    if (maxP !== undefined) entry.maxPrice = maxP;
    if (wMin !== undefined) entry.wholesaleMinPrice = wMin;
    if (wMax !== undefined) entry.wholesaleMaxPrice = wMax;
    if (devP !== undefined) entry.deviationPct = devP;
    if (overrideNote.trim()) entry.note = overrideNote.trim();

    if (Object.keys(entry).length === 0) {
      toast.error("أدخل حد سعر أدنى أو أعلى أو نسبة انحراف للصنف");
      return;
    }

    setPricingConfig((prev) => ({
      ...prev,
      overrides: {
        ...prev.overrides,
        [prodName]: entry,
      },
    }));
    setOverrideMin("");
    setOverrideMax("");
    setOverrideWholesaleMin("");
    setOverrideWholesaleMax("");
    setOverrideDevPct("");
    setOverrideNote("");
    toast.info(`تمت إضافة قاعدة الصنف (${prodName}) — اضغط حفظ للمزامنة`);
  };

  const handleDeleteOverride = (name: string) => {
    setPricingConfig((prev) => {
      const next = { ...prev.overrides };
      delete next[name];
      return { ...prev, overrides: next };
    });
  };

  const handleSavePricingConfig = async () => {
    setSavingPricing(true);
    try {
      const saved = await savePricingConfig(pricingConfig);
      setPricingConfig(saved);
      await refreshAgentSection("sales");
      toast.success("تم حفظ ومزامنة إعدادات التسعير للنظام");
    } catch {
      toast.error("تعذر حفظ إعدادات التسعير");
    } finally {
      setSavingPricing(false);
    }
  };

  const usagePct =
    dailyTokenCap > 0
      ? Math.min(100, (tokenUsage.totalTokens / dailyTokenCap) * 100)
      : 0;

  return (
    <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-5" dir="rtl">
      {/* Section 1: Local Encrypted Secrets Vault */}
      <section className="rounded-2xl border border-border/50 bg-card p-4 space-y-4 shadow-xs">
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-primary/15 text-primary">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black text-foreground">
                خزنة المفاتيح المحلية (Device-Only Vault)
              </h3>
              <p className="text-[11px] font-semibold text-muted-foreground">
                تُحفظ محلياً بتشفير AES-256-GCM ولا تُرفع أبداً إلى Firestore أو
                السيرفر.
              </p>
            </div>
          </div>

          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-black bg-[var(--surface-elevated)] border border-border/40 text-foreground">
            {vaultStatus.isLocked ? (
              <>
                <Lock className="w-3.5 h-3.5 text-[var(--warning-ink)]" />
                <span>مقفلة بـ PIN</span>
              </>
            ) : vaultStatus.hasVault ? (
              <>
                <Unlock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>
                  {vaultStatus.mode === "pin" ? "مفتوحة (PIN)" : "تشفير الجهاز"}
                </span>
              </>
            ) : (
              <>
                <KeyRound className="w-3.5 h-3.5 text-muted-foreground" />
                <span>غير مُعدّة</span>
              </>
            )}
          </span>
        </div>

        {/* Locked PIN Unlock Form */}
        {vaultStatus.isLocked ? (
          <form
            onSubmit={handleUnlockVault}
            className="rounded-xl bg-[var(--surface-elevated)] p-3.5 border border-border/40 space-y-3"
          >
            <p className="text-xs font-bold text-foreground flex items-center gap-1.5">
              <Lock className="w-4 h-4 text-[var(--warning-ink)]" />
              الخزنة مقفلة برمز PIN. أدخل الرمز لفتح مفتاح الـ AI وتليجرام:
            </p>
            <div className="space-y-1.5">
              <label
                htmlFor="vault-unlock-pin"
                className="block text-xs font-extrabold text-foreground"
              >
                رمز فتح الخزنة (PIN)
              </label>
              <input
                id="vault-unlock-pin"
                type="password"
                autoComplete="current-password"
                value={unlockPinInput}
                onChange={(e) => setUnlockPinInput(e.target.value)}
                placeholder="أدخل رمز الـ PIN..."
                className="w-full min-h-[42px] rounded-xl border border-border bg-card px-3 py-2 text-sm font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <button
                type="submit"
                className="min-h-[40px] px-4 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-black cursor-pointer inline-flex items-center gap-1.5"
              >
                <Unlock className="w-4 h-4" />
                <span>فتح الخزنة</span>
              </button>
              <button
                type="button"
                onClick={handleEraseVault}
                className="min-h-[40px] px-3 py-1.5 rounded-xl bg-destructive/15 text-[var(--coral-ink)] text-xs font-bold cursor-pointer inline-flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>مسح وإعادة تعيين</span>
              </button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSaveVault} className="space-y-3.5">
            {/* Built-in Cloud Auto-Router Pool Overview */}
            {(unlockedVault?.cloudKeys?.length ?? 0) > 0 && (
              <div className="rounded-xl border border-border/50 bg-[var(--surface-elevated)] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-black text-foreground">
                    الموجه السحابي التلقائي (Auto-Router Pool • {unlockedVault?.cloudKeys?.length})
                  </span>
                  <button
                    type="button"
                    onClick={handleClearApiKey}
                    className="text-[10px] font-bold text-[var(--coral-ink)] underline cursor-pointer"
                  >
                    مسح كل المفاتيح
                  </button>
                </div>
                <div className="space-y-1.5">
                  {buildOrderedCloudPool(unlockedVault).map((entry, idx) => {
                    const hasRemoteBase = Boolean(
                      entry.baseUrl && !isLocalhostUrl(entry.baseUrl),
                    );
                    const hasLiveTunnel =
                      entry.provider === "freellmapi" && Boolean(tunnelInfo?.url);
                    const waitingForTunnel =
                      entry.provider === "freellmapi" &&
                      !hasRemoteBase &&
                      !hasLiveTunnel;
                    return (
                      <div
                        key={entry.id}
                        className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px] border ${
                          waitingForTunnel
                            ? "border-[var(--coral-ink)]/40 bg-destructive/10"
                            : "border-emerald-500/30 bg-card"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="font-black text-foreground flex items-center gap-1.5 flex-wrap">
                            <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-mono">
                              #{idx + 1}
                            </span>
                            <span>{entry.provider.toUpperCase()}</span>
                            <span className="font-mono text-[10px] text-muted-foreground">
                              ••••{entry.apiKey.slice(-4)}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-primary/15 text-primary-dark text-[10px] font-mono">
                              {entry.model || "auto"}
                            </span>
                            {hasLiveTunnel && (
                              <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                                (متصل عبر النفق السحابي للموبايل)
                              </span>
                            )}
                            {waitingForTunnel && (
                              <span className="text-[10px] font-bold text-[var(--coral-ink)]">
                                (بانتظار نفق الكمبيوتر — يعمل محلياً على الجهاز)
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRemovePoolKey(entry.id)}
                          className="text-[10px] font-black text-[var(--coral-ink)] hover:underline shrink-0 cursor-pointer"
                        >
                          حذف
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Quick guide for 24/7 free cloud keys */}
            <div className="rounded-xl border border-primary/25 bg-primary/5 p-2.5 text-[11px] font-semibold text-foreground space-y-1">
              <p className="font-black text-primary-dark">
                أضف مفتاح سحابي مجاني ليعمل من الموبايل والكمبيوتر 24/7 (بدون localhost):
              </p>
              <div className="flex flex-wrap gap-2 text-[10px] font-bold">
                <a
                  href="https://aistudio.google.com/apikey"
                  target="_blank"
                  rel="noreferrer"
                  className="underline text-primary-dark"
                >
                  Google Gemini (AIza...) ↗
                </a>
                <a
                  href="https://console.groq.com/keys"
                  target="_blank"
                  rel="noreferrer"
                  className="underline text-primary-dark"
                >
                  Groq Cloud (gsk_...) ↗
                </a>
                <a
                  href="https://openrouter.ai/keys"
                  target="_blank"
                  rel="noreferrer"
                  className="underline text-primary-dark"
                >
                  OpenRouter (sk-or-v1-...) ↗
                </a>
              </div>
            </div>

            {/* Provider */}
            <div className="space-y-1.5">
              <label
                htmlFor="agent-provider"
                className="block text-xs font-extrabold text-foreground"
              >
                إضافة / تحديث مزود في الموجه السحابي
              </label>
              <select
                id="agent-provider"
                value={provider}
                onChange={(e) => {
                  const next = e.target.value as AiProviderId;
                  setProvider(next);
                  setModel(defaultModelForProvider(next));
                  if (next !== "auto-cloud") {
                    setBaseUrl(defaultBaseUrlForProvider(next));
                  }
                }}
                className="w-full min-h-[42px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-2 text-xs sm:text-sm font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
              >
                <option value="gemini">
                  Google Gemini — سحابي مجاني 24/7 (اختيار النموذج: auto)
                </option>
                <option value="groq">
                  Groq Cloud — سحابي فائق السرعة مجاني (اختيار النموذج: auto)
                </option>
                <option value="openrouter">
                  OpenRouter — نماذج متعددة مجانية (اختيار النموذج: auto)
                </option>
                <option value="openai-compatible">
                  OpenAI-Compatible (OpenAI / DeepSeek / Endpoint مخصص)
                </option>
                <option value="freellmapi">
                  FreeLLMAPI — خادم محلي أو رابط Tunnel (127.0.0.1:31416)
                </option>
              </select>
            </div>

            {/* API Key (never pre-populated plaintext) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="agent-api-key"
                  className="text-xs font-extrabold text-foreground"
                >
                  مفتاح API (API Key)
                </label>
                {unlockedVault?.apiKey ? (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    محفوظ (••••{unlockedVault.apiKey.slice(-4)})
                    <button
                      type="button"
                      onClick={handleClearApiKey}
                      className="text-[var(--coral-ink)] underline mr-1 cursor-pointer"
                    >
                      حذف
                    </button>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[11px] font-bold text-muted-foreground">
                    <AlertCircle className="w-3.5 h-3.5" />
                    غير محفوظ (وضع 0 توكنز فقط)
                  </span>
                )}
              </div>
              <div className="relative">
                <input
                  id="agent-api-key"
                  type={showApiKey ? "text" : "password"}
                  autoComplete="off"
                  spellCheck={false}
                  dir="ltr"
                  value={apiKeyInput}
                  onChange={(e) => {
                    const val = e.target.value;
                    setApiKeyInput(val);
                    const inferred = inferProviderFromKey(val.trim());
                    if (inferred) {
                      setProvider(inferred.provider);
                      setModel(inferred.model);
                      if (inferred.baseUrl || inferred.provider === "gemini") {
                        setBaseUrl(inferred.baseUrl);
                      }
                      setDetectedLabel(inferred.label);
                    } else {
                      setDetectedLabel(null);
                    }
                  }}
                  placeholder={
                    unlockedVault?.apiKey
                      ? "ألصق مفتاحاً إضافياً (Gemini / Groq / OpenRouter) لإضافته للموجه التلقائي..."
                      : "ألصق مفتاح AIza... أو gsk_... أو sk-or-v1-... هنا"
                  }
                  className="w-full min-h-[42px] rounded-xl border border-border bg-[var(--surface-elevated)] pl-10 pr-3 py-2 text-xs sm:text-sm font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                {detectedLabel && (
                  <p className="mt-1 text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                    ✓ تم التعرف تلقائياً على المزود: {detectedLabel}
                  </p>
                )}
                <button
                  type="button"
                  onClick={() => setShowApiKey((v) => !v)}
                  className="absolute left-2 top-1/2 -translate-y-1/2 p-1.5 text-muted-foreground hover:text-foreground cursor-pointer"
                  aria-label={showApiKey ? "إخفاء المفتاح" : "إظهار الإدخال"}
                >
                  {showApiKey ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {/* Model + Presets */}
            <div className="grid sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label
                  htmlFor="agent-model"
                  className="block text-xs font-extrabold text-foreground"
                >
                  النموذج (Model)
                </label>
                <input
                  id="agent-model"
                  type="text"
                  dir="ltr"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="gemini-2.5-flash"
                  className="w-full min-h-[40px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs sm:text-sm font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {MODEL_PRESETS[provider].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setModel(preset)}
                      className={`px-2 py-0.5 rounded-md text-[10px] font-mono border cursor-pointer ${
                        model === preset
                          ? "bg-primary/20 border-primary text-primary-dark font-bold"
                          : "bg-card border-border/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="agent-base-url"
                  className="block text-xs font-extrabold text-foreground"
                >
                  Base URL (اختياري لـ OpenAI-Compatible)
                </label>
                <input
                  id="agent-base-url"
                  type="url"
                  dir="ltr"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={
                    provider === "freellmapi"
                      ? DEFAULT_FREELLM_BASE_URL
                      : "https://api.openai.com/v1"
                  }
                  className="w-full min-h-[40px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs sm:text-sm font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                {provider === "freellmapi" && (
                  <p className="text-[10px] font-semibold text-muted-foreground leading-relaxed">
                    يعمل تلقائياً مع FreeLLMAPI على {DEFAULT_FREELLM_BASE_URL} بنموذج{" "}
                    <span className="font-mono font-bold">auto</span>
                    {tunnelInfo?.url ? (
                      <>
                        {" "}
                        — النفق السحابي للموبايل متصل الآن:{" "}
                        <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400">
                          {tunnelInfo.url}
                        </span>
                      </>
                    ) : (
                      " (يتم مزامنة رابط النفق السحابي تلقائياً عند تشغيل الكمبيوتر)."
                    )}
                  </p>
                )}
              </div>
            </div>

            {/* Telegram Settings (local-only) */}
            <div className="rounded-xl bg-[var(--surface-elevated)] p-3 border border-border/40 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-black text-foreground flex items-center gap-1.5">
                  <Send className="w-3.5 h-3.5 text-sky-500" />
                  إشعارات تليجرام (محلي فقط)
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    disabled={fetchingChatId}
                    onClick={handleAutoDetectTelegramChatId}
                    className="min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <span>
                      {fetchingChatId ? "جاري الجلب..." : "جلب Chat ID تلقائياً"}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={testingTelegram}
                    onClick={handleTestTelegram}
                    className="min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/50 hover:border-sky-500 text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3 h-3 text-sky-500" />
                    <span>{testingTelegram ? "جاري الاختبار..." : "اختبار تليجرام"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={testingTelegramMgmt}
                    onClick={handleTestTelegramMgmt}
                    className="min-h-[32px] px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-card border border-border/50 hover:border-sky-500 text-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Send className="w-3 h-3 text-sky-500" />
                    <span>
                      {testingTelegramMgmt
                        ? "جاري الاختبار..."
                        : "اختبار رسالة للإدارة"}
                    </span>
                  </button>
                </div>
              </div>

              <div className="grid sm:grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="agent-tg-token"
                      className="text-[11px] font-extrabold text-foreground"
                    >
                      Telegram Bot Token
                    </label>
                    {unlockedVault?.telegramBotToken && (
                      <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                        محفوظ (••••{unlockedVault.telegramBotToken.slice(-4)})
                      </span>
                    )}
                  </div>
                  <div className="relative">
                    <input
                      id="agent-tg-token"
                      type={showTgToken ? "text" : "password"}
                      autoComplete="off"
                      dir="ltr"
                      value={tgTokenInput}
                      onChange={(e) => setTgTokenInput(e.target.value)}
                      placeholder={
                        unlockedVault?.telegramBotToken
                          ? "اتركه فارغاً للإبقاء على التوكن..."
                          : "123456:AA..."
                      }
                      className="w-full min-h-[38px] rounded-lg border border-border bg-card pl-8 pr-2.5 py-1.5 text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                    <button
                      type="button"
                      onClick={() => setShowTgToken((v) => !v)}
                      className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                      aria-label={showTgToken ? "إخفاء التوكن" : "إظهار الإدخال"}
                    >
                      {showTgToken ? (
                        <EyeOff className="w-3.5 h-3.5" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="agent-tg-chat-id"
                    className="block text-[11px] font-extrabold text-foreground"
                  >
                    Telegram Chat ID
                  </label>
                  <input
                    id="agent-tg-chat-id"
                    type="text"
                    dir="ltr"
                    value={tgChatId}
                    onChange={(e) => setTgChatId(e.target.value)}
                    placeholder="-1001234567890"
                    className="w-full min-h-[38px] rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="agent-tg-mgmt-chat-id"
                  className="block text-[11px] font-extrabold text-foreground"
                >
                  Telegram Chat ID للإدارة (اختياري — تُرسل له نفس الرسائل
                  التلقائية على حسابه الشخصي)
                </label>
                <input
                  id="agent-tg-mgmt-chat-id"
                  type="text"
                  dir="ltr"
                  value={tgMgmtChatId}
                  onChange={(e) => setTgMgmtChatId(e.target.value)}
                  placeholder="اتركه فارغاً لو الرسائل ليك إنت بس"
                  className="w-full min-h-[38px] rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                <p className="text-[11px] text-muted-foreground">
                  أول ما تدخل الـ Chat ID بتاع الإدارة وتدوس حفظ، هتتبعتله
                  رسالة اختبار فوراً زي ما حصل مع الـ Chat ID بتاعك.
                </p>
              </div>
            </div>

            {/* Token Budget Cap + Usage Bar */}
            <div className="rounded-xl bg-[var(--surface-elevated)] p-3 border border-border/40 space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <label
                  htmlFor="agent-token-cap"
                  className="text-xs font-extrabold text-foreground flex items-center gap-1.5"
                >
                  <Gauge className="w-4 h-4 text-primary" />
                  <span>الحد اليومي للتوكنز (Daily Token Cap)</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="agent-token-cap"
                    type="number"
                    min={0}
                    step={5000}
                    dir="ltr"
                    value={dailyTokenCap}
                    onChange={(e) => setDailyTokenCap(Number(e.target.value))}
                    className="w-28 min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono font-bold text-foreground tabular-nums"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      resetDailyTokenUsage();
                      setTokenUsage(getDailyTokenUsage());
                      toast.success("تم تصفير عداد استهلاك اليوم");
                    }}
                    className="text-[11px] font-bold text-primary hover:underline cursor-pointer"
                  >
                    تصفير اليوم
                  </button>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between text-[11px] font-bold tabular-nums">
                  <span className="text-muted-foreground">
                    استهلاك اليوم ({tokenUsage.requests} طلب)
                  </span>
                  <span className="text-foreground">
                    {fmtNumber(tokenUsage.totalTokens)} /{" "}
                    {dailyTokenCap > 0 ? fmtNumber(dailyTokenCap) : "غير محدود"}
                  </span>
                </div>
                <div className="h-2 rounded-full bg-card border border-border/30 overflow-hidden">
                  <div
                    className={`h-full transition-all ${
                      usagePct >= 90
                        ? "bg-[var(--coral-ink)]"
                        : usagePct >= 70
                          ? "bg-accent"
                          : "bg-primary"
                    }`}
                    style={{ width: `${usagePct}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Optional PIN Lock */}
            <div className="rounded-xl bg-[var(--surface-elevated)] p-3 border border-border/40 space-y-2">
              <label
                htmlFor="agent-vault-pin"
                className="block text-xs font-extrabold text-foreground"
              >
                {vaultStatus.mode === "pin"
                  ? "تغيير رمز PIN (اختياري)"
                  : "تعيين رمز PIN لحماية الخزنة (اختياري، 4 خانات+)"}
              </label>
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  id="agent-vault-pin"
                  type="password"
                  autoComplete="new-password"
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value)}
                  placeholder="اتركه فارغاً للاستمرار بتشفير الجهاز التلقائي"
                  className="flex-1 min-w-[180px] min-h-[38px] rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-bold text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                />
                {vaultStatus.hasVault && pinInput.trim().length >= 4 && (
                  <button
                    type="button"
                    onClick={handleEnableOrUpdatePin}
                    className="min-h-[38px] px-3 rounded-lg bg-card border border-primary text-primary-dark text-xs font-extrabold cursor-pointer"
                  >
                    تفعيل PIN
                  </button>
                )}
                {vaultStatus.mode === "pin" && (
                  <>
                    <button
                      type="button"
                      onClick={handleLockVault}
                      className="min-h-[38px] px-3 rounded-lg bg-card border border-border text-xs font-bold text-foreground cursor-pointer"
                    >
                      قفل الآن
                    </button>
                    <button
                      type="button"
                      onClick={handleRemovePin}
                      className="min-h-[38px] px-3 rounded-lg bg-destructive/10 text-[var(--coral-ink)] text-xs font-bold cursor-pointer"
                    >
                      إلغاء PIN
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Vault Submit Row */}
            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="submit"
                disabled={savingVault}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs sm:text-sm font-black inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-xs"
              >
                <Save className="w-4 h-4" />
                <span>{savingVault ? "جاري الحفظ..." : "حفظ الخزنة المحلية"}</span>
              </button>

              {vaultStatus.hasVault && (
                <button
                  type="button"
                  onClick={handleEraseVault}
                  className="min-h-[42px] px-3 py-2 rounded-xl bg-destructive/12 text-[var(--coral-ink)] text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>مسح الخزنة</span>
                </button>
              )}
            </div>
          </form>
        )}
      </section>

      {/* Section 2: Synced Non-Secret Pricing Config */}
      <section className="rounded-2xl border border-border/50 bg-card p-4 space-y-4 shadow-xs">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-accent/20 text-[var(--warning-ink)]">
              <Sliders className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black text-foreground">
                قواعد فحص الأسعار والانحرافات (متزامنة)
              </h3>
              <p className="text-[11px] font-semibold text-muted-foreground">
                إعدادات غير سرية تتزامن تلقائياً بين الكمبيوتر والموبايل.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() =>
              setPricingConfig({
                ...DEFAULT_PRICE_RANGE_CONFIG,
                overrides: {},
              })
            }
            className="min-h-[34px] px-2.5 py-1 rounded-lg bg-[var(--surface-elevated)] border border-border/40 text-[11px] font-bold text-foreground inline-flex items-center gap-1 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>استعادة الافتراضي</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          <div className="space-y-1">
            <label
              htmlFor="cfg-deviation-pct"
              className="block text-[11px] font-extrabold text-foreground"
            >
              نسبة الانحراف %
            </label>
            <input
              id="cfg-deviation-pct"
              type="number"
              min={0}
              max={100}
              step={0.5}
              dir="ltr"
              value={pricingConfig.deviationPct}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  deviationPct: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="cfg-short-days"
              className="block text-[11px] font-extrabold text-foreground"
            >
              النافذة القصيرة (يوم)
            </label>
            <input
              id="cfg-short-days"
              type="number"
              min={1}
              max={90}
              dir="ltr"
              value={pricingConfig.shortWindowDays}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  shortWindowDays: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="cfg-long-days"
              className="block text-[11px] font-extrabold text-foreground"
            >
              النافذة الطويلة (يوم)
            </label>
            <input
              id="cfg-long-days"
              type="number"
              min={7}
              max={365}
              dir="ltr"
              value={pricingConfig.longWindowDays}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  longWindowDays: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="cfg-wholesale-kg"
              className="block text-[11px] font-extrabold text-foreground"
            >
              حد الجملة (كجم)
            </label>
            <input
              id="cfg-wholesale-kg"
              type="number"
              min={1}
              step={100}
              dir="ltr"
              value={pricingConfig.wholesaleThresholdKg}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  wholesaleThresholdKg: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="cfg-market-shift"
              className="block text-[11px] font-extrabold text-foreground"
            >
              تحرك السوق الجماعي %
            </label>
            <input
              id="cfg-market-shift"
              type="number"
              min={10}
              max={100}
              dir="ltr"
              value={pricingConfig.marketShiftThresholdPct}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  marketShiftThresholdPct: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>

          <div className="space-y-1">
            <label
              htmlFor="cfg-min-line"
              className="block text-[11px] font-extrabold text-foreground"
            >
              أدنى مبلغ للبند (ج.م)
            </label>
            <input
              id="cfg-min-line"
              type="number"
              min={0}
              step={100}
              dir="ltr"
              value={pricingConfig.minLineAmount}
              onChange={(e) =>
                setPricingConfig((p) => ({
                  ...p,
                  minLineAmount: Number(e.target.value),
                }))
              }
              className="w-full min-h-[38px] rounded-xl border border-border bg-[var(--surface-elevated)] px-3 py-1.5 text-xs font-mono font-bold text-foreground tabular-nums"
            />
          </div>
        </div>

        {/* Per-Product Manual Min/Max Override Editor */}
        <div className="rounded-xl bg-[var(--surface-elevated)] p-3 border border-border/40 space-y-3">
          <h4 className="text-xs font-black text-foreground">
            نطاقات سعر مخصصة للأصناف (Manual Overrides)
          </h4>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <div className="col-span-2 sm:col-span-3 space-y-1">
              <label
                htmlFor="override-product-name"
                className="block text-[11px] font-bold text-foreground"
              >
                الصنف
              </label>
              <input
                id="override-product-name"
                list="agent-pricing-products-list"
                value={overrideProduct}
                onChange={(e) => setOverrideProduct(e.target.value)}
                placeholder="مثال: ذرة صفراء أو علف تسمين النور"
                className="w-full min-h-[36px] rounded-lg border border-border bg-card px-2.5 py-1 text-xs font-bold text-foreground"
              />
              <datalist id="agent-pricing-products-list">
                {TARGET_PRICING_PRODUCTS.map((prod) => (
                  <option key={prod} value={prod} />
                ))}
                <option value="علف تسمين النور" />
                <option value="علف النور حلاب" />
                <option value="صويا فولفات" />
              </datalist>
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-min-price"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                أدنى سعر عام
              </label>
              <input
                id="override-min-price"
                type="number"
                step={0.1}
                min={0}
                dir="ltr"
                value={overrideMin}
                onChange={(e) => setOverrideMin(e.target.value)}
                placeholder="15.0"
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono tabular-nums text-foreground"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-max-price"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                أعلى سعر عام
              </label>
              <input
                id="override-max-price"
                type="number"
                step={0.1}
                min={0}
                dir="ltr"
                value={overrideMax}
                onChange={(e) => setOverrideMax(e.target.value)}
                placeholder="17.5"
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono tabular-nums text-foreground"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-dev-pct"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                انحراف مخصص %
              </label>
              <input
                id="override-dev-pct"
                type="number"
                step={0.5}
                min={0}
                max={100}
                dir="ltr"
                value={overrideDevPct}
                onChange={(e) => setOverrideDevPct(e.target.value)}
                placeholder="3"
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono tabular-nums text-foreground"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-wh-min"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                أدنى سعر جملة
              </label>
              <input
                id="override-wh-min"
                type="number"
                step={0.1}
                min={0}
                dir="ltr"
                value={overrideWholesaleMin}
                onChange={(e) => setOverrideWholesaleMin(e.target.value)}
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono tabular-nums text-foreground"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-wh-max"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                أعلى سعر جملة
              </label>
              <input
                id="override-wh-max"
                type="number"
                step={0.1}
                min={0}
                dir="ltr"
                value={overrideWholesaleMax}
                onChange={(e) => setOverrideWholesaleMax(e.target.value)}
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs font-mono tabular-nums text-foreground"
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="override-note"
                className="block text-[10px] font-bold text-muted-foreground"
              >
                ملاحظة
              </label>
              <input
                id="override-note"
                type="text"
                value={overrideNote}
                onChange={(e) => setOverrideNote(e.target.value)}
                placeholder="سبب التعديل"
                className="w-full min-h-[34px] rounded-lg border border-border bg-card px-2 py-1 text-xs text-foreground"
              />
            </div>
          </div>

          <button
            type="button"
            onClick={handleAddOrUpdateOverride}
            className="min-h-[36px] px-3 py-1 rounded-lg bg-card border border-primary/50 hover:bg-primary/10 text-primary-dark text-xs font-extrabold inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>إضافة / تحديث قاعدة الصنف</span>
          </button>

          {Object.keys(pricingConfig.overrides).length > 0 && (
            <div className="space-y-1.5 pt-1">
              {Object.entries(pricingConfig.overrides).map(([prod, ov]) => (
                <div
                  key={prod}
                  className="flex items-center justify-between gap-2 rounded-lg bg-card border border-border/30 px-2.5 py-1.5 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-black text-foreground">{prod}</span>
                    <span className="text-[11px] text-muted-foreground mr-2 tabular-nums">
                      {[
                        ov.minPrice !== undefined
                          ? `أدنى: ${ov.minPrice}`
                          : null,
                        ov.maxPrice !== undefined
                          ? `أعلى: ${ov.maxPrice}`
                          : null,
                        ov.wholesaleMinPrice !== undefined
                          ? `جملة أدنى: ${ov.wholesaleMinPrice}`
                          : null,
                        ov.wholesaleMaxPrice !== undefined
                          ? `جملة أعلى: ${ov.wholesaleMaxPrice}`
                          : null,
                        ov.deviationPct !== undefined
                          ? `±${ov.deviationPct}%`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" | ")}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteOverride(prod)}
                    className="p-1 text-[var(--coral-ink)] hover:bg-destructive/10 rounded-md cursor-pointer"
                    title="حذف القاعدة"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          disabled={savingPricing}
          onClick={handleSavePricingConfig}
          className="min-h-[42px] px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs sm:text-sm font-black inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shadow-xs"
        >
          <Save className="w-4 h-4" />
          <span>
            {savingPricing ? "جاري المزامنة..." : "حفظ ومزامنة إعدادات التسعير"}
          </span>
        </button>
      </section>

      {/* Section: Local-only query log (point 7) — last 100 queries, on-device only */}
      <section className="rounded-2xl border border-border/50 bg-card p-4 space-y-3 shadow-xs">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-primary/15 text-primary">
              <ListChecks className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black text-foreground">
                سجل استعلامات البوت (محلي فقط)
              </h3>
              <p className="text-[11px] font-semibold text-muted-foreground">
                آخر {queryLog.length} استعلام — المسار والأداة والموديل والتوكنز
                والزمن. محفوظ على الجهاز فقط ولا يُزامَن.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setQueryLog(readAgentQueryLog());
                setShowQueryLog((v) => !v);
              }}
              className="min-h-[38px] px-2.5 py-1 rounded-xl text-xs font-extrabold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
            >
              {showQueryLog ? "إخفاء" : "عرض"}
            </button>
            <button
              type="button"
              onClick={() => {
                clearAgentQueryLog();
                setQueryLog([]);
                toast.success("تم مسح سجل الاستعلامات");
              }}
              className="min-h-[38px] px-2.5 py-1 rounded-xl text-xs font-extrabold bg-card border border-border/50 hover:border-destructive text-foreground inline-flex items-center gap-1 cursor-pointer"
              title="مسح سجل الاستعلامات المحلي"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>مسح</span>
            </button>
          </div>
        </div>
        {showQueryLog &&
          (queryLog.length === 0 ? (
            <p className="text-xs font-semibold text-muted-foreground">
              لا توجد استعلامات مسجلة بعد.
            </p>
          ) : (
            <div className="space-y-1.5 max-h-72 overflow-y-auto">
              {[...queryLog].reverse().map((entry, idx) => (
                <div
                  key={`${entry.ts}-${idx}`}
                  className="rounded-xl border border-border/40 bg-[var(--surface-elevated)] px-3 py-2 text-[11px] font-semibold text-foreground"
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-black">{entry.question}</span>
                    <span className="text-muted-foreground">
                      {new Date(entry.ts).toLocaleString("en-GB", {
                        hour: "2-digit",
                        minute: "2-digit",
                        day: "2-digit",
                        month: "2-digit",
                      })}
                    </span>
                  </div>
                  <div className="text-muted-foreground mt-0.5">
                    المسار: {entry.path}
                    {entry.section ? ` • القسم: ${entry.section}` : ""}
                    {entry.model ? ` • الموديل: ${entry.model}` : ""}
                    {entry.tokens !== undefined
                      ? ` • التوكنز: ${entry.tokens}`
                      : ""}
                    {` • الزمن: ${entry.latencyMs}ms`}
                    {entry.errorCode ? ` • خطأ: ${entry.errorCode}` : ""}
                  </div>
                </div>
              ))}
            </div>
          ))}
      </section>

      {/* Section: Unified shared long-term memory — ONE memory for everyone */}
      <section className="rounded-2xl border border-border/50 bg-card p-4 space-y-3 shadow-xs">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <div className="p-2 rounded-xl bg-primary/15 text-primary">
              <ListChecks className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black text-foreground">
                الذاكرة الطويلة المشتركة ({facts.length} حقيقة)
              </h3>
              <p className="text-[11px] font-semibold text-muted-foreground">
                ذاكرة واحدة موحدة لكل من يفتح التقرير — أي تصحيح يُحفظ هنا
                يتعلمه البوت عند الجميع. لا تحفظ أبداً أرقام بطاقات أو مفاتيح
                أو كلمات سر.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowFacts((v) => !v)}
            className="min-h-[38px] px-2.5 py-1 rounded-xl text-xs font-extrabold bg-card border border-border/50 hover:border-primary text-foreground inline-flex items-center gap-1 cursor-pointer"
          >
            {showFacts ? "إخفاء" : "عرض"}
          </button>
        </div>
        {showFacts && (
          <div className="space-y-3">
            <form onSubmit={handleAddFact} className="flex gap-2 flex-wrap">
              <input
                value={newFactText}
                onChange={(e) => setNewFactText(e.target.value)}
                placeholder="مثال: الحمد = الحمد للاعلاف"
                className="flex-1 min-w-[180px] rounded-xl border border-border/50 bg-background px-3 py-2 text-xs font-semibold text-foreground"
              />
              <select
                value={newFactKind}
                onChange={(e) =>
                  setNewFactKind(e.target.value as LongMemoryFactKind)
                }
                className="rounded-xl border border-border/50 bg-background px-2 py-2 text-xs font-bold text-foreground"
              >
                <option value="customer-alias">اسم عميل</option>
                <option value="correction">تصحيح</option>
                <option value="preference">تفضيل</option>
                <option value="price-note">ملاحظة سعر</option>
              </select>
              <button
                type="submit"
                disabled={savingFact}
                className="min-h-[38px] px-3 py-1 rounded-xl text-xs font-extrabold bg-primary text-primary-foreground inline-flex items-center gap-1 cursor-pointer disabled:opacity-60"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{savingFact ? "جاري الحفظ..." : "حفظ حقيقة"}</span>
              </button>
            </form>
            {facts.length === 0 ? (
              <p className="text-xs font-semibold text-muted-foreground">
                لا توجد حقائق محفوظة بعد. علّم البوت من زر «الإجابة غلط» في
                المحادثة، أو أضف حقيقة من هنا.
              </p>
            ) : (
              <div className="space-y-1.5 max-h-72 overflow-y-auto">
                {facts.map((fact) => (
                  <div
                    key={fact.id}
                    className="rounded-xl border border-border/40 bg-[var(--surface-elevated)] px-3 py-2 text-[11px] font-semibold text-foreground flex items-start justify-between gap-2"
                  >
                    <div>
                      <span className="font-black">{fact.text}</span>
                      <div className="text-muted-foreground mt-0.5">
                        {kindLabel(fact.kind)} •{" "}
                        {new Date(fact.updatedAt).toLocaleString("en-GB", {
                          hour: "2-digit",
                          minute: "2-digit",
                          day: "2-digit",
                          month: "2-digit",
                        })}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteFact(fact.id)}
                      className="shrink-0 rounded-lg border border-border/50 px-2 py-1 text-[11px] font-extrabold hover:border-destructive inline-flex items-center gap-1 cursor-pointer"
                      title="حذف هذه الحقيقة من الذاكرة المشتركة"
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>حذف</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
            {proposals.length > 0 && (
              <div className="rounded-xl border border-border/40 bg-[var(--surface-elevated)] p-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <h4 className="text-xs font-black text-foreground">
                    مقترحات اختبار انحدار (من تصحيحات «الإجابة غلط») — محلية
                    فقط، لا تُضاف للاختبارات تلقائياً
                  </h4>
                  <button
                    type="button"
                    onClick={() => {
                      clearRegressionProposals();
                      setProposals([]);
                    }}
                    className="rounded-lg border border-border/50 px-2 py-1 text-[11px] font-extrabold hover:border-destructive inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>مسح المقترحات</span>
                  </button>
                </div>
                <div className="space-y-1 mt-2">
                  {proposals.map((p, idx) => (
                    <p
                      key={`${p.ts}-${idx}`}
                      className="text-[11px] font-semibold text-muted-foreground"
                    >
                      «{p.question}» ← {p.correction}
                    </p>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
