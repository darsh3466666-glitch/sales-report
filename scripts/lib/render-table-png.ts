/**
 * Renders ExportTableSpec tables to PNG Buffers in Node using headless
 * Edge/Chrome over CDP (no extra npm packages, zero DOM polyfills).
 *
 * Uses the exact same visual layout, Cairo Arabic font, and 80-row cap as
 * src/lib/agent/telegram-image.ts. Returns null when no Chromium browser is
 * found, the row cap is exceeded, or rendering fails — callers fall back to
 * the organised text block.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ExportTableSpec } from "../../src/lib/agent/types";
import { REPO_ROOT } from "./firestore-rest";

const MAX_IMAGE_ROWS = 80;
const CARD_WIDTH_PX = 900;
const RENDER_TIMEOUT_MS = 25_000;

const BROWSER_CANDIDATES = [
  process.env.TELEGRAM_CHROME_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].filter((p): p is string => Boolean(p && p.trim()));

function findBrowserExecutable(): string | null {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtCell(value: unknown, colType?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    if (colType === "percent") {
      const pct = Math.abs(value) <= 1 ? value * 100 : value;
      return `${pct.toFixed(1)}%`;
    }
    if (Number.isInteger(value)) return value.toLocaleString("en-US");
    return value.toLocaleString("en-US", {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2,
    });
  }
  return String(value);
}

function fontFaceCss(): string {
  const fontsDir = path.join(REPO_ROOT, "node_modules", "@fontsource", "cairo", "files");
  const defs: Array<{ file: string; weight: number }> = [
    { file: "cairo-arabic-400-normal.woff2", weight: 400 },
    { file: "cairo-latin-400-normal.woff2", weight: 400 },
    { file: "cairo-arabic-700-normal.woff2", weight: 700 },
    { file: "cairo-latin-700-normal.woff2", weight: 700 },
  ];
  return defs
    .map(({ file, weight }) => {
      const full = path.join(fontsDir, file);
      if (!fs.existsSync(full)) return "";
      const url = pathToFileURL(full).href;
      return `@font-face { font-family: 'Cairo'; font-style: normal; font-weight: ${weight}; src: url('${url}') format('woff2'); }`;
    })
    .filter(Boolean)
    .join("\n");
}

function buildTableHtml(table: ExportTableSpec): string {
  const alignCss = (align?: string) =>
    align === "left" ? "left" : align === "center" ? "center" : "right";

  const headersHtml = table.columns
    .map(
      (col) =>
        `<th style="background:#145b57;color:#ffffff;font-weight:700;padding:8px 6px;border:1px solid #145b57;text-align:${alignCss(col.align)};white-space:nowrap;">${escapeHtml(col.header)}</th>`,
    )
    .join("");

  const rowsHtml = table.rows
    .map((row, idx) => {
      const bg = idx % 2 === 0 ? "#ffffff" : "#eff8f7";
      const cells = table.columns
        .map((col) => {
          const fw = col.key === "required" ? "700" : "400";
          const ws = col.key === "notes" || col.key === "customer" ? "normal" : "nowrap";
          return `<td style="padding:7px 6px;border:1px solid #9ed7d2;text-align:${alignCss(col.align)};font-weight:${fw};white-space:${ws};">${escapeHtml(fmtCell(row[col.key], col.type))}</td>`;
        })
        .join("");
      return `<tr style="background:${bg};">${cells}</tr>`;
    })
    .join("");

  const totalsHtml = table.totalsRow
    ? `<tr style="background:#d9efec;font-weight:700;">${table.columns
        .map(
          (col) =>
            `<td style="padding:8px 6px;border:1px solid #145b57;text-align:${alignCss(col.align)};font-weight:700;white-space:nowrap;">${escapeHtml(fmtCell(table.totalsRow![col.key], col.type))}</td>`,
        )
        .join("")}</tr>`
    : "";

  const subtitleHtml = table.subtitle
    ? `<div style="font-size:13px;font-weight:400;color:#3a6b68;margin-bottom:12px;">${escapeHtml(table.subtitle)}</div>`
    : "";

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<style>
${fontFaceCss()}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: ${CARD_WIDTH_PX}px;
  background: #ffffff;
  font-family: 'Cairo', 'Segoe UI', Tahoma, sans-serif;
  color: #145b57;
  direction: rtl;
}
</style>
</head>
<body>
  <div id="card" dir="rtl" style="width:${CARD_WIDTH_PX}px;padding:20px 24px;background:#ffffff;color:#145b57;direction:rtl;">
    <div style="font-size:17px;font-weight:700;margin-bottom:4px;">${escapeHtml(table.title)}</div>
    ${subtitleHtml}
    <table style="width:100%;border-collapse:collapse;font-size:13px;">
      <thead><tr>${headersHtml}</tr></thead>
      <tbody>${rowsHtml}${totalsHtml}</tbody>
    </table>
    <div style="font-size:11px;color:#7a9a97;margin-top:10px;">شركة النور للأعلاف — ${escapeHtml(table.generatedAt || "")}</div>
  </div>
</body>
</html>`;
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
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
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
        () => reject(new Error("CDP websocket connect timeout")),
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

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timeout: ${method}`));
      }, 15_000);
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
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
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
      "--allow-file-access-from-files",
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
      10_000,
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
  for (let i = 0; i < 15; i++) {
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
      // retry briefly
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!wsUrl) {
    throw new Error("Could not find CDP page target");
  }

  const client = await CdpClient.connect(wsUrl);
  await client.call("Page.enable");
  await client.call("Runtime.enable");
  return { proc, client };
}

async function renderOneWithClient(
  client: CdpClient,
  frameId: string,
  table: ExportTableSpec,
): Promise<Buffer | null> {
  if (table.rows.length > MAX_IMAGE_ROWS) return null;
  const html = buildTableHtml(table);

  await client.call("Emulation.setDeviceMetricsOverride", {
    width: CARD_WIDTH_PX,
    height: 1200,
    deviceScaleFactor: 2,
    mobile: false,
  });
  await client.call("Page.setDocumentContent", { frameId, html });

  const evalRes = await client.call<{
    result?: { value?: number };
  }>("Runtime.evaluate", {
    expression: `(async () => {
      if (document.fonts) {
        await Promise.allSettled([
          document.fonts.load('400 14px Cairo', 'أبجد 0123456789'),
          document.fonts.load('700 14px Cairo', 'أبجد 0123456789'),
        ]);
        await document.fonts.ready;
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const el = document.getElementById('card');
      return Math.max(120, Math.ceil(el ? el.getBoundingClientRect().height : document.documentElement.scrollHeight));
    })()`,
    awaitPromise: true,
    returnByValue: true,
  });

  const height = Math.min(8000, Math.max(120, Number(evalRes?.result?.value || 800)));
  await client.call("Emulation.setDeviceMetricsOverride", {
    width: CARD_WIDTH_PX,
    height,
    deviceScaleFactor: 2,
    mobile: false,
  });

  const shot = await client.call<{ data?: string }>("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    clip: { x: 0, y: 0, width: CARD_WIDTH_PX, height, scale: 1 },
  });
  if (!shot?.data) return null;
  const buf = Buffer.from(shot.data, "base64");
  return buf.length > 0 ? buf : null;
}

/**
 * Renders a batch of ExportTableSpec objects using a single headless browser
 * session. Never throws; returns null for any table that cannot be rendered.
 */
