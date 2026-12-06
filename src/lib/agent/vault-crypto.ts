import type { AiProviderId, CloudKeyEntry, LocalSecretsVault } from "./types";

/**
 * 100% DEVICE-LOCAL VAULT CRYPTOGRAPHY & TOKEN BUDGET TRACKER.
 * NEVER imports Firebase or transmits secrets to Firestore/cloud storage.
 */

export const PBKDF2_ITERATIONS = 300_000;
export const DEFAULT_DAILY_TOKEN_CAP = 100_000;
export const DEFAULT_FREELLM_BASE_URL =
  (typeof import.meta !== "undefined" &&
    (import.meta as { env?: Record<string, string | undefined> }).env
      ?.VITE_FREELLM_BASE_URL) ||
  "http://127.0.0.1:31416/v1";

const VAULT_STORAGE_KEY = "gt_agent_vault_v1";
const DEVICE_SEED_STORAGE_KEY = "gt_agent_device_seed_v1";
const SESSION_CACHE_KEY = "gt_agent_vault_session_v1";
const TOKEN_USAGE_STORAGE_KEY = "gt_agent_token_usage_v1";

const SALT_BYTES = 16;
const IV_BYTES = 12;

export type VaultMode = "none" | "pin" | "device";

export type VaultErrorCode =
  | "PIN_REQUIRED"
  | "INVALID_PIN"
  | "CRYPTO_UNAVAILABLE"
  | "CORRUPTED_VAULT";

export class VaultError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

interface EncryptedVaultEnvelope {
  version: 1;
  mode: "pin" | "device";
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  updatedAt: string;
}

export interface VaultStatus {
  hasVault: boolean;
  mode: VaultMode;
  isLocked: boolean;
  updatedAt?: string;
}

export interface DailyTokenUsage {
  date: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  requests: number;
}

export interface DetectedApiKeyItem {
  apiKey: string;
  provider: Exclude<AiProviderId, "auto-cloud">;
  baseUrl: string;
  model: string;
}

export interface DetectedApiKeyResult {
  found: boolean;
  apiKey?: string;
  provider?: AiProviderId;
  baseUrl?: string;
  model?: string;
  detectedKeys?: DetectedApiKeyItem[];
  telegramBotToken?: string;
  redactedText: string;
}

export interface InferredProviderSpec {
  provider: Exclude<AiProviderId, "auto-cloud">;
  label: string;
  baseUrl: string;
  model: string;
  isLocalOnly?: boolean;
}

export const AUTO_MODEL_CHAINS: Record<
  Exclude<AiProviderId, "auto-cloud">,
  string[]
> = {
  gemini: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
  groq: [
    "qwen/qwen3.8-27b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
  ],
  openrouter: [
    "openrouter/auto",
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemma-3-27b-it:free",
  ],
  "openai-compatible": ["gpt-4o-mini"],
  freellmapi: ["auto"],
};

export function defaultBaseUrlForProvider(
  provider: Exclude<AiProviderId, "auto-cloud">,
): string {
  if (provider === "groq") return "https://api.groq.com/openai/v1";
  if (provider === "openrouter") return "https://openrouter.ai/api/v1";
  if (provider === "freellmapi") return DEFAULT_FREELLM_BASE_URL;
  if (provider === "openai-compatible") return "https://api.openai.com/v1";
  return "";
}

/**
 * Infers the exact AI provider, default base URL, and default model from an API key prefix.
 */
export function inferProviderFromKey(apiKey: string): InferredProviderSpec | null {
  const clean = String(apiKey || "").trim();
  if (!clean) return null;
  if (/^freellmapi-/i.test(clean)) {
    return {
      provider: "freellmapi",
      label: "FreeLLMAPI Router (967M+ توكن — auto)",
      baseUrl: DEFAULT_FREELLM_BASE_URL,
      model: "auto",
      isLocalOnly: false,
    };
  }
  if (/^(?:AIza[0-9A-Za-z_-]{16,}|AQ\.[0-9A-Za-z._-]{16,})$/.test(clean)) {
    return {
      provider: "gemini",
      label: "Google Gemini (سحابي مجاني — auto)",
      baseUrl: "",
      model: "auto",
    };
  }
  if (/^gsk_[0-9A-Za-z_-]{16,}$/.test(clean)) {
    return {
      provider: "groq",
      label: "Groq Cloud (سحابي سريع مجاني — auto)",
      baseUrl: "https://api.groq.com/openai/v1",
      model: "auto",
    };
  }
  if (/^sk-or-v1-[0-9A-Za-z_-]{16,}$/.test(clean)) {
    return {
      provider: "openrouter",
      label: "OpenRouter (سحابي متعدد النماذج — auto)",
      baseUrl: "https://openrouter.ai/api/v1",
      model: "auto",
    };
  }
  if (/^sk-(?:proj-|svcacct-)?[0-9A-Za-z_-]{16,}$/.test(clean)) {
    return {
      provider: "openai-compatible",
      label: "OpenAI-Compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
    };
  }
  return null;
}

