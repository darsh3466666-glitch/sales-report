#!/usr/bin/env tsx
/**
 * telegram_bot_bridge.ts — Two-way Telegram interface ("أصيل") wired directly
 * into the report's own TypeScript Agent Engine (askAgent + reviewInvoiceImagesWithAgent).
 *
 * Telegram is strictly the UI layer; all data, pricing baselines, arithmetic checks,
 * SQLite source DB queries, and LLM reasoning run in the exact same engine as the report.
 */
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyNodeLiveState,
  getAgentDigest,
  initAgentDataHub,
  refreshAgentSection,
} from "../src/lib/agent/data-hub";
import {
  askAgent,
  reviewInvoiceImagesWithAgent,
} from "../src/lib/agent/hybrid-router";
import type {
  AgentChatHistoryItem,
  AgentImageInput,
  AgentQueryResult,
  CloudKeyEntry,
  ExportTableSpec,
  LocalSecretsVault,
} from "../src/lib/agent/types";
import {
  deleteLongMemoryFactInFirestore,
  loadWatcherLiveState,
  REPO_ROOT,
  saveLongMemoryFactInFirestore,
  type WatcherLiveState,
} from "./lib/firestore-rest";
import type { LongMemoryFactKind } from "../src/lib/agent/long-memory";
import { renderTableSpecToPngBuffer } from "./lib/render-table-png";

dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

const __filename = fileURLToPath(import.meta.url);
const SELF_MTIME_SEC = fs.existsSync(__filename)
  ? fs.statSync(__filename).mtimeMs / 1000
  : 0;

const TELEGRAM_CONFIG_FILE = path.join(REPO_ROOT, "watcher_telegram.json");
const ENV_FILE = path.join(REPO_ROOT, ".env");
const LOG_FILE = path.join(REPO_ROOT, "watcher.log");
const HEARTBEAT_FILE = path.join(REPO_ROOT, ".tg_bot_heartbeat");
const LOCK_FILE = path.join(REPO_ROOT, ".tg_bot.lock");
const SESSIONS_FILE = path.join(REPO_ROOT, ".telegram_bot_sessions.json");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");

const WATCHED_DATA_FILES = [
  "sales_data.json",
  "cashflow_data.json",
  "cashflow_config.json",
  "inventory_data.json",
];

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const ALLOWED_DOCUMENT_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const ALBUM_DEBOUNCE_MS = 2800;
const ALBUM_MAX_WAIT_MS = 6000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const LIVE_STATE_TTL_MS = 60_000;
const TELEGRAM_TEXT_MAX = 3900;
const TELEGRAM_CAPTION_MAX = 980;
const MAX_CHAT_HISTORY = 12;
const MAX_STORED_INVOICES = 15;
const MAX_STORED_BUTTON_PROMPTS = 30;

export interface TelegramBridgeConfig {
  botToken: string;
  allowedChatIds: Set<string>;
  allowedUserIds: Set<string>;
  vault: LocalSecretsVault;
}

export interface StoredInvoiceContext {
  shortId: string;
  partyName: string | null;
  productNames: string[];
  invoiceType: "sales" | "purchase" | "unknown";
  invoiceDate: string | null;
  invoiceNumber: string | null;
  printedTotal: number | null;
  expectedNetTotal: number | null;
  createdAt: string;
}

export interface ChatSessionState {
  history: AgentChatHistoryItem[];
  invoicesById: Record<string, StoredInvoiceContext>;
  invoiceOrder: string[];
  buttonPrompts: Record<string, string[]>;
  buttonPromptOrder: string[];
}

export interface BridgeSessionsRoot {
  lastUpdateOffset: number;
  chats: Record<string, ChatSessionState>;
}

export interface InlineButtonSpec {
  text: string;
  callback_data: string;
}

interface PendingAlbum {
  chatId: string;
  fromId: string;
  firstSeenAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  items: Array<{
    fileId: string;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
    fileSize?: number;
  }>;
  captions: string[];
  rejectedNotices: string[];
}

function log(msg: string): void {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const line = `[${ts}] [TelegramBot] ${msg}`;
  console.error(line);
  try {
    fs.appendFileSync(LOG_FILE, `${line}\n`, "utf8");
  } catch {
    // ignore log append errors
  }
}

function parseDotEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      let v = trimmed.slice(eq + 1).trim();
      if (
        (v.startsWith('"') && v.endsWith('"')) ||
        (v.startsWith("'") && v.endsWith("'"))
      ) {
        v = v.slice(1, -1);
      }
      out[k] = v;
    }
  } catch {
    // ignore malformed .env lines
  }
  return out;
}

export function loadTelegramBridgeConfig(): TelegramBridgeConfig | null {
  if (!fs.existsSync(TELEGRAM_CONFIG_FILE)) return null;
  try {
    const raw = JSON.parse(
      fs.readFileSync(TELEGRAM_CONFIG_FILE, "utf8"),
    ) as Record<string, unknown>;
    const botToken = String(raw.telegram_bot_token || "").trim();
    if (!botToken || botToken.startsWith("PASTE_")) return null;

    const allowedChatIds = new Set<string>();
    for (const key of ["telegram_chat_id", "telegram_management_chat_id"]) {
      const val = String(raw[key] ?? "").trim();
      if (val && !val.startsWith("PASTE_")) {
        allowedChatIds.add(val);
      }
    }
    if (allowedChatIds.size === 0) return null;

    const allowedUserIds = new Set<string>();
    const rawUsers = raw.telegram_allowed_user_ids;
    if (Array.isArray(rawUsers)) {
      for (const u of rawUsers) {
        const s = String(u ?? "").trim();
        if (s && !s.startsWith("PASTE_")) allowedUserIds.add(s);
      }
    } else if (typeof rawUsers === "string" || typeof rawUsers === "number") {
      for (const part of String(rawUsers).split(",")) {
        const s = part.trim();
        if (s && !s.startsWith("PASTE_")) allowedUserIds.add(s);
      }
    }

    const envVars = parseDotEnv(ENV_FILE);
    const freellmKey = (
      process.env.FREELLM_API_KEY ||
      envVars.FREELLM_API_KEY ||
      envVars.VITE_FREELLM_API_KEY ||
      ""
    ).trim();
    const freellmBaseUrl = (
      process.env.FREELLM_BASE_URL ||
      envVars.FREELLM_BASE_URL ||
      envVars.VITE_FREELLM_BASE_URL ||
      "http://127.0.0.1:31416/v1"
    ).trim();
    const geminiKey = (
      process.env.GEMINI_API_KEY ||
      envVars.GEMINI_API_KEY ||
      ""
    ).trim();

    const cloudKeys: CloudKeyEntry[] = [];
    if (freellmKey) {
      cloudKeys.push({
        id: "node_freellm",
        provider: "freellmapi",
        label: "Local FreeLLMAPI",
        apiKey: freellmKey,
        baseUrl: freellmBaseUrl,
        model: "auto",
        enabled: true,
      });
    }
    if (geminiKey) {
      cloudKeys.push({
        id: "node_gemini",
        provider: "gemini",
        label: "Direct Gemini Fallback",
        apiKey: geminiKey,
        baseUrl: "",
        model: "auto",
        enabled: true,
      });
    }

    const primary = cloudKeys[0];
    const vault: LocalSecretsVault = {
      provider: primary ? primary.provider : "auto-cloud",
      apiKey: primary?.apiKey || "",
      model: primary?.model || "auto",
      baseUrl: primary?.baseUrl || "",
      cloudKeys,
      telegramBotToken: botToken,
      telegramChatId: String(raw.telegram_chat_id ?? "").trim(),
      telegramManagementChatId: String(
        raw.telegram_management_chat_id ?? "",
      ).trim(),
      dailyTokenCap: 2_000_000,
    };

    return {
      botToken,
      allowedChatIds,
      allowedUserIds,
      vault,
    };
  } catch (err) {
    log(`Error loading Telegram config: ${String(err)}`);
    return null;
  }
}

