import type {
  AgentQueryResult,
  AgentToolContext,
  ExportColumnSpec,
  ExportRowRecord,
  ExportTableSpec,
} from "./types";
import {
  fetchFreellmTunnelUrl,
  getLocalFreellmTunnelUrl,
} from "./settings-sync";
import {
  attachStandardActions,
  isExplicitSourceDbIntent,
  normalizeQueryText,
} from "./query-engine";

export { isExplicitSourceDbIntent };

const SOURCE_DB_TIMEOUT_MS = 4500;
const MAX_SQL_LIMIT = 200;
const LOCAL_PROXY_FALLBACK = "http://127.0.0.1:31416";

const FORBIDDEN_SQL_REGEX =
  /\b(ATTACH|DETACH|PRAGMA|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|LOAD_EXTENSION)\b/i;

export interface SourceDbSearchRow {
  file_name: string;
  sheet_name: string;
  table_name: string;
  row_num: number;
  date_iso: string;
  data: Record<string, unknown>;
}

export interface SourceDbSearchResponse {
  ok: boolean;
  ready?: boolean;
  count: number;
  totalMatched?: number;
  truncated?: boolean;
  durationMs?: number;
  rows: SourceDbSearchRow[];
  error?: string;
}

export interface SourceDbSchemaResponse {
  ok: boolean;
  ready?: boolean;
  files?: Array<{
    file_key: string;
    file_name: string;
    indexed_at: string;
    sheet_count: number;
    total_rows: number;
  }>;
  tables?: Array<{
    table_name: string;
    file_name: string;
    sheet_name: string;
    row_count: number;
    columns: string[];
  }>;
  error?: string;
}

export interface SourceDbSqlResponse {
  ok: boolean;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  rowCount?: number;
  truncated?: boolean;
  durationMs?: number;
  error?: string;
}

function stripV1Suffix(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
}

async function resolveSourceDbBaseUrls(): Promise<string[]> {
  const urls: string[] = [];
  const isNodeEnv =
    typeof window === "undefined" &&
    typeof process !== "undefined" &&
    Boolean(process.versions?.node);
  if (isNodeEnv) {
    urls.push(LOCAL_PROXY_FALLBACK);
  }
  const localCached = getLocalFreellmTunnelUrl();
  if (localCached?.url) {
    const clean = stripV1Suffix(localCached.url);
    if (!urls.includes(clean)) urls.push(clean);
  }
  const remote = await fetchFreellmTunnelUrl().catch(() => null);
  if (remote?.url) {
    const clean = stripV1Suffix(remote.url);
    if (!urls.includes(clean)) {
      if (isNodeEnv) urls.push(clean);
      else urls.unshift(clean);
    }
  }
  if (typeof window !== "undefined" && !urls.includes(LOCAL_PROXY_FALLBACK)) {
    urls.push(LOCAL_PROXY_FALLBACK);
  }
  return urls;
}

async function fetchSourceDbJson<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const baseUrls = await resolveSourceDbBaseUrls();
  if (baseUrls.length === 0) {
    throw new Error(
      "نفق الكمبيوتر المحلي (freellm_tunnel) غير متصل حالياً — شغل الكمبيوتر ومراقب المبيعات للوصول إلى قاعدة الملفات المصدرية.",
    );
  }

  let lastError: unknown = null;
  for (const base of baseUrls) {
    try {
      const res = await fetch(`${base}${path}`, {
        ...init,
        signal: AbortSignal.timeout(SOURCE_DB_TIMEOUT_MS),
      });
      const json = (await res.json().catch(() => null)) as
        | (T & { ok?: boolean; error?: string })
        | null;
      if (!res.ok) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      if (!json) {
        throw new Error("استجابة فارغة من خادم قاعدة الملفات المصدرية.");
      }
      return json;
    } catch (err) {
      lastError = err;
    }
  }

  const msg =
    lastError instanceof Error ? lastError.message : String(lastError || "");
  throw new Error(
    `تعذر الوصول إلى قاعدة الملفات المصدرية على الكمبيوتر (${msg || "النفق غير متاح حالياً"}).`,
  );
}