export function isLocalhostUrl(url?: string): boolean {
  const clean = String(url || "").trim().toLowerCase();
  return (
    clean.includes("localhost") ||
    clean.includes("127.0.0.1") ||
    clean.includes("0.0.0.0")
  );
}

// In-memory unlocked session state (never written to localStorage in plaintext)
let inMemoryVault: LocalSecretsVault | null = null;
let inMemoryPin: string | null = null;

// Node/SSR memory storage fallback when Web Storage APIs are absent
const memoryLocalFallback = new Map<string, string>();
const memorySessionFallback = new Map<string, string>();

function getStorage(kind: "local" | "session"): Storage | null {
  try {
    if (typeof globalThis === "undefined") return null;
    const store =
      kind === "local" ? globalThis.localStorage : globalThis.sessionStorage;
    if (
      store &&
      typeof store.getItem === "function" &&
      typeof store.setItem === "function"
    ) {
      return store;
    }
  } catch {
    // Restricted storage mode (e.g. private browsing security policy)
  }
  return null;
}

function readStore(kind: "local" | "session", key: string): string | null {
  const store = getStorage(kind);
  if (store) {
    try {
      return store.getItem(key);
    } catch {
      return null;
    }
  }
  return (
    (kind === "local" ? memoryLocalFallback : memorySessionFallback).get(key) ??
    null
  );
}

function writeStore(
  kind: "local" | "session",
  key: string,
  value: string,
): void {
  const store = getStorage(kind);
  if (store) {
    try {
      store.setItem(key, value);
      return;
    } catch {
      // Fallback to in-memory map if quota exceeded
    }
  }
  (kind === "local" ? memoryLocalFallback : memorySessionFallback).set(
    key,
    value,
  );
}

function removeStore(kind: "local" | "session", key: string): void {
  const store = getStorage(kind);
  if (store) {
    try {
      store.removeItem(key);
    } catch {
      // ignore
    }
  }
  (kind === "local" ? memoryLocalFallback : memorySessionFallback).delete(key);
}

function getSubtleCrypto(): SubtleCrypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new VaultError(
      "CRYPTO_UNAVAILABLE",
      "WebCrypto API (AES-GCM/PBKDF2) is not available in this environment.",
    );
  }
  return cryptoObj.subtle;
}

