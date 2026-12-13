/**
 * Lightweight report & Arabic name matching helpers.
 * Kept separate from excel-parser.functions.ts so importing these helpers
 * never pulls `xlsx` or `zod` into the initial client bundle.
 */

export function normalizeArabicName(name: string): string {
  if (!name) return "";
  return (
    String(name)
      // eslint-disable-next-line no-misleading-character-class
      .replace(/[\u00A0\u200B\u200C\u200D\uFEFF]/g, " ")
      .replace(/ـ/g, "")
      .replace(/[()\-–—_/,]+/g, " ")
      .trim()
      .replace(/\s+/g, " ")
      .replace(/[أإآا]/g, "ا")
      .replace(/ة/g, "ه")
      .replace(/ى/g, "ي")
      .replace(/عبد\s+/g, "عبد")
  );
}

export function getCustomerLookupKeys(name: string): string[] {
  if (!name) return [];
  const norm = normalizeArabicName(name);
  if (!norm) return [];
  const keys = new Set<string>([norm]);
  const noAl = norm.replace(/\bال/g, "").replace(/\s+/g, " ").trim();
  if (noAl.length > 2) keys.add(noAl);
  return Array.from(keys);
}

export function extractCustomerNameTokens(name: string): string[] {
  if (!name) return [];
  const raw = String(name).trim();
  const tokens = new Set<string>([raw]);

  const parenMatch = raw.match(/\((.*?)\)/);
  if (parenMatch && parenMatch[1].trim()) {
    tokens.add(parenMatch[1].trim());
  }

  const beforeParen = raw.replace(/\(.*?\)/g, "").trim();
  if (beforeParen.length >= 3) {
    tokens.add(beforeParen);
  }

  if (raw.includes("-")) {
    const beforeDash = raw.split("-")[0].trim();
    if (beforeDash.length >= 3) {
      tokens.add(beforeDash);
    }
  }

  return Array.from(tokens);
}

interface InvoiceIndexCache {
  exactMap: Map<string, number>;
  normMap: Map<string, number>;
  normalizedList: Array<{ norm: string; raw: string }>;
}

export function getInvoiceIndex(
  invoices: Array<{ customer_name?: string | null }>,
): InvoiceIndexCache {
  const cached = (invoices as any)._indexCache as InvoiceIndexCache | undefined;
  if (cached) return cached;

  const exactMap = new Map<string, number>();
  const normMap = new Map<string, number>();
  const normalizedList: Array<{ norm: string; raw: string }> = [];

  for (let i = 0; i < invoices.length; i++) {
    const raw = invoices[i]?.customer_name;
    if (!raw) continue;
    const trimmed = raw.trim();
    if (trimmed) {
      exactMap.set(trimmed, (exactMap.get(trimmed) || 0) + 1);
      const norm = normalizeArabicName(trimmed);
      if (norm) {
        normMap.set(norm, (normMap.get(norm) || 0) + 1);
        normalizedList.push({ norm, raw: trimmed });
      }
    }
  }

  const index: InvoiceIndexCache = { exactMap, normMap, normalizedList };
  try {
    Object.defineProperty(invoices, "_indexCache", {
      value: index,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    (invoices as any)._indexCache = index;
  }
  return index;
}

export function countCustomerInvoices(
  customerName: string,
  salesAmount: number,
  invoices: Array<{ customer_name?: string | null }>,
  fallbackCount: number = 0,
): number {
  if (!salesAmount || salesAmount <= 0) return 0;
  if (!customerName) return 1;

  const trimmed = customerName.trim();
  const index = getInvoiceIndex(invoices);

  const exactMatches = index.exactMap.get(trimmed) || 0;
  if (exactMatches > 0) return exactMatches;

  const targetNorm = normalizeArabicName(trimmed);
  const normMatches = index.normMap.get(targetNorm) || 0;
  if (normMatches > 0) return normMatches;

  const tokens =
    extractCustomerNameTokens(trimmed).map(normalizeArabicName);
  let tokenMatches = 0;
  for (let i = 0; i < index.normalizedList.length; i++) {
    const invNorm = index.normalizedList[i].norm;
    if (
      tokens.some(
        (t) =>
          t.length >= 3 && (invNorm.includes(t) || t.includes(invNorm)),
      )
    ) {
      tokenMatches++;
    }
  }

  if (tokenMatches > 0) return tokenMatches;
  if (fallbackCount > 0) return fallbackCount;
  return salesAmount > 0 ? 1 : 0;
}

export function inferProductCategory(p: string): string {
  if (/علف|تسمين|بادئ|نامي/.test(p)) {
    return "علف";
  } else if (/خام|ذرة|ذره|صويا|ردة|نخالة|نخاله|كسب|رجيع|دي دي/.test(p)) {
    return "خامات";
  } else if (
    /فيتامين|املاح|بريمكس|اضافات|مضاد|خميره|حجر|ملح|بيكربونات|ماغنسيوم|رافع/.test(
      p,
    )
  ) {
    return "إضافات";
  }
  return "أخرى";
}

export function computeManufacturingQuantities(
  _currReportData: any,
  _prevReportData: any,
): Map<string, number> {
  return new Map<string, number>();
}

export function applyManufacturingToReportProducts(
  currReportData: any,
  prevReportData: any,
): void {
  if (!currReportData) return;

  const cpMap = new Map<string, { qty: number; amount: number }>();
  const hasCustomerProducts =
    Array.isArray(currReportData.customerProducts) &&
    currReportData.customerProducts.length > 0;

  if (hasCustomerProducts) {
    for (const cp of currReportData.customerProducts) {
      if (!cp?.product_name) continue;
      const name = cp.product_name.trim();
      const cur = cpMap.get(name) || { qty: 0, amount: 0 };
      cur.qty = Number((cur.qty + (Number(cp.quantity) || 0)).toFixed(3));
      cur.amount = Number(
        (cur.amount + (Number(cp.total_amount) || 0)).toFixed(2),
      );
      cpMap.set(name, cur);
    }
  }

  const mfgMap = computeManufacturingQuantities(currReportData, prevReportData);

  const existingProductsMap = new Map<string, any>();
  for (const p of currReportData.products || []) {
    if (!p?.product_name) continue;
    existingProductsMap.set(p.product_name.trim(), p);
  }

  const allProductNames = new Set<string>([
    ...existingProductsMap.keys(),
    ...cpMap.keys(),
    ...mfgMap.keys(),
  ]);

  const updatedProducts: any[] = [];
  for (const name of allProductNames) {
    const existing = existingProductsMap.get(name);
    const fromCp = cpMap.get(name);

    const salesQty = hasCustomerProducts
      ? (fromCp?.qty ?? 0)
      : (existing?.sales_qty ?? existing?.total_qty ?? 0);
    const salesAmount = hasCustomerProducts
      ? (fromCp?.amount ?? 0)
      : (existing?.total_amount ?? 0);
    const mfgQty =
      existing?.mfg_qty !== undefined && existing.mfg_qty > 0
        ? existing.mfg_qty
        : mfgMap.get(name) || 0;
    const totalQty = Number((salesQty + mfgQty).toFixed(3));

    if (totalQty <= 0 && salesAmount <= 0 && !existing) continue;

    updatedProducts.push({
      ...(existing || {}),
      product_name: name,
      sales_qty: salesQty,
      mfg_qty: mfgQty,
      total_qty: totalQty,
      total_amount: salesAmount,
      category: existing?.category || inferProductCategory(name),
    });
  }

  currReportData.products = updatedProducts;
}