const warnedUnrestrictedGroups = new Set<string>();

export function isAuthorizedTelegramSender(params: {
  chatId: string | number | undefined;
  fromId: string | number | undefined;
  allowedChatIds: Set<string>;
  allowedUserIds: Set<string>;
  onWarnGroup?: (chatId: string) => void;
}): boolean {
  if (params.chatId === undefined || params.chatId === null) return false;
  const chatIdStr = String(params.chatId).trim();
  if (!chatIdStr || !params.allowedChatIds.has(chatIdStr)) {
    return false;
  }
  const fromIdStr =
    params.fromId !== undefined && params.fromId !== null
      ? String(params.fromId).trim()
      : "";

  if (chatIdStr.startsWith("-")) {
    if (params.allowedUserIds.size > 0) {
      return Boolean(fromIdStr && params.allowedUserIds.has(fromIdStr));
    }
    if (!warnedUnrestrictedGroups.has(chatIdStr)) {
      warnedUnrestrictedGroups.add(chatIdStr);
      params.onWarnGroup?.(chatIdStr);
    }
    return true;
  }

  if (params.allowedUserIds.size > 0 && fromIdStr) {
    return params.allowedUserIds.has(fromIdStr) || params.allowedChatIds.has(fromIdStr);
  }
  return true;
}

export function validateIncomingDocumentAttachment(doc: {
  mime_type?: string;
  file_size?: number;
  file_name?: string;
}):
  | {
      ok: true;
      mimeType: "image/jpeg" | "image/png" | "image/webp";
    }
  | { ok: false; reason: string } {
  const mime = String(doc.mime_type || "")
    .trim()
    .toLowerCase();
  const size = Number(doc.file_size || 0);
  if (mime === "application/pdf") {
    return {
      ok: false,
      reason:
        "❌ ملفات PDF غير مدعومة حالياً — صوّر الفاتورة وأرسلها كصورة (JPG / PNG / WebP) بحد أقصى 15 ميجابايت.",
    };
  }
  if (!ALLOWED_DOCUMENT_MIMES.has(mime)) {
    return {
      ok: false,
      reason: `❌ صيغة الملف غير مدعومة (${mime || doc.file_name || "غير معروفة"}). أرسل الفاتورة كصورة JPG أو PNG أو WebP فقط.`,
    };
  }
  if (size > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      reason:
        "❌ حجم الصورة يتجاوز الحد الأقصى (15 ميجابايت). يرجى إرسال صورة أصغر أو مضغوطة.",
    };
  }
  return {
    ok: true,
    mimeType: mime as "image/jpeg" | "image/png" | "image/webp",
  };
}

export function formatAgentSourceBadge(res: AgentQueryResult): string {
  const tokens = Math.round(res.tokenUsage?.totalTokens ?? 0);
  const formattedTokens = tokens.toLocaleString("en-US");
  if (res.source === "llm") {
    const modelLabel = res.usedModel ? ` · ${res.usedModel}` : "";
    const isVisionOnly =
      Boolean(res.visionModel) &&
      res.visionTokens !== undefined &&
      res.visionTokens === tokens;
    const modeSuffix = isVisionOnly ? " (رؤية + تدقيق حتمي)" : "";
    return `🤖 AI API${modelLabel}${modeSuffix} · ${formattedTokens} توكنز`;
  }
  if (res.source === "deterministic" && res.section === "source") {
    return "🗄️ الداتا المصدرية (SQLite) · 0 توكنز";
  }
  if (res.source === "deterministic") {
    return "⚡ مباشر من التقرير · 0 توكنز";
  }
  return "⚠️ وضع احتياطي · 0 توكنز";
}

function escapeTelegramHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatAgentAnswerForTelegramHtml(
  rawText: string,
  badgeText: string,
): { htmlText: string; inlinePrompts: string[] } {
  const inlinePrompts: string[] = [];
  const cleaned = String(rawText || "")
    .replace(/\[أزرار:\s*([^\]]+)\]/g, (_, group: string) => {
      for (const part of group.split("|")) {
        const p = part.trim();
        if (p && !inlinePrompts.includes(p)) inlinePrompts.push(p);
      }
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  let htmlBody = escapeTelegramHtml(cleaned);
  // Convert **bold** safely after HTML escaping
  htmlBody = htmlBody.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  const badgeHtml = `<i>${escapeTelegramHtml(badgeText)}</i>`;
  const combined = `${htmlBody}\n\n──────────────\n${badgeHtml}`;
  return { htmlText: combined, inlinePrompts: inlinePrompts.slice(0, 4) };
}

export function buildShortId(): string {
  return (
    Date.now().toString(36).slice(-4) +
    Math.random().toString(36).slice(2, 6)
  ).slice(0, 8);
}

export function buildInvoiceInlineKeyboard(
  shortId: string,
  ctx: StoredInvoiceContext,
): InlineButtonSpec[][] {
  const rows: InlineButtonSpec[][] = [];
  const row1: InlineButtonSpec[] = [];
  if (ctx.partyName) {
    row1.push({
      text: "📋 كشف حساب العميل",
      callback_data: `inv:${shortId}:stmt`,
    });
  }
  if (ctx.productNames.length > 0) {
    row1.push({
      text: "💰 أسعار الأصناف (14/60 ي)",
      callback_data: `inv:${shortId}:prices`,
    });
  }
  if (row1.length > 0) rows.push(row1);

  const row2: InlineButtonSpec[] = [
    { text: "📦 حالة المخزون", callback_data: `inv:${shortId}:stock` },
    { text: "🔍 مطابقة السيستم", callback_data: `inv:${shortId}:audit` },
  ];
  rows.push(row2);
  return rows;
}

export function buildPromptInlineKeyboard(
  shortId: string,
  prompts: string[],
): InlineButtonSpec[][] {
  const rows: InlineButtonSpec[][] = [];
  for (let i = 0; i < prompts.length; i += 2) {
    const chunk = prompts.slice(i, i + 2).map((label, j) => ({
      text: label.length > 28 ? `${label.slice(0, 26)}…` : label,
      callback_data: `q:${shortId}:${i + j}`,
    }));
    rows.push(chunk);
  }
  return rows;
}

export class AtomicSessionStore {
  private readonly filePath: string;
  private state: BridgeSessionsRoot;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(filePath = SESSIONS_FILE) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  private loadFromDisk(): BridgeSessionsRoot {
    if (!fs.existsSync(this.filePath)) {
      return { lastUpdateOffset: 0, chats: {} };
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as Partial<BridgeSessionsRoot>;
      return {
        lastUpdateOffset: Number(parsed.lastUpdateOffset) || 0,
        chats:
          parsed.chats && typeof parsed.chats === "object"
            ? parsed.chats
            : {},
      };
    } catch {
      return { lastUpdateOffset: 0, chats: {} };
    }
  }

  getState(): BridgeSessionsRoot {
    return this.state;
  }

  getChat(chatId: string): ChatSessionState {
    if (!this.state.chats[chatId]) {
      this.state.chats[chatId] = {
        history: [],
        invoicesById: {},
        invoiceOrder: [],
        buttonPrompts: {},
        buttonPromptOrder: [],
      };
    }
    return this.state.chats[chatId];
  }

  setOffset(nextOffset: number): void {
    if (nextOffset > this.state.lastUpdateOffset) {
      this.state.lastUpdateOffset = nextOffset;
    }
  }

  appendTurn(chatId: string, role: "user" | "assistant", content: string): void {
    const clean = String(content || "").trim();
    if (!clean) return;
    const chat = this.getChat(chatId);
    chat.history.push({ role, content: clean.slice(0, 1500) });
    if (chat.history.length > MAX_CHAT_HISTORY) {
      chat.history = chat.history.slice(-MAX_CHAT_HISTORY);
    }
  }

  clearChatHistory(chatId: string): void {
    const chat = this.getChat(chatId);
    chat.history = [];
  }

  storeInvoiceContext(chatId: string, ctx: StoredInvoiceContext): void {
    const chat = this.getChat(chatId);
    chat.invoicesById[ctx.shortId] = ctx;
    chat.invoiceOrder = [
      ...chat.invoiceOrder.filter((id) => id !== ctx.shortId),
      ctx.shortId,
    ];
    while (chat.invoiceOrder.length > MAX_STORED_INVOICES) {
      const oldest = chat.invoiceOrder.shift();
      if (oldest) delete chat.invoicesById[oldest];
    }
  }

  storeButtonPrompts(chatId: string, shortId: string, prompts: string[]): void {
    if (prompts.length === 0) return;
    const chat = this.getChat(chatId);
    chat.buttonPrompts[shortId] = prompts;
    chat.buttonPromptOrder = [
      ...chat.buttonPromptOrder.filter((id) => id !== shortId),
      shortId,
    ];
    while (chat.buttonPromptOrder.length > MAX_STORED_BUTTON_PROMPTS) {
      const oldest = chat.buttonPromptOrder.shift();
      if (oldest) delete chat.buttonPrompts[oldest];
    }
  }

  /** Serializes all disk writes with a unique temp filename + Windows EPERM/EBUSY retries. */
  async save(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2);
    const runWrite = async () => {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = path.join(
        dir,
        `${path.basename(this.filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`,
      );
      fs.writeFileSync(tmpPath, snapshot, "utf8");

      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(tmpPath, this.filePath);
          return;
        } catch (err: any) {
          lastErr = err;
          const code = String(err?.code || "");
          if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
            await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
            continue;
          }
          break;
        }
      }
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      if (lastErr) throw lastErr;
    };

    const next = this.writeChain.then(runWrite, runWrite);
    this.writeChain = next.catch((err) => {
      log(`Session save warning: ${String(err)}`);
    });
    return next;
  }
}

/* ── Single-instance lock & heartbeat ─────────────────────────────────── */

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

function acquireLock(): boolean {
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const existingPid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        return false;
      }
    } catch {
      // stale or unreadable lock file
    }
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid), "utf8");
  return true;
}

function releaseLock(): void {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const cur = Number(fs.readFileSync(LOCK_FILE, "utf8").trim());
      if (cur === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch {
    // ignore
  }
}

function writeHeartbeat(): void {
  try {
    const nowSec = (Date.now() / 1000).toFixed(3);
    const mtimeSec = SELF_MTIME_SEC.toFixed(3);
    fs.writeFileSync(
      HEARTBEAT_FILE,
      `${nowSec}|${process.pid}|${mtimeSec}`,
      "utf8",
    );
  } catch {
    // ignore
  }
}

/* ── Telegram HTTP API helpers ────────────────────────────────────────── */

async function callTelegramApi<T>(
  botToken: string,
  method: string,
  payload: Record<string, unknown>,
  timeoutMs = 25_000,
): Promise<{ ok: boolean; status: number; result?: T; description?: string }> {
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: T;
    description?: string;
  };
  return {
    ok: Boolean(res.ok && json.ok),
    status: res.status,
    result: json.result,
    description: json.description,
  };
}

