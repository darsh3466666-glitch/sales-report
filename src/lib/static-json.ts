/**
 * Unified conditional-cache & in-flight deduplicated fetcher for static JSON data files.
 *
 * Uses `cache: "no-cache"` (ETag / Last-Modified revalidation -> 304 Not Modified
 * without re-downloading the body when unchanged) instead of `?t=Date.now()` + `no-store`.
 * Clones the result per consumer so in-memory mutations never leak across callers.
 */

const inFlightRequests = new Map<string, Promise<unknown>>();

export function getStaticBaseUrl(): string {
  if (typeof window !== "undefined") {
    const base = (import.meta as any)?.env?.BASE_URL || "/";
    return base.endsWith("/") ? base : `${base}/`;
  }
  const base = (import.meta as any)?.env?.BASE_URL || "/";
  if (typeof self !== "undefined" && self.location?.origin) {
    const origin = self.location.origin;
    const normalized = base.startsWith("/") ? base : `/${base}`;
    return `${origin}${normalized.endsWith("/") ? normalized : `${normalized}/`}`;
  }
  return base.endsWith("/") ? base : `${base}/`;
}

function cloneJson<T>(data: T): T {
  if (data === null || typeof data !== "object") return data;
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(data);
    } catch {
      // Fallback for non-cloneable values
    }
  }
  return JSON.parse(JSON.stringify(data)) as T;
}

export async function fetchStaticJson<T = unknown>(
  relativePath: string,
  options?: {
    clone?: boolean;
    baseUrl?: string;
    cacheMode?: RequestCache;
    signal?: AbortSignal;
  },
): Promise<T> {
  const cleanRel = relativePath.replace(/^\/+/, "");
  const base = options?.baseUrl ?? getStaticBaseUrl();
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const url = `${normalizedBase}${cleanRel}`;
  const shouldClone = options?.clone !== false;

  let pending = inFlightRequests.get(url) as Promise<T> | undefined;
  if (!pending) {
    pending = (async () => {
      const res = await globalThis.fetch(url, {
        cache: options?.cacheMode ?? "no-cache",
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${cleanRel}`);
      }
      return (await res.json()) as T;
    })().finally(() => {
      inFlightRequests.delete(url);
    });
    inFlightRequests.set(url, pending);
  }

  const result = await pending;
  return shouldClone ? cloneJson(result) : result;
}