function getRandomBytes(length: number): Uint8Array<ArrayBuffer> {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new VaultError(
      "CRYPTO_UNAVAILABLE",
      "Secure random generator is unavailable.",
    );
  }
  const bytes = new Uint8Array(new ArrayBuffer(length));
  cryptoObj.getRandomValues(bytes);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function normalizeSingleEntry(
  raw: Partial<CloudKeyEntry>,
  index: number,
): CloudKeyEntry | null {
  const apiKey = String(raw.apiKey ?? "").trim();
  if (!apiKey) return null;
  const inferred = inferProviderFromKey(apiKey);
  const rawProv =
    raw.provider === "gemini" ||
    raw.provider === "groq" ||
    raw.provider === "openrouter" ||
    raw.provider === "freellmapi" ||
    raw.provider === "openai-compatible"
      ? raw.provider
      : undefined;

  const provider: Exclude<AiProviderId, "auto-cloud"> =
    inferred?.provider ?? rawProv ?? "gemini";

  let baseUrl = String(raw.baseUrl ?? "").trim();
  const isParseableUrl = (() => {
    try {
      const parsed = new URL(baseUrl);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  })();
  if (
    !baseUrl ||
    !isParseableUrl ||
    (provider === "freellmapi" && isLocalhostUrl(baseUrl)) ||
    (inferred && baseUrl.includes("api.openai.com") && inferred.baseUrl !== baseUrl)
  ) {
    baseUrl = inferred?.baseUrl ?? defaultBaseUrlForProvider(provider);
  }

  let model = String(raw.model ?? "").trim();
  if (
    !model ||
    (inferred?.provider === "freellmapi" && model === "gpt-4o-mini") ||
    (inferred && model === "gpt-4o-mini" && provider !== "openai-compatible")
  ) {
    model = inferred?.model || "auto";
  }

  return {
    id: String(raw.id || `ck_${provider}_${index}`),
    provider,
    label: raw.label || inferred?.label || provider,
    apiKey,
    model,
    baseUrl,
    enabled: raw.enabled !== false,
  };
}

function normalizeVaultPayload(
  input: Partial<LocalSecretsVault>,
): LocalSecretsVault {
  const seenKeys = new Set<string>();
  const cloudKeys: CloudKeyEntry[] = [];

  if (Array.isArray(input.cloudKeys)) {
    input.cloudKeys.forEach((entry, idx) => {
      const normalized = normalizeSingleEntry(entry, idx);
      if (normalized && !seenKeys.has(normalized.apiKey)) {
        seenKeys.add(normalized.apiKey);
        cloudKeys.push(normalized);
      }
    });
  }

  const primaryKey = String(input.apiKey ?? "").trim();
  if (primaryKey && !seenKeys.has(primaryKey)) {
    const inferred = inferProviderFromKey(primaryKey);
    const fallbackProv: Exclude<AiProviderId, "auto-cloud"> =
      input.provider && input.provider !== "auto-cloud"
        ? input.provider
        : inferred?.provider ?? "gemini";
    const normalizedPrimary = normalizeSingleEntry(
      {
        id: `ck_primary_${fallbackProv}`,
        provider: fallbackProv,
        apiKey: primaryKey,
        model: input.model,
        baseUrl: input.baseUrl,
        enabled: true,
      },
      cloudKeys.length,
    );
    if (normalizedPrimary) {
      seenKeys.add(normalizedPrimary.apiKey);
      cloudKeys.unshift(normalizedPrimary);
    }
  }

  const activeEntry =
    cloudKeys.find((k) => k.enabled !== false && k.provider === "freellmapi") ??
    cloudKeys.find((k) => k.enabled !== false) ??
    cloudKeys[0];

  const provider: AiProviderId =
    cloudKeys.filter((k) => k.enabled !== false).length > 1
      ? "auto-cloud"
      : activeEntry?.provider ??
        (input.provider && input.provider !== "auto-cloud"
          ? input.provider
          : "gemini");

  return {
    provider,
    apiKey: activeEntry?.apiKey ?? primaryKey,
    model: activeEntry?.model || String(input.model ?? "").trim() || "auto",
    baseUrl: activeEntry?.baseUrl ?? String(input.baseUrl ?? "").trim(),
    cloudKeys,
    telegramBotToken: String(input.telegramBotToken ?? "").trim(),
    telegramChatId: String(input.telegramChatId ?? "").trim(),
    telegramManagementChatId: String(
      input.telegramManagementChatId ?? "",
    ).trim(),
    dailyTokenCap:
      typeof input.dailyTokenCap === "number" &&
      Number.isFinite(input.dailyTokenCap) &&
      input.dailyTokenCap >= 0
        ? Math.floor(input.dailyTokenCap)
        : DEFAULT_DAILY_TOKEN_CAP,
    updatedAt: input.updatedAt || new Date().toISOString(),
  };
}

const PROVIDER_FAILOVER_PRIORITY: Record<
  Exclude<AiProviderId, "auto-cloud">,
  number
> = {
  freellmapi: 0,
  gemini: 1,
  groq: 2,
  openrouter: 3,
  "openai-compatible": 4,
};

/**
 * Returns enabled keys in strict failover priority order:
 * 1) FreeLLMAPI (primary when host PC / tunnel is online)
 * 2) Gemini (only when FreeLLMAPI is unreachable / host PC is off)
 * 3) Groq (tertiary fallback)
 * 4) Other OpenAI-compatible / OpenRouter providers
 */
export function buildOrderedCloudPool(
  vault: LocalSecretsVault | null | undefined,
): CloudKeyEntry[] {
  if (!vault) return [];
  const normalized = normalizeVaultPayload(vault);
  const enabled = (normalized.cloudKeys ?? []).filter(
    (k) => k.enabled !== false && Boolean(k.apiKey.trim()),
  );
  return enabled
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const pa = PROVIDER_FAILOVER_PRIORITY[a.entry.provider] ?? 99;
      const pb = PROVIDER_FAILOVER_PRIORITY[b.entry.provider] ?? 99;
      return pa !== pb ? pa - pb : a.index - b.index;
    })
    .map((item) => item.entry);
}