async function sendTelegramHtmlMessage(
  botToken: string,
  chatId: string,
  htmlText: string,
  inlineKeyboard?: InlineButtonSpec[][],
): Promise<void> {
  const chunks: string[] = [];
  let remaining = htmlText;
  while (remaining.length > TELEGRAM_TEXT_MAX) {
    let splitIdx = remaining.lastIndexOf("\n", TELEGRAM_TEXT_MAX);
    if (splitIdx < 500) splitIdx = TELEGRAM_TEXT_MAX;
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }
  if (remaining) chunks.push(remaining);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: "HTML",
    };
    if (isLast && inlineKeyboard && inlineKeyboard.length > 0) {
      payload.reply_markup = { inline_keyboard: inlineKeyboard };
    }
    const res = await callTelegramApi(botToken, "sendMessage", payload);
    if (!res.ok) {
      // Fallback to plain text if HTML tags fail
      await callTelegramApi(botToken, "sendMessage", {
        chat_id: chatId,
        text: chunks[i].replace(/<[^>]+>/g, ""),
        ...(isLast && inlineKeyboard && inlineKeyboard.length > 0
          ? { reply_markup: { inline_keyboard: inlineKeyboard } }
          : {}),
      });
    }
  }
}

async function sendTelegramPngPhoto(
  botToken: string,
  chatId: string,
  pngBuf: Buffer,
  caption: string,
): Promise<boolean> {
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append(
    "photo",
    new Blob([new Uint8Array(pngBuf)], { type: "image/png" }),
    "table.png",
  );
  if (caption) {
    form.append("caption", caption.slice(0, TELEGRAM_CAPTION_MAX));
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendPhoto`;
  const res = await fetch(url, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(25_000),
  });
  return res.ok;
}

async function downloadTelegramImageAsDataUrl(
  botToken: string,
  fileId: string,
  mimeType: "image/jpeg" | "image/png" | "image/webp",
): Promise<AgentImageInput> {
  const fileInfo = await callTelegramApi<{ file_path?: string; file_size?: number }>(
    botToken,
    "getFile",
    { file_id: fileId },
  );
  if (!fileInfo.ok || !fileInfo.result?.file_path) {
    throw new Error(fileInfo.description || "تعذر جلب مسار الصورة من تليجرام.");
  }
  if ((fileInfo.result.file_size || 0) > MAX_IMAGE_BYTES) {
    throw new Error("حجم الصورة يتجاوز الحد الأقصى (15 ميجابايت).");
  }
  const dlUrl = `https://api.telegram.org/file/bot${encodeURIComponent(botToken)}/${fileInfo.result.file_path}`;
  const res = await fetch(dlUrl, { signal: AbortSignal.timeout(25_000) });
  if (!res.ok) {
    throw new Error(`فشل تنزيل الصورة من تليجرام (${res.status}).`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error("حجم الصورة يتجاوز الحد الأقصى (15 ميجابايت).");
  }
  return {
    dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
    mimeType,
  };
}

/* ── Dataset freshness sync ───────────────────────────────────────────── */

let lastDatasetMtimes: Record<string, number> = {};
let lastLiveStateSyncAt = 0;
let cachedLiveState: WatcherLiveState | null = null;
let hubBootstrapped = false;

async function syncReportEngineFreshness(): Promise<void> {
  if (!hubBootstrapped) {
    initAgentDataHub({ baseUrl: "./" });
    hubBootstrapped = true;
  }

  let filesChanged = false;
  for (const name of WATCHED_DATA_FILES) {
    const p = path.join(PUBLIC_DIR, name);
    const mt = fs.existsSync(p) ? fs.statSync(p).mtimeMs : 0;
    if (lastDatasetMtimes[name] !== mt) {
      lastDatasetMtimes[name] = mt;
      filesChanged = true;
    }
  }
  if (filesChanged) {
    await refreshAgentSection();
  }

  if (!cachedLiveState || Date.now() - lastLiveStateSyncAt >= LIVE_STATE_TTL_MS) {
    try {
      cachedLiveState = await loadWatcherLiveState();
      lastLiveStateSyncAt = Date.now();
      await applyNodeLiveState({
        liveCashflow: cachedLiveState.liveCashflow ?? undefined,
        alertAcks: cachedLiveState.alertAcks,
        pricingConfig: cachedLiveState.pricingConfig,
        cashflowGoalOverride: cachedLiveState.cashflowGoalOverride,
        longMemory: cachedLiveState.longMemory,
      });
    } catch (err) {
      log(`Live Firestore refresh warning: ${String(err)}`);
    }
  }
}

/* ── Response delivery helper ─────────────────────────────────────────── */

export function shouldSendTableImageForResult(
  result: AgentQueryResult,
  promptText?: string,
): boolean {
  const table = result.table;
  if (!table || table.rows.length < 2) return false;
  if (result.source !== "llm" || result.visionModel) return true;

  const norm = String(promptText || "")
    .trim()
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي");
  if (!norm) return false;

  const isPureCountQuestion =
    /(?:كام|كم|عدد)\s+(?:فاتور|فواتير|عميل|عملاء|صنف|اصناف|يوم|ايام|بند)/.test(
      norm,
    ) &&
    !/(?:تفصيل|تفاصيل|قائم|جدول|اسماء|عرض|اعرض|ملخص|مقارن|قارن)/.test(norm);
  if (isPureCountQuestion) return false;

  return /(?:جدول|قائم|كشف|تفصيل|تفاصيل|قارن|مقارن|اكبر|اعلي|اقل|متاخر|تنبيه|انذار|تقرير|اسعار|مخزون|تسوي|ارصد|مديون|عملاء|اصناف|فواتير|صور)/.test(
    norm,
  );
}

async function deliverAgentResult(params: {
  botToken: string;
  chatId: string;
  result: AgentQueryResult;
  sessions: AtomicSessionStore;
  explicitKeyboard?: InlineButtonSpec[][];
  promptText?: string;
}): Promise<void> {
  const { botToken, chatId, result, sessions, explicitKeyboard, promptText } =
    params;
  const badge = formatAgentSourceBadge(result);
  const { htmlText, inlinePrompts } = formatAgentAnswerForTelegramHtml(
    result.answer,
    badge,
  );

  let keyboard = explicitKeyboard;
  if ((!keyboard || keyboard.length === 0) && inlinePrompts.length > 0) {
    const shortId = buildShortId();
    sessions.storeButtonPrompts(chatId, shortId, inlinePrompts);
    keyboard = buildPromptInlineKeyboard(shortId, inlinePrompts);
  }

  // Send table PNG only when appropriate (avoid spamming PNG on scalar questions)
  const table: ExportTableSpec | undefined = result.table;
  if (table && shouldSendTableImageForResult(result, promptText)) {
    try {
      const pngBuf = await renderTableSpecToPngBuffer(table);
      if (pngBuf && pngBuf.length > 0) {
        const cap = `${table.title}${table.subtitle ? `\n${table.subtitle}` : ""}`;
        await sendTelegramPngPhoto(botToken, chatId, pngBuf, cap);
      }
    } catch (err) {
      log(`Table PNG render/send warning: ${String(err)}`);
    }
  }

  await sendTelegramHtmlMessage(botToken, chatId, htmlText, keyboard);
}

/* ── Core Handlers ────────────────────────────────────────────────────── */

export type TelegramMemoryCommand =
  | { type: "help" }
  | { type: "remember"; text: string; kind: LongMemoryFactKind }
  | { type: "list" }
  | { type: "forget_help" }
  | { type: "forget"; target: string };

export function parseTelegramMemoryCommand(
  rawText: string,
): TelegramMemoryCommand | null {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return null;

  const firstToken = trimmed.split(/\s+/)[0].replace(/@\S+$/, "").toLowerCase();
  if (firstToken === "/memory" || firstToken === "/facts") {
    return { type: "list" };
  }
  if (firstToken === "/forget") {
    const rest = trimmed.replace(/^\/forget(?:@\S+)?/i, "").trim();
    return rest ? { type: "forget", target: rest } : { type: "forget_help" };
  }
  if (firstToken === "/remember") {
    const body = trimmed.replace(/^\/remember(?:@\S+)?/i, "").trim();
    if (!body) return { type: "help" };
    return {
      type: "remember",
      text: body,
      kind: body.includes("=") ? "customer-alias" : "correction",
    };
  }

  const arMatch = trimmed.match(
    /^(?:(?:احفظ|تذكر|صحح)\s*:\s*([\s\S]+)|(?:احفظ\s+معلومة|تذكر\s+(?:ان|أن))\s+([\s\S]+))$/i,
  );
  const arBody = (arMatch?.[1] ?? arMatch?.[2] ?? "").trim();
  if (arBody) {
    return {
      type: "remember",
      text: arBody,
      kind: arBody.includes("=") ? "customer-alias" : "correction",
    };
  }
  return null;
}

async function handleTextOrPrompt(params: {
  cfg: TelegramBridgeConfig;
  chatId: string;
  text: string;
  sessions: AtomicSessionStore;
  forceAi?: boolean;
}): Promise<void> {
  const { cfg, chatId, text, sessions, forceAi } = params;
  const clean = text.trim();
  if (!clean) return;
  const slashCmd = clean.split(/\s+/)[0].replace(/@\S+$/, "").toLowerCase();

  if (slashCmd === "/start") {
    await sendTelegramHtmlMessage(
      cfg.botToken,
      chatId,
      "<b>أهلاً بك في مساعد «أصيل» المتصل مباشرة بالتقرير.</b>\n\n" +
        "• ابعت <b>سؤال نصي</b> عن المبيعات، الكاش فلو، الأسعار، المخزون، أو الداتا المصدرية.\n" +
        "• ابعت <b>صورة فاتورة أو ألبوم صور</b> (أو صورة كملف JPG/PNG/WebP) لمراجعة الأسعار والحسابات والإجماليات.\n" +
        "• <b>تعليم البوت وحفظ التصحيحات الدائمة:</b>\n" +
        "  – <code>/remember مجدي = مجدي محمد عبد العال</code> (أو <code>احفظ: ...</code>)\n" +
        "  – /memory لعرض المحفوظ · <code>/forget 1</code> للحذف\n" +
        "• الأوامر: /new لبدء محادثة جديدة · /status لحالة البيانات الحالية.",
    );
    return;
  }

  if (slashCmd === "/new") {
    sessions.clearChatHistory(chatId);
    await sessions.save();
    await sendTelegramHtmlMessage(
      cfg.botToken,
      chatId,
      "🔄 تم مسح سياق المحادثة السابقة والبدء من جديد.",
    );
    return;
  }

  const memCmd = parseTelegramMemoryCommand(clean);
  if (memCmd) {
    if (memCmd.type === "help") {
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        "<b>طريقة تعليم البوت وحفظ تصحيح دائم (مشترك مع الويب):</b>\n" +
          "• <b>ربط اسم مختصر بعميل (أكيد 100%):</b>\n" +
          "  <code>/remember مجدي = مجدي محمد عبد العال</code>\n" +
          "• <b>حفظ قاعدة أو تصحيح عام:</b>\n" +
          "  <code>/remember عميل كذا سعره قطاعي دائماً</code>\n" +
          "  أو اكتب مباشرة: <code>احفظ: ...</code> أو <code>صحح: ...</code>\n" +
          "• لعرض المحفوظ: /memory — وللحذف: <code>/forget 1</code>\n\n" +
          "<i>⚡ الذاكرة المشتركة · 0 توكنز</i>",
      );
      return;
    }

    if (memCmd.type === "forget_help") {
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        "اكتب رقم المعلومة كما يظهر في /memory للحذف، مثل:\n<code>/forget 1</code>\n\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>",
      );
      return;
    }

    await syncReportEngineFreshness();

    if (memCmd.type === "list") {
      const facts = cachedLiveState?.longMemory ?? [];
      if (facts.length === 0) {
        await sendTelegramHtmlMessage(
          cfg.botToken,
          chatId,
          "لا توجد تصحيحات أو اختصارات محفوظة في الذاكرة المشتركة حالياً.\nأضف أول معلومة عبر <code>/remember ...</code>\n\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>",
        );
        return;
      }
      const lines = facts.slice(0, 20).map((f, i) => {
        const tag = f.kind === "customer-alias" ? "اختصار عميل" : f.kind;
        return `${i + 1}. [${tag}] ${escapeTelegramHtml(f.text)}`;
      });
      const more =
        facts.length > 20 ? `\n... و${facts.length - 20} حقائق أخرى.` : "";
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        `<b>الذاكرة المشتركة الحالية (${facts.length}):</b>\n${lines.join("\n")}${more}\n\nللحذف: <code>/forget &lt;الرقم&gt;</code>\n──────────────\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>`,
      );
      return;
    }

    if (memCmd.type === "remember") {
      const saved = await saveLongMemoryFactInFirestore({
        text: memCmd.text,
        kind: memCmd.kind,
        source: "telegram",
      });
      if (!saved.ok || !saved.added) {
        await sendTelegramHtmlMessage(
          cfg.botToken,
          chatId,
          `⚠️ ${escapeTelegramHtml(saved.error || "تعذر حفظ المعلومة.")}\n\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>`,
        );
        return;
      }
      if (cachedLiveState) cachedLiveState.longMemory = saved.facts;
      lastLiveStateSyncAt = Date.now();
      await applyNodeLiveState({ longMemory: saved.facts });
      const kindLabel =
        saved.added.kind === "customer-alias"
          ? "اختصار عميل (ينطبق فوراً على التقارير والكاش فلو وأذون التصنيع)"
          : "تصحيح / ملاحظة دائمة (تُدرج في سياق الذكاء الاصطناعي عند الحاجة)";
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        `✅ <b>تم الحفظ في الذاكرة المشتركة (تيليجرام + الويب):</b>\n` +
          `• النوع: ${kindLabel}\n` +
          `• النص: <code>${escapeTelegramHtml(saved.added.text)}</code>\n` +
          `• إجمالي المحفوظ: ${saved.facts.length}\n\n` +
          `<i>⚡ الذاكرة المشتركة · 0 توكنز</i>`,
      );
      return;
    }

    if (memCmd.type === "forget") {
      const delRes = await deleteLongMemoryFactInFirestore(memCmd.target);
      if (!delRes.ok || !delRes.removed) {
        await sendTelegramHtmlMessage(
          cfg.botToken,
          chatId,
          `⚠️ ${escapeTelegramHtml(delRes.error || "تعذر الحذف.")}\n\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>`,
        );
        return;
      }
      if (cachedLiveState) cachedLiveState.longMemory = delRes.facts;
      lastLiveStateSyncAt = Date.now();
      await applyNodeLiveState({ longMemory: delRes.facts });
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        `🗑️ تم حذف المعلومة من الذاكرة المشتركة:\n<code>${escapeTelegramHtml(delRes.removed.text)}</code>\nالمتبقي: ${delRes.facts.length}\n\n<i>⚡ الذاكرة المشتركة · 0 توكنز</i>`,
      );
      return;
    }
  }

  await callTelegramApi(cfg.botToken, "sendChatAction", {
    chat_id: chatId,
    action: "typing",
  }).catch(() => {});

  await syncReportEngineFreshness();

  if (slashCmd === "/status") {
    const digest = await getAgentDigest();
    const lines = [
      "<b>حالة بيانات التقرير المتصلة حالياً:</b>",
      digest.sales
        ? `• المبيعات: حتى <b>${digest.sales.reportDate}</b> (${digest.sales.reportCount112d} يوم)`
        : "• المبيعات: غير محملة",
      digest.cashflow
        ? `• الكاش فلو: ${digest.cashflow.weekStart} ← ${digest.cashflow.weekEnd}`
        : "• الكاش فلو: غير محمل",
      digest.inventory
        ? `• المخزون: ${digest.inventory.itemCount} صنف (${digest.inventory.criticalCount} حرج)`
        : "• المخزون: غير محمل",
      "\n──────────────\n<i>⚡ مباشر من التقرير · 0 توكنز</i>",
    ];
    await sendTelegramHtmlMessage(cfg.botToken, chatId, lines.join("\n"));
    return;
  }

  const chatSession = sessions.getChat(chatId);
  const res = await askAgent(clean, {
    readOnlyMode: true,
    vault: cfg.vault,
    history: chatSession.history,
    ...(forceAi ? { forceAi: true } : {}),
  });

  sessions.appendTurn(chatId, "user", clean);
  sessions.appendTurn(chatId, "assistant", res.answer);
  await sessions.save();

  await deliverAgentResult({
    botToken: cfg.botToken,
    chatId,
    result: res,
    sessions,
    promptText: clean,
  });
}