export function validateReadOnlySqlClient(rawSql: string): string {
  const sql = String(rawSql || "").trim();
  if (!sql) {
    throw new Error("استعلام SQL فارغ.");
  }
  if (sql.includes(";")) {
    throw new Error("يُمنع استخدام الفاصلة المنقوطة (;) في استعلامات SQL.");
  }
  if (sql.includes("--") || sql.includes("/*") || sql.includes("*/")) {
    throw new Error("يُمنع استخدام تعليقات SQL (-- أو /* */).");
  }
  if (!/^(SELECT|WITH)\b/i.test(sql)) {
    throw new Error("يُسمح فقط باستعلامات القراءة (SELECT / WITH).");
  }
  const forbidden = sql.match(FORBIDDEN_SQL_REGEX);
  if (forbidden) {
    throw new Error(`أمر SQL غير مسموح: ${forbidden[1].toUpperCase()}`);
  }
  const limitMatch = sql.match(/\bLIMIT\s+(\d+)(?:\s+OFFSET\s+\d+)?\s*$/i);
  if (limitMatch) {
    const requested = Number(limitMatch[1]);
    if (requested > MAX_SQL_LIMIT) {
      return sql.replace(/\bLIMIT\s+\d+/i, `LIMIT ${MAX_SQL_LIMIT}`);
    }
    return sql;
  }
  return `SELECT * FROM (${sql}) AS _q LIMIT ${MAX_SQL_LIMIT}`;
}

export async function getSourceDbSchema(): Promise<SourceDbSchemaResponse> {
  return fetchSourceDbJson<SourceDbSchemaResponse>("/source-db/schema", {
    method: "GET",
  });
}

export async function searchSourceDb(params: {
  q?: string;
  customer?: string;
  product?: string;
  date?: string;
  table?: string;
  limit?: number;
}): Promise<SourceDbSearchResponse> {
  const limit = Math.max(1, Math.min(Number(params.limit) || 50, MAX_SQL_LIMIT));
  return fetchSourceDbJson<SourceDbSearchResponse>("/source-db/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      q: params.q || "",
      customer: params.customer || "",
      product: params.product || "",
      date: params.date || "",
      table: params.table || "",
      limit,
    }),
  });
}

export async function querySourceDbSql(
  sql: string,
): Promise<SourceDbSqlResponse> {
  const safeSql = validateReadOnlySqlClient(sql);
  return fetchSourceDbJson<SourceDbSqlResponse>("/source-db/query", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql: safeSql }),
  });
}

const ARABIC_MONTH_TO_NUM: Record<string, string> = {
  يناير: "01",
  فبراير: "02",
  مارس: "03",
  ابريل: "04",
  أبريل: "04",
  مايو: "05",
  يونيو: "06",
  يونية: "06",
  يوليو: "07",
  يولية: "07",
  اغسطس: "08",
  أغسطس: "08",
  سبتمبر: "09",
  اكتوبر: "10",
  أكتوبر: "10",
  نوفمبر: "11",
  ديسمبر: "12",
};

const SOURCE_NOISE_WORDS = new Set([
  "ابحث",
  "بحث",
  "دور",
  "هات",
  "جيب",
  "اعرض",
  "عايز",
  "ممكن",
  "لو",
  "سمحت",
  "في",
  "من",
  "عن",
  "على",
  "علي",
  "الي",
  "إلى",
  "الملفات",
  "المصدرية",
  "المصدريه",
  "المصدر",
  "ملفات",
  "ملف",
  "الاكسيل",
  "الإكسيل",
  "اكسيل",
  "شيت",
  "التقرير",
  "تقرير",
  "الاسعار",
  "اسعار",
  "سعر",
  "بكام",
  "قديم",
  "قديمه",
  "قديمة",
  "اول",
  "أول",
  "بدايه",
  "بداية",
  "السنه",
  "السنة",
  "شهر",
  "يوم",
  "تاريخ",
  "فاتوره",
  "فاتورة",
  "فواتير",
  "بيانات",
  "كشف",
  "العميل",
  "عميل",
  "الصنف",
  "صنف",
  "كان",
  "كم",
  "كام",
  "اخر",
  "آخر",
  "حسابه",
  "حسابها",
  "رصيده",
  "رصيدها",
  "سعره",
  "سعرها",
  "اسعاره",
  "تفاصيله",
  "تفاصيلها",
  "مشترياته",
  "مشترياتها",
  "مديونيته",
  "عليه",
  "عليها",
  "كامل",
  "كاملة",
  "بالكامل",
  "كمل",
  "كمّل",
  "كله",
  "كلها",
  "باقي",
  "الباقي",
  "اكتر",
  "أكثر",
  "المزيد",
  "تاني",
]);