export function hasAnyConfiguredAiKey(
  vault: LocalSecretsVault | null | undefined,
): boolean {
  return buildOrderedCloudPool(vault).length > 0;
}

function getOrCreateDevicePassphrase(): string {
  let stored = readStore("local", DEVICE_SEED_STORAGE_KEY);
  if (!stored) {
    const seedBytes = getRandomBytes(32);
    // Store obfuscated seed separately from vault ciphertext so raw vault JSON stays unreadable
    const xorMasked = seedBytes.map((b, idx) => b ^ ((0xa5 + idx * 17) & 0xff));
    stored = bytesToBase64(xorMasked);
    writeStore("local", DEVICE_SEED_STORAGE_KEY, stored);
  }
  const originTag =
    typeof globalThis !== "undefined" &&
    "location" in globalThis &&
    globalThis.location?.origin
      ? globalThis.location.origin
      : "gt-local-device";
  return `gt-device-wrap::${originTag}::${stored}`;
}

async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  usage: KeyUsage[],
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  const encoder = new TextEncoder();
  const keyMaterial = await subtle.importKey(
    "raw",
    encoder.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    usage,
  );
}

async function encryptVaultWithPassphrase(
  vault: LocalSecretsVault,
  passphrase: string,
  mode: "pin" | "device",
): Promise<EncryptedVaultEnvelope> {
  const subtle = getSubtleCrypto();
  const salt = getRandomBytes(SALT_BYTES);
  const iv = getRandomBytes(IV_BYTES);
  const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS, [
    "encrypt",
  ]);
  const encoded = new TextEncoder().encode(JSON.stringify(vault));
  const encryptedBuf = await subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoded,
  );
  return {
    version: 1,
    mode,
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(encryptedBuf)),
    updatedAt: vault.updatedAt || new Date().toISOString(),
  };
}

async function decryptVaultWithPassphrase(
  envelope: EncryptedVaultEnvelope,
  passphrase: string,
): Promise<LocalSecretsVault> {
  const subtle = getSubtleCrypto();
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const ciphertext = base64ToBytes(envelope.ciphertext);
  const key = await deriveAesKey(
    passphrase,
    salt,
    envelope.iterations || PBKDF2_ITERATIONS,
    ["decrypt"],
  );
  const decryptedBuf = await subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    ciphertext,
  );
  const jsonText = new TextDecoder().decode(decryptedBuf);
  const parsed = JSON.parse(jsonText) as Partial<LocalSecretsVault>;
  return normalizeVaultPayload(parsed);
}

/**
 * Chat-history encryption (point 3): the agent chat history contains real
 * business numbers, so it must not sit as plaintext JSON in localStorage.
 * These helpers encrypt arbitrary text with the same device-bound
 * AES-256-GCM/PBKDF2 crypto as the vault's device mode (300k iterations).
 * Honest limitation: the device passphrase seed itself lives (obfuscated) in
 * localStorage, so this stops casual inspection of stored history, not a
 * determined attacker with full device access. A PIN-keyed variant is not
 * possible here because the PIN is never persisted. Returns null when
 * WebCrypto is unavailable instead of throwing.
 */
export async function encryptHistoryText(
  plaintext: string,
): Promise<string | null> {
  try {
    const subtle = getSubtleCrypto();
    const salt = getRandomBytes(SALT_BYTES);
    const iv = getRandomBytes(IV_BYTES);
    const key = await deriveAesKey(
      getOrCreateDevicePassphrase(),
      salt,
      PBKDF2_ITERATIONS,
      ["encrypt"],
    );
    const encryptedBuf = await subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(plaintext),
    );
    return JSON.stringify({
      v: 1,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(encryptedBuf)),
    });
  } catch {
    return null;
  }
}