async function handleImageBatch(params: {
  cfg: TelegramBridgeConfig;
  chatId: string;
  items: Array<{
    fileId: string;
    mimeType: "image/jpeg" | "image/png" | "image/webp";
  }>;
  caption?: string;
  sessions: AtomicSessionStore;
}): Promise<void> {
  const { cfg, chatId, items, caption, sessions } = params;
  if (items.length === 0) return;

  await callTelegramApi(cfg.botToken, "sendChatAction", {
    chat_id: chatId,
    action: "typing",
  }).catch(() => {});

  await syncReportEngineFreshness();

  const images: AgentImageInput[] = [];
  for (const item of items) {
    const img = await downloadTelegramImageAsDataUrl(
      cfg.botToken,
      item.fileId,
      item.mimeType,
    );
    images.push(img);
  }

  const chatSession = sessions.getChat(chatId);
  const { result, reviewMeta } = await reviewInvoiceImagesWithAgent(
    images,
    caption,
    {
      readOnlyMode: true,
      vault: cfg.vault,
      history: chatSession.history,
    },
  );

  sessions.appendTurn(
    chatId,
    "user",
    caption ? `[صورة فاتورة] ${caption}` : "[صورة فاتورة للمراجعة]",
  );
  sessions.appendTurn(chatId, "assistant", result.answer);

  let keyboard: InlineButtonSpec[][] | undefined;
  if (reviewMeta && reviewMeta.reviews.length > 0) {
    const first = reviewMeta.reviews[0];
    const shortId = buildShortId();
    const ctx: StoredInvoiceContext = {
      shortId,
      partyName: reviewMeta.primaryPartyName,
      productNames: reviewMeta.productNames.slice(0, 8),
      invoiceType: first.invoiceType,
      invoiceDate: first.invoiceDate,
      invoiceNumber: first.invoiceNumber,
      printedTotal: first.printedTotal,
      expectedNetTotal: first.expectedNetTotal,
      createdAt: new Date().toISOString(),
    };
    sessions.storeInvoiceContext(chatId, ctx);
    keyboard = buildInvoiceInlineKeyboard(shortId, ctx);
  }

  await sessions.save();

  await deliverAgentResult({
    botToken: cfg.botToken,
    chatId,
    result,
    sessions,
    explicitKeyboard: keyboard,
  });
}