export function extractSourceSearchParams(
  rawInput: string,
  context?: AgentToolContext,
): { q: string; date: string } {
  const norm = normalizeQueryText(rawInput);
  let date = "";

  const isoFull = rawInput.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const isoMonth = rawInput.match(/\b(\d{4}-\d{2})\b/);
  if (isoFull) {
    date = isoFull[1];
  } else if (isoMonth) {
    date = isoMonth[1];
  } else {
    const reports = Array.isArray(context?.datasets?.sales)
      ? (context.datasets.sales as any[])
      : [];
    const currentYear = String(
      reports[0]?.report?.report_date || new Date().toISOString(),
    ).slice(0, 4);

    for (const [mName, mNum] of Object.entries(ARABIC_MONTH_TO_NUM)) {
      if (norm.includes(normalizeQueryText(mName))) {
        date = `${currentYear}-${mNum}`;
        break;
      }
    }
    if (!date) {
      const monthNumMatch = norm.match(/(?:شهر|رقم)\s*(\d{1,2})\b/);
      if (monthNumMatch) {
        const m = Number(monthNumMatch[1]);
        if (m >= 1 && m <= 12) {
          date = `${currentYear}-${String(m).padStart(2, "0")}`;
        }
      }
    }
  }

  const tokens = norm
    .replace(/[؟?!.,،؛:()[\]{}]/g, " ")
    .split(/\s+/)
    .filter((tok) => {
      if (!tok || tok.length < 2) return false;
      if (SOURCE_NOISE_WORDS.has(tok)) return false;
      if (tok in ARABIC_MONTH_TO_NUM) return false;
      if (/^\d{4}(-\d{2}){0,2}$/.test(tok)) return false;
      return true;
    });

  return {
    q: tokens.join(" ").trim(),
    date,
  };
}

export function formatSourceSearchResult(
  res: SourceDbSearchResponse,
  label: string,
): AgentQueryResult {
  const rows = res.rows || [];
  if (rows.length === 0) {
    return {
      answer: `لم يتم العثور على صفوف مطابقة في الملفات المصدرية (${label}).`,
      source: "deterministic",
      section: "source",
    };
  }

  // Collect up to 6 most common data columns across returned rows
  const colFreq = new Map<string, number>();
  for (const r of rows) {
    for (const k of Object.keys(r.data || {})) {
      colFreq.set(k, (colFreq.get(k) || 0) + 1);
    }
  }
  const topDataCols = Array.from(colFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k]) => k);

  const columns: ExportColumnSpec[] = [
    { key: "_file", header: "الملف", type: "string", width: 20 },
    { key: "_sheet", header: "الشيت", type: "string", width: 18 },
    { key: "_date", header: "التاريخ", type: "date", width: 12 },
    ...topDataCols.map((col) => ({
      key: col,
      header: col,
      type: "string" as const,
      width: 16,
    })),
  ];

  const tableRows: ExportRowRecord[] = rows.map((r) => {
    const out: ExportRowRecord = {
      _file: r.file_name,
      _sheet: r.sheet_name,
      _date: r.date_iso || "",
    };
    for (const col of topDataCols) {
      const v = r.data?.[col];
      out[col] =
        v === null || v === undefined
          ? ""
          : typeof v === "number" || typeof v === "boolean"
            ? v
            : String(v);
    }
    return out;
  });

  const sampleLines = rows.slice(0, 5).map((r, i) => {
    const snippet = topDataCols
      .slice(0, 4)
      .map((c) => (r.data?.[c] !== undefined ? `${c}: ${r.data[c]}` : ""))
      .filter(Boolean)
      .join(" | ");
    return `${i + 1}) [${r.file_name} — ${r.sheet_name}${r.date_iso ? ` | ${r.date_iso}` : ""}] ${snippet}`;
  });

  const totalText = res.totalMatched ?? rows.length;
  const table: ExportTableSpec = {
    title: `نتائج البحث في الملفات المصدرية (${label})`,
    subtitle: `إجمالي المطابق: ${totalText} صف (المعروض: ${rows.length})`,
    sheetName: "نتائج المصدر",
    columns,
    rows: tableRows,
  };

  return attachStandardActions(
    {
      answer: `نتائج البحث المباشر في قاعدة الملفات المصدرية (0 توكنز) — إجمالي المطابق: ${totalText} صف (المعروض ${rows.length}):\n${sampleLines.join("\n")}`,
      source: "deterministic",
      section: "source",
      kpis: [
        {
          label: "إجمالي المطابق",
          value: String(totalText),
          tone: "info",
        },
        {
          label: "الصفوف المعروضة",
          value: String(rows.length),
          tone: "success",
        },
      ],
      table,
      citations: [
        {
          label: `قاعدة الملفات المصدرية (${rows[0]?.file_name || "Excel"})`,
          section: "source",
          date: rows[0]?.date_iso || undefined,
        },
      ],
    },
    `بحث المصدر - ${label}`,
  );
}