export async function decryptHistoryText(
  ciphertext: string,
): Promise<string | null> {
  try {
    const parsed = JSON.parse(ciphertext) as {
      v?: number;
      salt?: string;
      iv?: string;
      ct?: string;
    };
    if (
      parsed?.v !== 1 ||
      typeof parsed.salt !== "string" ||
      typeof parsed.iv !== "string" ||
      typeof parsed.ct !== "string"
    ) {
      return null;
    }
    const subtle = getSubtleCrypto();
    const key = await deriveAesKey(
      getOrCreateDevicePassphrase(),
      base64ToBytes(parsed.salt),
      PBKDF2_ITERATIONS,
      ["decrypt"],
    );
    const decryptedBuf = await subtle.decrypt(
      { name: "AES-GCM", iv: base64ToBytes(parsed.iv) },
      key,
      base64ToBytes(parsed.ct),
    );
    return new TextDecoder().decode(decryptedBuf);
  } catch {
    return null;
  }
}

function readEnvelope(): EncryptedVaultEnvelope | null {
  const raw = readStore("local", VAULT_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<EncryptedVaultEnvelope>;
    if (
      parsed &&
      parsed.version === 1 &&
      (parsed.mode === "pin" || parsed.mode === "device") &&
      typeof parsed.salt === "string" &&
      typeof parsed.iv === "string" &&
      typeof parsed.ciphertext === "string"
    ) {
      return parsed as EncryptedVaultEnvelope;
    }
  } catch {
    // ignore malformed envelope
  }
  return null;
}

function cacheSessionVault(vault: LocalSecretsVault): void {
  inMemoryVault = vault;
  try {
    const encoded = bytesToBase64(
      new TextEncoder().encode(JSON.stringify(vault)),
    );
    writeStore("session", SESSION_CACHE_KEY, encoded);
  } catch {
    // ignore sessionStorage failure
  }
}

function readSessionVault(): LocalSecretsVault | null {
  if (inMemoryVault) return inMemoryVault;
  const raw = readStore("session", SESSION_CACHE_KEY);
  if (!raw) return null;
  try {
    const jsonText = new TextDecoder().decode(base64ToBytes(raw));
    const parsed = normalizeVaultPayload(
      JSON.parse(jsonText) as Partial<LocalSecretsVault>,
    );
    inMemoryVault = parsed;
    return parsed;
  } catch {
    removeStore("session", SESSION_CACHE_KEY);
    return null;
  }
}

export function hasVault(): boolean {
  return readEnvelope() !== null;
}

export function getVaultStatus(): VaultStatus {
  const env = readEnvelope();
  if (!env) {
    return { hasVault: false, mode: "none", isLocked: false };
  }
  const unlocked = readSessionVault() !== null;
  return {
    hasVault: true,
    mode: env.mode,
    isLocked: env.mode === "pin" && !unlocked,
    updatedAt: env.updatedAt,
  };
}

/**
 * Synchronously returns the unlocked vault from memory or sessionStorage cache, or null if locked/absent.
 */
export function getUnlockedVaultSync(): LocalSecretsVault | null {
  return readSessionVault();
}

/**
 * Encrypts and persists the vault strictly inside localStorage.
 * - If `options.pin` is non-empty: locks with PBKDF2-SHA256 (300k iterations) + AES-256-GCM.
 * - If `options.disablePin`: switches to plaintext-free device-bound AES-256-GCM storage.
 * - Otherwise reuses active in-memory PIN if already unlocked in PIN mode, or uses device-bound AES-256-GCM.
 */