async function handleCallbackQuery(params: {
  cfg: TelegramBridgeConfig;
  chatId: string;
  data: string;
  sessions: AtomicSessionStore;
}): Promise<void> {
  const { cfg, chatId, data, sessions } = params;
  const chat = sessions.getChat(chatId);
  const parts = data.split(":");

  if (parts[0] === "q" && parts.length === 3) {
    const shortId = parts[1];
    const idx = Number(parts[2]);
    const prompt = chat.buttonPrompts[shortId]?.[idx];
    if (!prompt) {
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        "انتهت صلاحية هذا الزر — اكتب سؤالك مباشرة وسأجيبك فوراً.",
      );
      return;
    }
    await handleTextOrPrompt({
      cfg,
      chatId,
      text: prompt,
      sessions,
      forceAi: true,
    });
    return;
  }

  if (parts[0] === "inv" && parts.length === 3) {
    const shortId = parts[1];
    const action = parts[2];
    const invCtx = chat.invoicesById[shortId];
    if (!invCtx) {
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        "لم أجد سياق الفاتورة المحفوظة لهذا الزر — أرسل اسم العميل أو الصنف وسأجيبه فوراً.",
      );
      return;
    }

    if (action === "stmt") {
      if (!invCtx.partyName) {
        await sendTelegramHtmlMessage(
          cfg.botToken,
          chatId,
          "اسم العميل لم يكن واضحاً في هذه الفاتورة — اكتب اسم العميل وسأجلب كشف حسابه فوراً.",
        );
        return;
      }
      await handleTextOrPrompt({
        cfg,
        chatId,
        text: `كشف حساب ${invCtx.partyName}`,
        sessions,
      });
      return;
    }

    if (action === "prices") {
      if (invCtx.productNames.length <= 1) {
        const targetProd = invCtx.productNames[0];
        const prompt = targetProd
          ? `نطاق أسعار ${targetProd}`
          : "دليل الأسعار المرجعية";
        await handleTextOrPrompt({
      cfg,
      chatId,
      text: prompt,
      sessions,
      forceAi: true,
    });
        return;
      }
      await syncReportEngineFreshness();
      const parts: string[] = [];
      for (const prod of invCtx.productNames.slice(0, 4)) {
        const sub = await askAgent(`نطاق أسعار ${prod}`, {
          readOnlyMode: true,
          vault: cfg.vault,
        });
        parts.push(`• <b>${escapeTelegramHtml(prod)}</b>: ${escapeTelegramHtml(sub.answer)}`);
      }
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        parts.join("\n\n") + "\n\n──────────────\n<i>⚡ مباشر من التقرير · 0 توكنز</i>",
      );
      return;
    }

    if (action === "stock") {
      if (invCtx.productNames.length <= 1) {
        const targetProd = invCtx.productNames[0];
        const prompt = targetProd ? `رصيد مخزون ${targetProd}` : "حالة المخزون";
        await handleTextOrPrompt({
      cfg,
      chatId,
      text: prompt,
      sessions,
      forceAi: true,
    });
        return;
      }
      await syncReportEngineFreshness();
      const parts: string[] = [];
      for (const prod of invCtx.productNames.slice(0, 4)) {
        const sub = await askAgent(`رصيد مخزون ${prod}`, {
          readOnlyMode: true,
          vault: cfg.vault,
        });
        parts.push(`• <b>${escapeTelegramHtml(prod)}</b>: ${escapeTelegramHtml(sub.answer)}`);
      }
      await sendTelegramHtmlMessage(
        cfg.botToken,
        chatId,
        parts.join("\n\n") + "\n\n──────────────\n<i>⚡ مباشر من التقرير · 0 توكنز</i>",
      );
      return;
    }

    if (action === "audit") {
      const terms = [
        invCtx.partyName,
        invCtx.invoiceDate,
        invCtx.productNames[0],
      ]
        .filter(Boolean)
        .join(" ");
      await handleTextOrPrompt({
        cfg,
        chatId,
        text: `ابحث في فواتير السيستم والملفات المصدرية عن ${terms || "آخر الفواتير"}`,
        sessions,
        forceAi: true,
      });
    }
  }
}

