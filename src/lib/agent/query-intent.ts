/**
 * Query text + intent helpers, split out of query-engine.ts (point 8).
 * Pure functions only — no imports except normalizeArabicName. Moved
 * verbatim; query-engine.ts re-exports them so existing importers
 * (hybrid-router, source-db, eval harness) keep working unchanged.
 */
import { normalizeArabicName } from "./anomaly-engine";

export function normalizeQueryText(input: string): string {
  return normalizeArabicName(input)
    // Strip Arabic diacritics (tashkeel: shadda, fatha, damma, kasra, ...)
    // so "غيّر" matches "غير" and "عدّل" matches "عدل".
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[؟?!.,،؛:]/g, " ")
    .replace(/ذ/g, "ز")
    .replace(/ظ/g, "ض")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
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

export function isExplicitSourceDbIntent(
  norm: string,
  reports: any[],
): boolean {
  const sourceKeywords = [
    "اول السنه",
    "بدايه السنه",
    "من اول السنه",
    "سعر قديم",
    "اسعار قديمه",
    "اسعار السنه",
    "فاتوره قديمه",
    "فواتير قديمه",
    "الملفات المصدر",
    "ملفات المصدر",
    "ملف المصدر",
    "في الاكسيل",
    "من الاكسيل",
    "شيت تحصيل",
    "اخر فاتوره لعميل",
    "تقرير حركه الاصناف",
    "ابحث في المصدر",
    "دور في المصدر",
  ];
  if (sourceKeywords.some((k) => norm.includes(k))) return true;

  const isoMatch = norm.match(/\b(\d{4}-\d{2}(?:-\d{2})?)\b/);
  if (isoMatch && Array.isArray(reports) && reports.length > 0) {
    const token = isoMatch[1];
    const existsInReports = reports.some((r) =>
      String(r?.report?.report_date || "").startsWith(token),
    );
    if (!existsInReports) return true;
  }

  const currentYear = String(
    reports?.[0]?.report?.report_date || new Date().toISOString(),
  ).slice(0, 4);
  for (const [mName, mNum] of Object.entries(ARABIC_MONTH_TO_NUM)) {
    // Word-boundary month matching: a substring match would mistake the
    // "يونيه" inside "مديونيه" for the month of June and misroute the query.
    if (hasArabicTerm(norm, [normalizeQueryText(mName)])) {
      const ym = `${currentYear}-${mNum}`;
      const exists = (reports || []).some((r) =>
        String(r?.report?.report_date || "").startsWith(ym),
      );
      if (!exists) return true;
    }
  }

  return false;
}

export function isAdvisoryQuery(norm: string): boolean {
  // "ليه" must be a standalone word: plain includes() also matches it
  // inside "عليهم" ("المتأخرين اللي عليهم...") and would wrongly escalate
  // a deterministic overdue question to the LLM (Q29).
  if (hasArabicTerm(norm, ["ليه"])) return true;
  const advisoryTokens = [
    "لماذا",
    "ايه رايك",
    "ما رايك",
    "رايك",
    "نصيحه",
    "نصيحتك",
    "اقترح",
    "توصيه",
    "توصيات",
    "توقع",
    "توقعات",
    "خطه",
    "استراتيجيه",
    "اشرح",
    "فسر",
    "حلل",
    "تحليل",
    "كيف نحسن",
    "ازاي نزود",
    "نعمل ايه",
    "اعمل ايه",
    "ماذا افعل",
    "تنصحني",
    "اسباب",
    "السبب",
  ];
  return advisoryTokens.some((tok) => norm.includes(tok));
}

/**
 * Escalates ONLY genuine advisory prompts or multi-domain / cross-section
 * compound queries (e.g., customer statement + product sales comparison,
 * or inventory + cashflow/sales together).
 * Deliberately ignores broad single words ("هل", "ازاي", "نزل", "دفع ولا لسه")
 * so single-intent deterministic lookups stay 0-token.
 */
export function shouldPreferAiReasoning(norm: string): boolean {
  if (!norm) return false;
  const hasExplicitExport = hasArabicTerm(norm, [
    "اكسل",
    "excel",
    "xlsx",
    "pdf",
    "واتساب",
    "واتس",
    "whatsapp",
    "تصدير",
    "صدر",
  ]);
  if (hasExplicitExport) return false;
  if (isAdvisoryQuery(norm)) return true;

  const hasCustomerLookup =
    norm.includes("كشف حساب") ||
    hasArabicTerm(norm, ["مديونيه", "رصيد العميل", "مسحوبات"]);
  const hasProductComparisonOrPrice =
    (norm.includes("قارن") || norm.includes("مقارن")) &&
    (norm.includes("مبيعات") || norm.includes("اسعار") || norm.includes("سعر"));
  if (hasCustomerLookup && hasProductComparisonOrPrice) return true;

  const hasCustomerPlusCrossSection =
    hasCustomerLookup &&
    (hasArabicTerm(norm, ["مخزون", "رصيد المخزن", "نواقص", "راكد", "طلب شراء"]) ||
      hasArabicTerm(norm, ["خزنه", "خزينه", "كاش فلو"]));
  if (hasCustomerPlusCrossSection) return true;

  const hasInventoryDomain = hasArabicTerm(norm, [
    "مخزون",
    "رصيد المخزن",
    "نواقص",
    "راكد",
    "راكده",
    "طلب شراء",
    "يكفي كام يوم",
  ]);
  const hasCashflowDomain = hasArabicTerm(norm, [
    "كاش فلو",
    "كاشفلو",
    "خزنه",
    "خزينه",
    "تحصيل اسبوعي",
  ]);
  const hasSalesOrPricingDomain =
    hasArabicTerm(norm, ["مبيعات", "اسعار", "سعر", "فواتير"]) &&
    !norm.includes("تغير سعر فاتور");

  if (hasInventoryDomain && (hasCashflowDomain || hasSalesOrPricingDomain)) {
    return true;
  }

  return false;
}

export function hasArabicTerm(norm: string, terms: string[]): boolean {
  for (const term of terms) {
    if (term.includes(" ")) {
      if (norm.includes(term)) return true;
      continue;
    }
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|\\s)(?:[وبلكف]?(?:ال)?)?${esc}(?=\\s|$)`, "i");
    if (re.test(norm)) return true;
  }
  return false;
}

export function stripArabicTerms(norm: string, terms: string[]): string {
  let out = norm;
  for (const term of terms) {
    const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (term.includes(" ")) {
      out = out.replace(new RegExp(`(?:^|\\s)${esc}(?=\\s|$)`, "gi"), " ");
    } else {
      out = out.replace(
        new RegExp(`(?:^|\\s)(?:[وبلكف]?(?:ال)?)?${esc}(?=\\s|$)`, "gi"),
        " ",
      );
    }
  }
  return out.replace(/\s+/g, " ").trim();
}