export async function saveVault(
  vaultInput: Partial<LocalSecretsVault>,
  options?: { pin?: string; disablePin?: boolean },
): Promise<LocalSecretsVault> {
  const normalized = normalizeVaultPayload({
    ...vaultInput,
    updatedAt: new Date().toISOString(),
  });

  const existing = readEnvelope();
  const explicitPin =
    typeof options?.pin === "string" ? options.pin.trim() : undefined;

  let mode: "pin" | "device";
  let passphrase: string;

  if (options?.disablePin) {
    mode = "device";
    passphrase = getOrCreateDevicePassphrase();
    inMemoryPin = null;
  } else if (explicitPin) {
    mode = "pin";
    passphrase = explicitPin;
    inMemoryPin = explicitPin;
  } else if (existing?.mode === "pin") {
    if (!inMemoryPin) {
      throw new VaultError(
        "PIN_REQUIRED",
        "يجب إدخال رمز الـ PIN لحفظ التعديلات على الخزنة المقفلة.",
      );
    }
    mode = "pin";
    passphrase = inMemoryPin;
  } else {
    mode = "device";
    passphrase = getOrCreateDevicePassphrase();
  }

  const envelope = await encryptVaultWithPassphrase(
    normalized,
    passphrase,
    mode,
  );
  writeStore("local", VAULT_STORAGE_KEY, JSON.stringify(envelope));
  cacheSessionVault(normalized);
  return normalized;
}

/**
 * Unlocks the local vault. Throws VaultError("PIN_REQUIRED" | "INVALID_PIN") when PIN fails.
 */
export async function unlockVault(
  pin?: string,
): Promise<LocalSecretsVault | null> {
  const env = readEnvelope();
  if (!env) return null;

  if (env.mode === "device") {
    const cached = readSessionVault();
    if (cached) return cached;
    try {
      const vault = await decryptVaultWithPassphrase(
        env,
        getOrCreateDevicePassphrase(),
      );
      cacheSessionVault(vault);
      return vault;
    } catch {
      throw new VaultError("CORRUPTED_VAULT", "تعذر فك تشفير الخزنة المحلية.");
    }
  }

  const trimmedPin = (pin ?? "").trim();
  if (!trimmedPin) {
    const cached = readSessionVault();
    if (cached) return cached;
    throw new VaultError(
      "PIN_REQUIRED",
      "الرجاء إدخال رمز الـ PIN لفتح الخزنة.",
    );
  }

  try {
    const vault = await decryptVaultWithPassphrase(env, trimmedPin);
    inMemoryPin = trimmedPin;
    cacheSessionVault(vault);
    return vault;
  } catch {
    throw new VaultError("INVALID_PIN", "رمز الـ PIN غير صحيح.");
  }
}

/**
 * Non-throwing unlock helper for startup/auto-unlock flows:
 * auto-decrypts device-mode vaults or returns session-cached PIN vaults; returns null if locked behind PIN.
 */
export async function tryAutoUnlockVault(): Promise<LocalSecretsVault | null> {
  const cached = readSessionVault();
  if (cached) return cached;
  const env = readEnvelope();
  if (!env || env.mode === "pin") return null;
  try {
    return await unlockVault();
  } catch {
    return null;
  }
}

/**
 * Updates or enables a local PIN on an already-unlocked vault.
 */
export async function setVaultPin(
  newPin: string,
  currentPin?: string,
): Promise<LocalSecretsVault> {
  const trimmed = newPin.trim();
  if (trimmed.length < 4) {
    throw new VaultError(
      "PIN_REQUIRED",
      "يجب أن يتكون رمز الـ PIN من 4 أرقام أو أحرف على الأقل.",
    );
  }
  const unlocked = readSessionVault() ?? (await unlockVault(currentPin));
  if (!unlocked) {
    throw new VaultError(
      "CORRUPTED_VAULT",
      "لا توجد بيانات محفوظة لتعيين رمز PIN لها.",
    );
  }
  return saveVault(unlocked, { pin: trimmed });
}

/**
 * Removes PIN protection while keeping encrypted device-local storage.
 */
export async function removeVaultPin(
  currentPin?: string,
): Promise<LocalSecretsVault | null> {
  const unlocked = readSessionVault() ?? (await unlockVault(currentPin));
  if (!unlocked) return null;
  return saveVault(unlocked, { disablePin: true });
}

/**
 * Locks the vault in the current tab by clearing memory and sessionStorage cache.
 */
export function lockVault(): void {
  inMemoryVault = null;
  inMemoryPin = null;
  removeStore("session", SESSION_CACHE_KEY);
}

/**
 * Adds or updates a cloud provider key inside the local vault's multi-key pool
 * without erasing existing keys for other providers.
 */