export async function renderTableSpecsToPngBuffers(
  tables: ExportTableSpec[],
): Promise<Array<Buffer | null>> {
  const results: Array<Buffer | null> = tables.map(() => null);
  const eligibleIndices = tables
    .map((t, i) => (t.rows.length <= MAX_IMAGE_ROWS ? i : -1))
    .filter((i) => i >= 0);
  if (eligibleIndices.length === 0) return results;

  const exe = findBrowserExecutable();
  if (!exe) {
    console.warn("[render-table-png] No Edge/Chrome executable found; falling back to text.");
    return results;
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tg-table-png-"));
  let proc: ChildProcess | null = null;
  let client: CdpClient | null = null;

  let launchTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const started = await Promise.race([
      launchBrowserCdp(exe, userDataDir),
      new Promise<never>((_, reject) => {
        launchTimer = setTimeout(
          () => reject(new Error("Browser launch timeout")),
          RENDER_TIMEOUT_MS,
        );
      }),
    ]);
    clearTimeout(launchTimer);
    proc = started.proc;
    client = started.client;

    const tree = await client.call<{
      frameTree?: { frame?: { id?: string } };
    }>("Page.getFrameTree");
    const frameId = tree?.frameTree?.frame?.id;
    if (!frameId) throw new Error("Missing CDP main frameId");

    for (const idx of eligibleIndices) {
      try {
        results[idx] = await renderOneWithClient(client, frameId, tables[idx]);
      } catch (err) {
        console.warn(`[render-table-png] Failed rendering table ${tables[idx].id}:`, err);
        results[idx] = null;
      }
    }
  } catch (err) {
    console.warn("[render-table-png] Browser PNG renderer failed, falling back to text:", err);
  } finally {
    clearTimeout(launchTimer);
    if (client) {
      await Promise.race([
        client.call("Browser.close").catch(() => {}),
        new Promise((r) => {
          closeTimer = setTimeout(r, 1500);
        }),
      ]);
      clearTimeout(closeTimer);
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
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore locked temp cleanup on Windows
    }
  }

  return results;
}

export async function renderTableSpecToPngBuffer(
  table: ExportTableSpec,
): Promise<Buffer | null> {
  const [buf] = await renderTableSpecsToPngBuffers([table]);
  return buf ?? null;
}
