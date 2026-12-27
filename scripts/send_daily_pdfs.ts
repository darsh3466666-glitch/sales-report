#!/usr/bin/env tsx
/**
 * send_daily_pdfs.ts — Generates the EXACT "طباعة الموبايل (PDF)" (A4 portrait)
 * PDFs for BOTH:
 *   1) Sales Report (/sales-report/dashboard/)
 *   2) Weekly Cashflow Report (/sales-report/cashflow/)
 * using headless Edge/Chrome CDP (`Page.printToPDF`) with the exact same
 * CSS class (`.print-layout-mobile`) and `@page` rule as PrintDialog.tsx,
 * then sends both documents via Telegram Bot API `sendDocument`.
 *
 * Triggered by sales_watcher.py 15 minutes after the day's report stabilizes.
 *
 * Usage:
 *   npx tsx scripts/send_daily_pdfs.ts
 *   npx tsx scripts/send_daily_pdfs.ts --dry-run --out-dir <dir>
 *   npx tsx scripts/send_daily_pdfs.ts --only-chat 8848820529
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { REPO_ROOT } from "./lib/firestore-rest";

dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamily === "function") {
  net.setDefaultAutoSelectFamily(false);
}

const TELEGRAM_CONFIG_FILE = path.join(REPO_ROOT, "watcher_telegram.json");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const PUBLIC_DIR = path.join(REPO_ROOT, "public");
const BASE_PREFIX = "/sales-report";
const BLOCKED_CHAT_IDS = new Set(["932603210"]);

const BROWSER_CANDIDATES = [
  process.env.TELEGRAM_CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
].filter((p): p is string => Boolean(p && p.trim()));

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

function log(...args: unknown[]): void {
  console.error("[send_daily_pdfs]", ...args);
}

function findBrowserExecutable(): string | null {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isPlaceholder(val: string): boolean {
  return !val || val.startsWith("PASTE_");
}

function loadTelegramConfig(onlyChatId?: string): {
  token: string;
  chatIds: string[];
} | null {
  if (!fs.existsSync(TELEGRAM_CONFIG_FILE)) return null;
  try {
    const raw = JSON.parse(
      fs.readFileSync(TELEGRAM_CONFIG_FILE, "utf8"),
    ) as Record<string, unknown>;
    const token = String(raw.telegram_bot_token || "").trim();
    if (isPlaceholder(token)) return null;
    const chatIds: string[] = [];
    for (const key of ["telegram_chat_id", "telegram_management_chat_id"]) {
      const cid = String(raw[key] || "").trim();
      if (
        cid &&
        !isPlaceholder(cid) &&
        !BLOCKED_CHAT_IDS.has(cid) &&
        !chatIds.includes(cid)
      ) {
        chatIds.push(cid);
      }
    }
    const filtered = onlyChatId
      ? chatIds.filter((id) => id === onlyChatId)
      : chatIds;
    if (filtered.length === 0) return null;
    return { token, chatIds: filtered };
  } catch (err) {
    log("Failed reading watcher_telegram.json:", err);
    return null;
  }
}

function latestSalesReportDate(): string {
  try {
    const sales = JSON.parse(
      fs.readFileSync(path.join(PUBLIC_DIR, "sales_data.json"), "utf8"),
    ) as Array<{ report?: { report_date?: unknown } }>;
    let latest = "";
    for (const r of sales) {
      const d = String(r?.report?.report_date || "").slice(0, 10);
      if (d && d > latest) latest = d;
    }
    return latest;
  } catch {
    return "";
  }
}

function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function startStaticServer(): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === "/") {
        res.writeHead(302, { Location: `${BASE_PREFIX}/dashboard/` });
        res.end();
        return;
      }
      if (rel.startsWith(BASE_PREFIX)) {
        rel = rel.slice(BASE_PREFIX.length) || "/";
      }
      rel = rel.replace(/^\/+/, "");

      // Serve fresh JSON/data directly from public/ so live watcher updates
      // always appear even without rebuilding dist/.
      const tryPaths: string[] = [];
      if (rel.endsWith(".json") || rel.startsWith("data/")) {
        tryPaths.push(path.join(PUBLIC_DIR, rel));
      }
      const distCandidate = path.join(DIST_DIR, rel);
      tryPaths.push(distCandidate);
      tryPaths.push(path.join(distCandidate, "index.html"));
      tryPaths.push(path.join(DIST_DIR, "index.html"));

      const resolvedFile = tryPaths.find(
        (p) =>
          (p.startsWith(DIST_DIR) || p.startsWith(PUBLIC_DIR)) &&
          fs.existsSync(p) &&
          fs.statSync(p).isFile(),
      );

      if (!resolvedFile) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const ext = path.extname(resolvedFile).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": "no-store",
      });
      fs.createReadStream(resolvedFile).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed binding static server"));
        return;
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
            else entry.resolve(msg.result);
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("CDP connect timeout")),
        8000,
      );
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket error"));
      });
    });
    return new CdpClient(ws);
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function launchBrowserCdp(exe: string, userDataDir: string): Promise<{
  proc: ChildProcess;
  client: CdpClient;
}> {
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );

  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error("Headless browser startup timeout")),
      15_000,
    );
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        resolve(Number(m[1]));
      }
    };
    proc.stderr?.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Headless browser exited early (${code})`));
    });
  });

  let wsUrl: string | undefined;
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const targets = (await res.json()) as Array<{
          type?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) throw new Error("Could not find CDP page target");

  const client = await CdpClient.connect(wsUrl);
  await client.call("Page.enable");
  await client.call("Runtime.enable");
  await client.call("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  return { proc, client };
}

async function renderPageToMobilePdf(
  client: CdpClient,
  url: string,
  readySelector: string,
  extraWaitMs: number,
  pdfScale = 1,
): Promise<Buffer> {
  await client.call("Page.navigate", { url }, 30_000);

  // Wait up to 30s for SPA + data rows to render.
  const deadline = Date.now() + 30_000;
  let ready = false;
  while (Date.now() < deadline) {
    const evalRes = await client.call<{ result?: { value?: boolean } }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const rows = document.querySelectorAll(${JSON.stringify(readySelector)}).length;
          const bodyLen = (document.body?.innerText || "").trim().length;
          return rows > 0 && bodyLen > 120;
        })()`,
        returnByValue: true,
      },
    );
    if (evalRes?.result?.value) {
      ready = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  if (!ready) {
    throw new Error(`Timed out waiting for selector "${readySelector}" at ${url}`);
  }

  // Wait for fonts + live Firestore sync settle.
  await new Promise((r) => setTimeout(r, extraWaitMs));

  // Apply the EXACT same DOM & @page changes as PrintDialog.tsx handlePrint("mobile").
  await client.call("Runtime.evaluate", {
    expression: `(async () => {
      document.documentElement.classList.remove("dark");
      const container =
        document.querySelector(".print-layout-container") ||
        document.querySelector('[class*="print-layout-"]');
      if (container) {
        container.classList.remove("print-layout-pc", "print-layout-mobile");
        container.classList.add("print-layout-mobile");
      }
      let styleEl = document.getElementById("dynamic-print-page");
      if (!styleEl) {
        styleEl = document.createElement("style");
        styleEl.id = "dynamic-print-page";
        document.head.appendChild(styleEl);
      }
      styleEl.textContent =
        "@media print { " +
        "@page { size: A4 portrait !important; margin: 6mm 7mm !important; } " +
        "[data-sonner-toaster], [data-sonner-toast], .toaster, .no-print { display: none !important; } " +
        ".cashflow-table-container table { width: 100% !important; max-width: 100% !important; table-layout: auto !important; } " +
        ".cashflow-table-container th, .cashflow-table-container td { padding-left: 3px !important; padding-right: 3px !important; } " +
        "}";
      if (document.fonts) {
        await Promise.allSettled([document.fonts.ready]);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    })()`,
    awaitPromise: true,
  });

  await client.call("Emulation.setEmulatedMedia", { media: "print" });
  const pdfRes = await client.call<{ data?: string }>(
    "Page.printToPDF",
    {
      printBackground: true,
      preferCSSPageSize: true,
      paperWidth: 8.27,
      paperHeight: 11.69,
      marginTop: 0.24,
      marginBottom: 0.24,
      marginLeft: 0.28,
      marginRight: 0.28,
      scale: pdfScale,
    },
    45_000,
  );
  await client.call("Emulation.setEmulatedMedia", { media: "screen" });

  if (!pdfRes?.data) throw new Error(`Empty PDF output from ${url}`);
  return Buffer.from(pdfRes.data, "base64");
}

async function sendTelegramDocument(
  token: string,
  chatId: string,
  pdfBuf: Buffer,
  filename: string,
  caption: string,
): Promise<{ ok: boolean; error?: string }> {
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendDocument`;
  let lastErr = "unknown error";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 1500 * attempt));
    try {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("caption", caption.slice(0, 1000));
      form.append(
        "document",
        new Blob([new Uint8Array(pdfBuf)], { type: "application/pdf" }),
        filename,
      );
      const res = await fetch(url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(45_000),
      });
      const payload = (await res.json()) as { ok?: boolean; description?: string };
      if (payload.ok) return { ok: true };
      lastErr = String(payload.description || `HTTP ${res.status}`);
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: false, error: lastErr };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const outDirIdx = argv.indexOf("--out-dir");
  const outDir =
    outDirIdx >= 0 && argv[outDirIdx + 1]
      ? String(argv[outDirIdx + 1]).trim()
      : os.tmpdir();
  const chatIdx = argv.indexOf("--only-chat");
  const onlyChatId =
    chatIdx >= 0 && argv[chatIdx + 1] ? String(argv[chatIdx + 1]).trim() : undefined;

  const cfg = dryRun ? null : loadTelegramConfig(onlyChatId);
  if (!dryRun && !cfg) {
    log("Skipped: watcher_telegram.json missing or no allowed chat IDs.");
    process.exit(0);
  }

  const exe = findBrowserExecutable();
  if (!exe) {
    log("ERROR: No Edge/Chrome executable found for PDF rendering.");
    process.exit(1);
  }

  const reportDate = latestSalesReportDate() || localDateStr();
  const todayStr = localDateStr();
  const { server, baseUrl } = await startStaticServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-pdf-"));
  let proc: ChildProcess | null = null;
  let client: CdpClient | null = null;

  try {
    const started = await launchBrowserCdp(exe, userDataDir);
    proc = started.proc;
    client = started.client;

    const jobs = [
      {
        label: "sales",
        url: `${baseUrl}${BASE_PREFIX}/dashboard/`,
        readySelector: "table tbody tr",
        extraWaitMs: 2500,
        pdfScale: 1,
        filename: `تقرير_المبيعات_${reportDate}.pdf`,
        caption: `تقرير المبيعات اليومي الشامل (PDF) — ${reportDate}`,
      },
      {
        label: "cashflow",
        url: `${baseUrl}${BASE_PREFIX}/cashflow/`,
        readySelector: ".cashflow-table-container tbody tr",
        extraWaitMs: 5500, // allow live Firestore active_cycle hydration
        pdfScale: 0.88,
        filename: `تقرير_الكاش_فلو_${todayStr}.pdf`,
        caption: `تقرير الكاش فلو الأسبوعي (PDF) — ${todayStr}`,
      },
    ];

    const rendered: Array<{ job: (typeof jobs)[number]; buf: Buffer }> = [];
    for (const job of jobs) {
      log(`Rendering ${job.label} PDF from ${job.url}...`);
      const buf = await renderPageToMobilePdf(
        client,
        job.url,
        job.readySelector,
        job.extraWaitMs,
        job.pdfScale,
      );
      log(`Rendered ${job.filename}: ${buf.length} bytes`);
      rendered.push({ job, buf });
      if (dryRun) {
        fs.mkdirSync(outDir, { recursive: true });
        const dest = path.join(outDir, job.filename);
        fs.writeFileSync(dest, buf);
        console.log(`DRY_RUN_SAVED: ${dest} (${buf.length} bytes)`);
      }
    }

    if (dryRun || !cfg) return;

    let anyFailed = false;
    for (const chatId of cfg.chatIds) {
      for (const { job, buf } of rendered) {
        const res = await sendTelegramDocument(
          cfg.token,
          chatId,
          buf,
          job.filename,
          job.caption,
        );
        if (res.ok) {
          log(`Sent ${job.filename} -> ${chatId}`);
        } else {
          log(`FAILED ${job.filename} -> ${chatId}: ${res.error}`);
          anyFailed = true;
        }
      }
    }
    if (anyFailed) process.exit(1);
  } finally {
    if (client) {
      await Promise.race([
        client.call("Browser.close").catch(() => {}),
        new Promise((r) => setTimeout(r, 1500)),
      ]);
      client.close();
    }
    if (proc) {
      proc.stderr?.destroy();
      if (process.platform === "win32" && proc.pid) {
        try {
          spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 3000,
          });
        } catch {
          // ignore
        }
      } else if (!proc.killed) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      proc.unref();
    }
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp lock cleanup on Windows
    }
  }
}

main().catch((err) => {
  log("FAILED:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
