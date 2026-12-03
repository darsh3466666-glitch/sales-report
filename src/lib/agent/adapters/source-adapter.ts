import type {
  AgentQueryResult,
  AgentToolContext,
  AgentToolDefinition,
  ExportColumnSpec,
  ExportRowRecord,
  ExportTableSpec,
  SectionAdapter,
} from "../types";
import {
  formatSourceSearchResult,
  getSourceDbSchema,
  querySourceDbSql,
  searchSourceDb,
} from "../source-db";

const getSourceDbSchemaTool: AgentToolDefinition = {
  name: "get_source_db_schema",
  section: "source",
  description:
    "قراءة هيكل قاعدة بيانات الملفات المصدرية المحلية (SQLite): أسماء الملفات، الشيتات، أسماء الجداول (table_name)، والأعمدة المتاحة داخل كل شيت.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {},
  },
  async execute(): Promise<AgentQueryResult> {
    try {
      const schema = await getSourceDbSchema();
      if (!schema.ok || !schema.tables?.length) {
        return {
          answer:
            schema.error ||
            "قاعدة الملفات المصدرية غير مبنية بعد على الكمبيوتر.",
          source: "deterministic",
          section: "source",
        };
      }
      const rows: ExportRowRecord[] = schema.tables.map((t) => ({
        table_name: t.table_name,
        file_name: t.file_name,
        sheet_name: t.sheet_name,
        row_count: t.row_count,
        columns: t.columns.join("، "),
      }));
      const table: ExportTableSpec = {
        title: "جداول الملفات المصدرية المتاحة (SQLite)",
        sheetName: "هيكل المصدر",
        columns: [
          { key: "table_name", header: "الجدول", type: "string", width: 16 },
          { key: "file_name", header: "الملف", type: "string", width: 24 },
          { key: "sheet_name", header: "الشيت", type: "string", width: 22 },
          { key: "row_count", header: "الصفوف", type: "number", width: 10 },
          { key: "columns", header: "الأعمدة", type: "string", width: 45 },
        ],
        rows,
      };
      return {
        answer: `قاعدة الملفات المصدرية متصلة وتضم ${schema.files?.length ?? 0} ملفات و${schema.tables.length} جدولاً جاهزاً للاستعلام.`,
        source: "deterministic",
        section: "source",
        table,
      };
    } catch (err) {
      return {
        answer:
          err instanceof Error
            ? err.message
            : "تعذر الوصول لهيكل الملفات المصدرية.",
        source: "deterministic",
        section: "source",
      };
    }
  },
};

const searchSourceDbTool: AgentToolDefinition = {
  name: "search_source_db",
  section: "source",
  description:
    "بحث مباشر للقراءة فقط في جميع ملفات الإكسيل المصدرية المفهرسة في SQLite حسب اسم العميل أو الصنف أو التاريخ (YYYY-MM-DD أو YYYY-MM) أو كلمة مفتاحية.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      q: {
        type: "string",
        description: "كلمات بحث عامة (عميل أو صنف أو فاتورة).",
      },
      customer: {
        type: "string",
        description: "اسم العميل (اختياري).",
      },
      product: {
        type: "string",
        description: "اسم الصنف (اختياري).",
      },
      date: {
        type: "string",
        description: "تاريخ أو شهر بصيغة YYYY-MM-DD أو YYYY-MM (اختياري).",
      },
      limit: {
        type: "integer",
        description: "الحد الأقصى للصفوف (حتى 200، الافتراضي 50).",
      },
    },
  },
  async execute(args): Promise<AgentQueryResult> {
    try {
      const res = await searchSourceDb({
        q: typeof args.q === "string" ? args.q : undefined,
        customer: typeof args.customer === "string" ? args.customer : undefined,
        product: typeof args.product === "string" ? args.product : undefined,
        date: typeof args.date === "string" ? args.date : undefined,
        limit: typeof args.limit === "number" ? args.limit : 50,
      });
      const label = [args.customer, args.product, args.date, args.q]
        .filter((v) => typeof v === "string" && v.trim())
        .join(" / ");
      return formatSourceSearchResult(res, label || "بحث المصدر");
    } catch (err) {
      return {
        answer:
          err instanceof Error
            ? err.message
            : "تعذر البحث في قاعدة الملفات المصدرية.",
        source: "deterministic",
        section: "source",
      };
    }
  },
};

const querySourceDbSqlTool: AgentToolDefinition = {
  name: "query_source_db_sql",
  section: "source",
  description:
    "تنفيذ استعلام SQL للقراءة فقط (SELECT أو WITH فقط، بحد أقصى LIMIT 200، ومهلة 3 ثواني، وممنوع ; أو ATTACH أو PRAGMA) على جداول الملفات المصدرية لتحليل الأسعار التاريخية أو التجميعات أو المقارنات. استدعِ get_source_db_schema أولاً لمعرفة أسماء الجداول والأعمدة الدقيقة.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: {
      sql: {
        type: "string",
        description:
          "استعلام SELECT صالح لـ SQLite بدون فاصلة منقوطة (;) مع استخدام علامات اقتباس مزدوجة للأعمدة العربية.",
      },
    },
    required: ["sql"],
  },
  async execute(args): Promise<AgentQueryResult> {
    const sql = typeof args.sql === "string" ? args.sql : "";
    try {
      const res = await querySourceDbSql(sql);
      const rows = res.rows || [];
      const cols = res.columns || (rows[0] ? Object.keys(rows[0]) : []);
      if (rows.length === 0) {
        return {
          answer: "نفّذ الاستعلام بنجاح ولكن لم يُرجع أي صفوف.",
          source: "deterministic",
          section: "source",
        };
      }
      const columns: ExportColumnSpec[] = cols.map((c) => ({
        key: c,
        header: c,
        type: "string",
        width: 18,
      }));
      const tableRows: ExportRowRecord[] = rows.map((r) => {
        const out: ExportRowRecord = {};
        for (const c of cols) {
          const v = r[c];
          out[c] =
            v === null || v === undefined
              ? ""
              : typeof v === "number" || typeof v === "boolean"
                ? v
                : String(v);
        }
        return out;
      });
      const table: ExportTableSpec = {
        title: "نتيجة تحليل SQL من الملفات المصدرية",
        subtitle: `${rows.length} صف (${res.durationMs ?? 0} مللي ثانية)`,
        sheetName: "تحليل المصدر",
        columns,
        rows: tableRows,
      };
      return {
        answer: `تم استرجاع ${rows.length} صف من قاعدة الملفات المصدرية (${res.durationMs ?? 0}ms)${res.truncated ? " — مقيد بحد أقصى 200 صف" : ""}.`,
        source: "deterministic",
        section: "source",
        table,
      };
    } catch (err) {
      return {
        answer:
          err instanceof Error
            ? `خطأ في استعلام SQL: ${err.message}`
            : "تعذر تنفيذ استعلام SQL.",
        source: "deterministic",
        section: "source",
      };
    }
  },
};

export const sourceAdapter: SectionAdapter = {
  id: "source",
  label: "الملفات المصدرية (SQLite)",
  description: "بحث وتحليل مباشر للقراءة فقط في ملفات الإكسيل المصدرية المراقبة",
  route: "/dashboard",
  supportsDataRefresh: false,
  scanAnomalies: () => [],
  buildDigest: (_context: AgentToolContext) => null,
  getTools: () => [
    getSourceDbSchemaTool,
    searchSourceDbTool,
    querySourceDbSqlTool,
  ],
};