/* ── Main Polling Loop ────────────────────────────────────────────────── */

async function runBridgeLoop(): Promise<void> {
  const cfg = loadTelegramBridgeConfig();
  if (!cfg) {
    log(
      "watcher_telegram.json missing or incomplete; Telegram bridge exiting cleanly.",
    );
    process.exit(0);
  }

  if (!acquireLock()) {
    log("Another instance of telegram_bot_bridge is already running. Exiting.");
    process.exit(0);
  }

  const cleanup = () => {
    releaseLock();
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });

  writeHeartbeat();
  const hbTimer = setInterval(writeHeartbeat, HEARTBEAT_INTERVAL_MS);
  hbTimer.unref?.();

  const sessions = new AtomicSessionStore(SESSIONS_FILE);
  const perChatQueues = new Map<string, Promise<void>>();
  const albumBuffers = new Map<string, PendingAlbum>();

  const enqueueChatWork = (chatId: string, job: () => Promise<void>) => {
    const prev = perChatQueues.get(chatId) ?? Promise.resolve();
    const next = prev
      .then(job, job)
      .catch(async (err) => {
        log(`Chat ${chatId} job error: ${String(err)}`);
        await sendTelegramHtmlMessage(
          cfg.botToken,
          chatId,
          `⚠️ حدث خطأ أثناء معالجة الطلب: ${escapeTelegramHtml(String(err instanceof Error ? err.message : err).slice(0, 220))}`,
        ).catch(() => {});
      });
    perChatQueues.set(chatId, next);
  };

  const flushAlbum = (groupKey: string) => {
    const album = albumBuffers.get(groupKey);
    if (!album) return;
    albumBuffers.delete(groupKey);
    if (album.timer) clearTimeout(album.timer);

    const combinedCaption = album.captions
      .map((c) => c.trim())
      .filter(Boolean)
      .join("\n");

    enqueueChatWork(album.chatId, async () => {
      for (const notice of album.rejectedNotices) {
        await sendTelegramHtmlMessage(cfg.botToken, album.chatId, notice);
      }
      if (album.items.length > 0) {
        await handleImageBatch({
          cfg,
          chatId: album.chatId,
          items: album.items,
          caption: combinedCaption || undefined,
          sessions,
        });
      }
    });
  };

  log(
    `Telegram bot bridge started (PID=${process.pid}, allowedChats=${Array.from(cfg.allowedChatIds).join(",")}).`,
  );

  // Warm up report data hub at startup without blocking updates
  syncReportEngineFreshness().catch((err) =>
    log(`Startup warmup warning: ${String(err)}`),
  );

  let offset = sessions.getState().lastUpdateOffset || 0;
  let consecutiveErrors = 0;

  while (true) {
    try {
      const resp = await callTelegramApi<Array<Record<string, any>>>(
        cfg.botToken,
        "getUpdates",
        {
          offset,
          limit: 50,
          timeout: 15,
          allowed_updates: ["message", "callback_query"],
        },
        25_000,
      );

      if (!resp.ok) {
        if (resp.status === 409) {
          log(
            "Telegram getUpdates returned 409 Conflict (another poller active); waiting 5s...",
          );
          await new Promise((r) => setTimeout(r, 5000));
          continue;
        }
        throw new Error(resp.description || `HTTP ${resp.status}`);
      }

      consecutiveErrors = 0;
      const updates = Array.isArray(resp.result) ? resp.result : [];
      for (const upd of updates) {
        const updateId = Number(upd.update_id);
        if (Number.isFinite(updateId) && updateId >= offset) {
          offset = updateId + 1;
          sessions.setOffset(offset);
          void sessions.save();
        }

        if (upd.callback_query) {
          const cq = upd.callback_query;
          const cqId = String(cq.id || "");
          const chatId = cq.message?.chat?.id;
          const fromId = cq.from?.id;
          if (
            !isAuthorizedTelegramSender({
              chatId,
              fromId,
              allowedChatIds: cfg.allowedChatIds,
              allowedUserIds: cfg.allowedUserIds,
              onWarnGroup: (gid) =>
                log(
                  `Warning: group ${gid} has no telegram_allowed_user_ids configured in watcher_telegram.json.`,
                ),
            })
          ) {
            log(
              `Ignored unauthorized callback_query from chat=${String(chatId)} user=${String(fromId)}`,
            );
            continue;
          }

          // Immediately clear Telegram loading spinner
          if (cqId) {
            void callTelegramApi(cfg.botToken, "answerCallbackQuery", {
              callback_query_id: cqId,
            }).catch(() => {});
          }

          const chatKey = String(chatId);
          const data = String(cq.data || "");
          enqueueChatWork(chatKey, () =>
            handleCallbackQuery({ cfg, chatId: chatKey, data, sessions }),
          );
          continue;
        }

        const msg = upd.message;
        if (!msg) continue;
        const chatId = msg.chat?.id;
        const fromId = msg.from?.id;

        if (
          !isAuthorizedTelegramSender({
            chatId,
            fromId,
            allowedChatIds: cfg.allowedChatIds,
            allowedUserIds: cfg.allowedUserIds,
            onWarnGroup: (gid) =>
              log(
                `Warning: group ${gid} has no telegram_allowed_user_ids configured in watcher_telegram.json.`,
              ),
          })
        ) {
          log(
            `Ignored unauthorized message from chat=${String(chatId)} user=${String(fromId)}`,
          );
          continue;
        }

        const chatKey = String(chatId);
        const mediaGroupId = msg.media_group_id
          ? String(msg.media_group_id)
          : null;
        const msgCaption =
          typeof msg.caption === "string" ? msg.caption.trim() : "";

        // Inspect image attachment (photo or document)
        let acceptedImg: {
          fileId: string;
          mimeType: "image/jpeg" | "image/png" | "image/webp";
        } | null = null;
        let rejectedMsg: string | null = null;

        if (Array.isArray(msg.photo) && msg.photo.length > 0) {
          const validPhotos = msg.photo.filter(
            (p: any) => !p?.file_size || Number(p.file_size) <= MAX_IMAGE_BYTES,
          );
          const best = validPhotos[validPhotos.length - 1];
          if (!best?.file_id) {
            rejectedMsg =
              "❌ حجم الصورة يتجاوز الحد الأقصى (15 ميجابايت). يرجى ضغط الصورة.";
          } else {
            acceptedImg = {
              fileId: String(best.file_id),
              mimeType: "image/jpeg",
            };
          }
        } else if (msg.document) {
          const check = validateIncomingDocumentAttachment(msg.document);
          if ("reason" in check) {
            rejectedMsg = check.reason;
          } else {
            acceptedImg = {
              fileId: String(msg.document.file_id),
              mimeType: check.mimeType,
            };
          }
        }

        if (mediaGroupId) {
          const groupKey = `${chatKey}:${mediaGroupId}`;
          const now = Date.now();
          let album = albumBuffers.get(groupKey);
          if (!album) {
            album = {
              chatId: chatKey,
              fromId: String(fromId ?? ""),
              firstSeenAt: now,
              timer: null,
              items: [],
              captions: [],
              rejectedNotices: [],
            };
            albumBuffers.set(groupKey, album);
          }
          if (msgCaption) album.captions.push(msgCaption);
          if (rejectedMsg) album.rejectedNotices.push(rejectedMsg);
          if (acceptedImg) album.items.push(acceptedImg);

          if (album.timer) clearTimeout(album.timer);
          const remainingCap = Math.max(
            50,
            album.firstSeenAt + ALBUM_MAX_WAIT_MS - now,
          );
          const waitMs = Math.min(ALBUM_DEBOUNCE_MS, remainingCap);
          album.timer = setTimeout(() => flushAlbum(groupKey), waitMs);
          continue;
        }

        if (rejectedMsg) {
          enqueueChatWork(chatKey, () =>
            sendTelegramHtmlMessage(cfg.botToken, chatKey, rejectedMsg!),
          );
          continue;
        }

        if (acceptedImg) {
          enqueueChatWork(chatKey, () =>
            handleImageBatch({
              cfg,
              chatId: chatKey,
              items: [acceptedImg!],
              caption: msgCaption || undefined,
              sessions,
            }),
          );
          continue;
        }

        const text = typeof msg.text === "string" ? msg.text.trim() : "";
        if (text) {
          enqueueChatWork(chatKey, () =>
            handleTextOrPrompt({
              cfg,
              chatId: chatKey,
              text,
              sessions,
              forceAi: true,
            }),
          );
        }
      }
    } catch (err) {
      consecutiveErrors++;
      const backoffMs = Math.min(15_000, 1500 * consecutiveErrors);
      log(`Polling error (retry in ${backoffMs}ms): ${String(err)}`);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCliEntry) {
  void runBridgeLoop();
}