export async function addOrUpdateCloudKey(
  entry: Omit<CloudKeyEntry, "id"> & { id?: string },
  options?: { pin?: string },
): Promise<LocalSecretsVault> {
  const current = getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
  const existingKeys = [...(current?.cloudKeys ?? [])];
  const cleanKey = entry.apiKey.trim();
  const inferred = inferProviderFromKey(cleanKey);
  const resolvedProvider = inferred?.provider ?? entry.provider;

  const filtered = existingKeys.filter((k) => k.apiKey.trim() !== cleanKey);
  const newEntry: CloudKeyEntry = {
    id: entry.id || `ck_${resolvedProvider}_${Date.now()}`,
    provider: resolvedProvider,
    label: entry.label || inferred?.label || resolvedProvider,
    apiKey: cleanKey,
    model: entry.model?.trim() || inferred?.model || "auto",
    baseUrl:
      entry.baseUrl?.trim() ||
      inferred?.baseUrl ||
      defaultBaseUrlForProvider(resolvedProvider),
    enabled: entry.enabled !== false,
  };

  // Put newly added key first so it becomes immediately active in the pool
  const nextKeys = [newEntry, ...filtered];

  return saveVault(
    {
      ...(current ?? {}),
      provider: nextKeys.length > 1 ? "auto-cloud" : resolvedProvider,
      apiKey: newEntry.apiKey,
      model: newEntry.model || "auto",
      baseUrl: newEntry.baseUrl || "",
      cloudKeys: nextKeys,
    },
    options,
  );
}

/**
 * Removes a single key from the multi-key pool by id or apiKey.
 */
export async function removeCloudKey(
  idOrKey: string,
  options?: { pin?: string },
): Promise<LocalSecretsVault> {
  const current = getUnlockedVaultSync() ?? (await tryAutoUnlockVault());
  const nextKeys = (current?.cloudKeys ?? []).filter(
    (k) => k.id !== idOrKey && k.apiKey !== idOrKey,
  );
  const nextActive = nextKeys[0];
  return saveVault(
    {
      ...(current ?? {}),
      provider:
        nextKeys.length > 1
          ? "auto-cloud"
          : nextActive?.provider ?? "gemini",
      apiKey: nextActive?.apiKey ?? "",
      model: nextActive?.model ?? "auto",
      baseUrl: nextActive?.baseUrl ?? "",
      cloudKeys: nextKeys,
    },
    options,
  );
}

/**
 * Completely erases all local vault data, device seed, and session cache.
 */
export function clearVault(): void {
  lockVault();
  removeStore("local", VAULT_STORAGE_KEY);
  removeStore("local", DEVICE_SEED_STORAGE_KEY);
}

const FREELLM_KEY_REGEX = /\b(freellmapi-[0-9A-Za-z_-]{16,128})\b/g;
const GEMINI_KEY_REGEX = /\b(AIza[0-9A-Za-z_-]{20,64}|AQ\.[0-9A-Za-z._-]{20,120})\b/g;
const OPENAI_LIKE_KEY_REGEX =
  /\b(sk-(?:proj-|or-v1-|svcacct-|ant-)?[0-9A-Za-z_-]{16,180}|gsk_[0-9A-Za-z_-]{20,100})\b/g;
const TELEGRAM_TOKEN_REGEX = /\b(\d{8,12}:[A-Za-z0-9_-]{30,55})\b/g;

/**
 * Detects pasted API keys (FreeLLMAPI `freellmapi-...`, Gemini `AIza...`, OpenAI-compatible `sk-...` / `gsk_...`)
 * and Telegram bot tokens (`123456:AA...`) in chat text and redacts them with `••••`.
 */
export function detectAndExtractApiKey(text: string): DetectedApiKeyResult {
  if (!text) {
    return { found: false, redactedText: "" };
  }

  let telegramBotToken: string | undefined;

  const detectedKeys: DetectedApiKeyItem[] = [];
  const seenKeys = new Set<string>();

  const pushMatch = (
    rawKey: string,
    fallbackProvider: Exclude<AiProviderId, "auto-cloud">,
    fallbackBaseUrl: string,
    fallbackModel: string,
  ) => {
    const clean = rawKey.trim();
    if (!clean || seenKeys.has(clean)) return;
    seenKeys.add(clean);
    const spec = inferProviderFromKey(clean);
    detectedKeys.push({
      apiKey: clean,
      provider: spec?.provider ?? fallbackProvider,
      baseUrl: spec?.baseUrl ?? fallbackBaseUrl,
      model: spec?.model ?? fallbackModel,
    });
  };

  for (const m of text.match(new RegExp(FREELLM_KEY_REGEX.source, "gi")) ?? []) {
    pushMatch(m, "freellmapi", DEFAULT_FREELLM_BASE_URL, "auto");
  }
  for (const m of text.match(new RegExp(GEMINI_KEY_REGEX.source, "g")) ?? []) {
    pushMatch(m, "gemini", "", "auto");
  }
  for (const m of text.match(new RegExp(OPENAI_LIKE_KEY_REGEX.source, "g")) ?? []) {
    pushMatch(m, "openai-compatible", "https://api.openai.com/v1", "gpt-4o-mini");
  }

  const primary = detectedKeys[0];
  const apiKey = primary?.apiKey;
  const provider = primary?.provider;
  const baseUrl = primary?.baseUrl;
  const model = primary?.model;

  const tgMatches = text.match(new RegExp(TELEGRAM_TOKEN_REGEX.source, "g"));
  if (tgMatches && tgMatches.length > 0) {
    telegramBotToken = tgMatches[0];
  }

  const redactedText = redactApiKeys(text);
  return {
    found: Boolean(detectedKeys.length > 0 || telegramBotToken),
    apiKey,
    provider,
    baseUrl,
    model,
    detectedKeys: detectedKeys.length > 0 ? detectedKeys : undefined,
    telegramBotToken,
    redactedText,
  };
}

/**
 * Replaces any recognized API key or Telegram bot token in text with `••••`.
 */
export function redactApiKeys(text: string): string {
  if (!text) return "";
  return text
    .replace(new RegExp(FREELLM_KEY_REGEX.source, "gi"), "••••")
    .replace(new RegExp(GEMINI_KEY_REGEX.source, "g"), "••••")
    .replace(new RegExp(OPENAI_LIKE_KEY_REGEX.source, "g"), "••••")
    .replace(new RegExp(TELEGRAM_TOKEN_REGEX.source, "g"), "••••");
}

function getLocalDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getDailyTokenUsage(
  dateKey = getLocalDateKey(),
): DailyTokenUsage {
  const raw = readStore("local", TOKEN_USAGE_STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<DailyTokenUsage>;
      if (parsed && parsed.date === dateKey) {
        return {
          date: dateKey,
          promptTokens: Number(parsed.promptTokens) || 0,
          completionTokens: Number(parsed.completionTokens) || 0,
          totalTokens: Number(parsed.totalTokens) || 0,
          requests: Number(parsed.requests) || 0,
        };
      }
    } catch {
      // ignore corrupted token counter
    }
  }
  return {
    date: dateKey,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    requests: 0,
  };
}

export function addTokenUsage(
  delta: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  },
  dateKey = getLocalDateKey(),
): DailyTokenUsage {
  const current = getDailyTokenUsage(dateKey);
  const promptAdd = Math.max(0, Math.floor(delta.promptTokens ?? 0));
  const completionAdd = Math.max(0, Math.floor(delta.completionTokens ?? 0));
  const totalAdd =
    delta.totalTokens !== undefined
      ? Math.max(0, Math.floor(delta.totalTokens))
      : promptAdd + completionAdd;

  const updated: DailyTokenUsage = {
    date: dateKey,
    promptTokens: current.promptTokens + promptAdd,
    completionTokens: current.completionTokens + completionAdd,
    totalTokens: current.totalTokens + totalAdd,
    requests: current.requests + 1,
  };
  writeStore("local", TOKEN_USAGE_STORAGE_KEY, JSON.stringify(updated));
  return updated;
}

export function isTokenBudgetExceeded(
  cap?: number,
  dateKey = getLocalDateKey(),
): boolean {
  const effectiveCap =
    typeof cap === "number" && Number.isFinite(cap)
      ? cap
      : (readSessionVault()?.dailyTokenCap ?? DEFAULT_DAILY_TOKEN_CAP);
  if (effectiveCap <= 0) return false;
  return getDailyTokenUsage(dateKey).totalTokens >= effectiveCap;
}

export function resetDailyTokenUsage(): void {
  removeStore("local", TOKEN_USAGE_STORAGE_KEY);
}
