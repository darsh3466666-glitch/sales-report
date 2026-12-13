import { get, set, keys, del } from "idb-keyval";
import { fetchStaticJson } from "./static-json";
import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  getDoc,
  getDocFromServer,
  setDoc,
  deleteDoc,
} from "firebase/firestore";
import { db } from "./firebase";
import { getCustomOpeningBalances } from './reports.functions';
import { pickPreferredReport } from "./report-merge";

const DB_PREFIX = "report_";
const FIRESTORE_COLLECTION = "reports";
const AI_SUMMARY_COLLECTION = "ai_summaries";

function preserveAiSummary(targetReport: any, sourceReport: any) {
  if (!targetReport || !sourceReport?.ai_summary) return;
  const srcTs = new Date(sourceReport.ai_summary_updated_at || 0).getTime();
  const dstTs = new Date(targetReport.ai_summary_updated_at || 0).getTime();
  if (!targetReport.ai_summary || srcTs > dstTs) {
    targetReport.ai_summary = sourceReport.ai_summary;
    if (sourceReport.ai_summary_updated_at) {
      targetReport.ai_summary_updated_at = sourceReport.ai_summary_updated_at;
    }
  }
}

/**
 * Fast, instant local-first loading.
 * If reports exist in IndexedDB, they are returned immediately without network lag.
 * If IndexedDB is empty (e.g. brand new browser/device), it falls back to Firestore.
 */
export async function getLocalReports(options?: {
  summariesOnly?: boolean;
  reportId?: string;
}) {
  const reportsByDate = new Map<string, any>();

  // 1 & 2: Concurrently read local IndexedDB and fetch authoritative server sales_data.json
  const fetchLocalIdb = async () => {
    if (typeof window === "undefined") return;
    try {
      const allKeys = await keys();
      const reportKeys = allKeys.filter(
        (k) => typeof k === "string" && k.startsWith(DB_PREFIX),
      );

      for (const key of reportKeys) {
        // Clean up invalid or corrupted dummy keys from previous tests
        if (
          key === DB_PREFIX + "latest" ||
          key === DB_PREFIX + "rep_20261107" ||
          key === DB_PREFIX + "c8decb47-c483-4209-90cf-5466d2dab49f"
        ) {
          await del(key);
          continue;
        }
        const data = await get(key);
        if (data && data.report && data.report.report_date) {
          if (data.report.report_date === "2026-11-06") {
            await del(key);
            continue;
          }
          // Self-heal: remove synthetic test reports from IndexedDB
          if (
            data.report.report_date === "2026-12-15" ||
            (Array.isArray(data.customers) &&
              data.customers.some(
                (c: any) =>
                  String(c?.customer_name || "").includes("عميل إجازة ومرتجع") ||
                  c?.customer_name === "عميل أ",
              ))
          ) {
            await del(key);
            continue;
          }
          // Discard corrupted or zero opening balances for 2026-11-05 so it restores clean
          if (
            data.report.report_date === "2026-11-05" &&
            (data.report.opening_balance <= 0 || data.report.total_receivables < 0)
          ) {
            await del(key);
            continue;
          }
          const id = data.report.id || String(key).replace(DB_PREFIX, "");
          data.report.id = id;
          // Store by date to avoid duplicate reports per day
          reportsByDate.set(data.report.report_date, data);
        }
      }
    } catch (error) {
      console.error("Error fetching from IndexedDB", error);
    }
  };

  const fetchServerSalesData = async () => {
    if (typeof window === "undefined") return null;
    const basePath = window.location.pathname.includes("/sales-report")
      ? "/sales-report/"
      : "./";
    try {
      if (options?.summariesOnly) {
        const summaries = await fetchStaticJson<any[]>(
          "data/sales/summaries.json",
          { baseUrl: basePath },
        );
        if (Array.isArray(summaries) && summaries.length > 0) {
          return summaries.map((r) => ({ report: r }));
        }
      } else {
        const [summaries, latest] = await Promise.all([
          fetchStaticJson<any[]>("data/sales/summaries.json", {
            baseUrl: basePath,
          }),
          fetchStaticJson<any>("data/sales/latest.json", {
            baseUrl: basePath,
          }),
        ]);
        if (Array.isArray(summaries) && summaries.length > 0 && latest?.report) {
          const fullByDate = new Map<string, any>();
          fullByDate.set(latest.report.report_date, latest);

          if (
            options?.reportId &&
            latest.report.id !== options.reportId &&
            latest.report.report_date !== options.reportId
          ) {
            const targetSummary = summaries.find(
              (s) =>
                s?.id === options.reportId ||
                s?.report_date === options.reportId,
            );
            const ym = String(targetSummary?.report_date || "").slice(0, 7);
            if (/^\d{4}-\d{2}$/.test(ym)) {
              const monthReports = await fetchStaticJson<any[]>(
                `data/sales/${ym}.json`,
                { baseUrl: basePath },
              ).catch(() => null);
              if (Array.isArray(monthReports)) {
                for (const mr of monthReports) {
                  if (mr?.report?.report_date) {
                    fullByDate.set(mr.report.report_date, mr);
                  }
                }
              }
            }
          }

          return summaries.map(
            (s) => fullByDate.get(s.report_date) || { report: s },
          );
        }
      }
    } catch (e) {
      console.warn("Split sales data fetch failed, falling back to sales_data.json:", e);
    }
    try {
      return await fetchStaticJson("sales_data.json", { baseUrl: basePath });
    } catch (e) {
      console.warn("Server sales_data.json fetch warning:", e);
    }
    return null;
  };

  const [, staticData] = await Promise.all([
    fetchLocalIdb(),
    fetchServerSalesData(),
  ]);

  if (Array.isArray(staticData)) {
    for (const item of staticData) {
      if (item && item.report && item.report.report_date) {
        const date = item.report.report_date;
        const id = item.report.id || date;
        item.report.id = id;

        // If IndexedDB had an outdated record with different ID for this date, clean it up
        const existingLocal = reportsByDate.get(date);
        if (
          existingLocal &&
          existingLocal.report.id &&
          existingLocal.report.id !== id
        ) {
          del(DB_PREFIX + existingLocal.report.id).catch(() => {});
        }

        // Preserve persistent custom opening balance override if set by user
        try {
          const customBalances = getCustomOpeningBalances();
          const userVal = customBalances[date] ?? customBalances[id];
          if (userVal !== undefined) {
            item.report.opening_balance = userVal;
            if (item.report.receivables_source !== "ezees_hali") {
              item.report.total_receivables =
                userVal +
                (item.report.total_sales || 0) -
                (item.report.total_receipts_qabd ??
                  item.report.total_collected ??
                  0);
            }
          }
        } catch (e) {}

        // Preserve locally generated AI summary if static sales_data.json does not include one
        preserveAiSummary(item.report, existingLocal?.report);

        // Pick whichever report is newer by updated_at (fallback to static server when neither has timestamps)
        const preferred = pickPreferredReport(existingLocal, item, true);
        reportsByDate.set(date, preferred);
        if (preferred === item && typeof indexedDB !== "undefined") {
          set(DB_PREFIX + id, item).catch(() => {});
        }
      }
    }
  }

  // 3. Live sync with cloud Firestore (server-first with fallback & non-blocking 4s timeout)
  try {
    const fetchFirestoreReports = async () => {
      let snap;
      try {
        snap = await getDocsFromServer(collection(db, FIRESTORE_COLLECTION));
      } catch {
        snap = await getDocs(collection(db, FIRESTORE_COLLECTION));
      }
      if (!snap.empty) {
        for (const docSnap of snap.docs) {
          const data = docSnap.data();
          if (data && data.report && data.report.report_date) {
            const date = data.report.report_date;
            const id = data.report.id || docSnap.id;
            data.report.id = id;
            const existing = reportsByDate.get(date);
            const preferred = pickPreferredReport(existing, data, true);
            if (preferred === data) {
              preserveAiSummary(data.report, existing?.report);
              reportsByDate.set(date, data);
              if (typeof window !== "undefined") {
                set(DB_PREFIX + id, data).catch(() => {});
              }
            }
          }
        }
      }
    };

    const fetchFirestoreAiSummaries = async () => {
      let snap;
      try {
        snap = await getDocsFromServer(collection(db, AI_SUMMARY_COLLECTION));
      } catch {
        snap = await getDocs(collection(db, AI_SUMMARY_COLLECTION));
      }
      if (snap.empty) return;

      for (const docSnap of snap.docs) {
        const docData = docSnap.data();
        if (!docData?.summary) continue;

        let target =
          (docData.report_date && reportsByDate.get(docData.report_date)) ||
          reportsByDate.get(docSnap.id);

        if (!target) {
          for (const entry of reportsByDate.values()) {
            if (
              entry?.report?.id === docData.reportId ||
              entry?.report?.id === docSnap.id
            ) {
              target = entry;
              break;
            }
          }
        }
        if (!target?.report) continue;

        const prevSummary = target.report.ai_summary;
        const prevTs = target.report.ai_summary_updated_at;
        preserveAiSummary(target.report, {
          ai_summary: docData.summary,
          ai_summary_updated_at: docData.updated_at,
        });
        if (
          (target.report.ai_summary !== prevSummary ||
            target.report.ai_summary_updated_at !== prevTs) &&
          typeof window !== "undefined" &&
          target.report.id
        ) {
          set(DB_PREFIX + target.report.id, target).catch(() => {});
        }
      }
    };

    await Promise.race([
      Promise.all([fetchFirestoreReports(), fetchFirestoreAiSummaries()]),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
  } catch (error: any) {
    console.warn("Firestore sync warning:", error);
  }

  const reports = Array.from(reportsByDate.values());
  reports.sort(
    (a, b) =>
      new Date(b.report.report_date).getTime() -
      new Date(a.report.report_date).getTime(),
  );

  return reports;
}

export async function getLocalReport(id: string) {
  // 1. Check authoritative split data first, then full sales_data.json fallback
  if (typeof window !== "undefined") {
    const basePath = window.location.pathname.includes("/sales-report")
      ? "/sales-report/"
      : "./";
    try {
      const latest = await fetchStaticJson<any>("data/sales/latest.json", {
        baseUrl: basePath,
      }).catch(() => null);
      if (
        latest?.report &&
        (latest.report.id === id || latest.report.report_date === id)
      ) {
        const matchId = latest.report.id || id;
        const existingLocal = await get(DB_PREFIX + matchId).catch(() => null);
        preserveAiSummary(latest.report, existingLocal?.report);
        set(DB_PREFIX + matchId, latest).catch(() => {});
        return latest;
      }

      const summaries = await fetchStaticJson<any[]>(
        "data/sales/summaries.json",
        { baseUrl: basePath },
      ).catch(() => null);
      if (Array.isArray(summaries)) {
        const target = summaries.find(
          (s) => s?.id === id || s?.report_date === id,
        );
        const ym = String(target?.report_date || "").slice(0, 7);
        if (/^\d{4}-\d{2}$/.test(ym)) {
          const monthReports = await fetchStaticJson<any[]>(
            `data/sales/${ym}.json`,
            { baseUrl: basePath },
          ).catch(() => null);
          if (Array.isArray(monthReports)) {
            const match = monthReports.find(
              (item) =>
                item?.report?.id === id || item?.report?.report_date === id,
            );
            if (match) {
              const matchId = match.report?.id || id;
              const existingLocal = await get(DB_PREFIX + matchId).catch(() => null);
              preserveAiSummary(match.report, existingLocal?.report);
              set(DB_PREFIX + matchId, match).catch(() => {});
              return match;
            }
          }
        }
      }
    } catch (e) {
      console.warn("Split getLocalReport fallback to sales_data.json:", e);
    }

    try {
      const staticData = await fetchStaticJson<any>("sales_data.json", {
        baseUrl: basePath,
      });
      if (Array.isArray(staticData)) {
        const match = staticData.find(
          (item) =>
            item?.report?.id === id || item?.report?.report_date === id,
        );
        if (match) {
          const matchId = match.report?.id || id;
          const existingLocal = await get(DB_PREFIX + matchId).catch(() => null);
          preserveAiSummary(match.report, existingLocal?.report);
          set(DB_PREFIX + matchId, match).catch(() => {});
          return match;
        }
      } else if (
        staticData &&
        (staticData.report?.id === id || staticData.report?.report_date === id)
      ) {
        return staticData;
      }
    } catch (e) {
      // ignore
    }
  }

  // 2. Try Firestore server-first (with 4s timeout) so cross-device uploads sync immediately
  try {
    const fetchDoc = async () => {
      const ref = doc(db, FIRESTORE_COLLECTION, id);
      let docSnap;
      try {
        docSnap = await getDocFromServer(ref);
      } catch {
        docSnap = await getDoc(ref);
      }
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (!data.report.id) data.report.id = docSnap.id;
        if (typeof window !== "undefined") {
          set(DB_PREFIX + id, data).catch(() => {});
        }
        return data;
      }
      return null;
    };
    const res = await Promise.race([
      fetchDoc(),
      new Promise((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    if (res) return res;
  } catch (error: any) {
    console.warn("Firestore getDoc failed:", error);
  }

  // 3. Offline fallback to IndexedDB
  if (typeof window !== "undefined") {
    try {
      const data = await get(DB_PREFIX + id);
      if (data) return data;
    } catch (error) {
      console.error("Error fetching from IndexedDB", error);
    }
  }

  return undefined;
}

/**
 * Instant save: Saves to IndexedDB immediately (<10ms) and syncs to Firestore
 * in the background asynchronously so the UI never freezes or stutters.
 */
export async function saveLocalReport(reportData: any) {
  const id = reportData.report.id || crypto.randomUUID();
  reportData.report.id = id;
  if (!reportData.report.updated_at) {
    reportData.report.updated_at = new Date().toISOString();
  }

  // 1. Save to local IndexedDB immediately (instant)
  if (typeof window !== "undefined") {
    try {
      await set(DB_PREFIX + id, reportData);
    } catch (error) {
      console.error("Failed to save to IndexedDB", error);
    }
  }

  // 2. Sync to cloud Firestore with 1.5s timeout so it never hangs (skipped in test environments)
  const isTestEnv =
    typeof process !== "undefined" &&
    (process.env?.DISABLE_FIRESTORE_WRITE === "1" ||
      process.env?.NODE_ENV === "test" ||
      Boolean(process.env?.VITEST));
  if (!isTestEnv) {
    try {
      const savePromise = setDoc(doc(db, FIRESTORE_COLLECTION, id), reportData);
      await Promise.race([
        savePromise,
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (err) {
      console.warn("Firestore save warning:", err);
    }
  }

  return id;
}

export async function deleteLocalReport(id: string) {
  // 1. Delete from IndexedDB immediately
  if (typeof window !== "undefined") {
    try {
      await del(DB_PREFIX + id);
    } catch (error) {
      console.error("Failed to delete from IndexedDB", error);
    }
  }

  // 2. Delete from Firestore
  try {
    await deleteDoc(doc(db, FIRESTORE_COLLECTION, id));
  } catch (err) {
    console.warn("Firestore delete warning:", err);
  }
}

export async function resetLocalDb() {
  // 1. Reset IndexedDB
  if (typeof window !== "undefined") {
    try {
      const allKeys = await keys();
      const reportKeys = allKeys.filter(
        (k) => typeof k === "string" && k.startsWith(DB_PREFIX),
      );
      for (const key of reportKeys) {
        await del(key);
      }
    } catch (error) {
      console.error("Failed to clear IndexedDB", error);
    }
  }

  // 2. Reset Firestore
  try {
    const snap = await getDocs(collection(db, FIRESTORE_COLLECTION));
    for (const d of snap.docs) {
      deleteDoc(d.ref).catch(() => {});
    }
  } catch (error: any) {
    console.error("Failed to clear Firestore", error);
  }
}

export async function saveAiSummaryLocally(reportId: string, summary: any) {
  const updatedAt = new Date().toISOString();
  let reportDate: string | null = null;

  // 1. Update IndexedDB immediately
  if (typeof window !== "undefined") {
    try {
      const data = await get(DB_PREFIX + reportId);
      if (data) {
        reportDate = data.report?.report_date || null;
        data.report.ai_summary = summary;
        data.report.ai_summary_updated_at = updatedAt;
        await set(DB_PREFIX + reportId, data);
      }
    } catch (error) {
      console.error("Failed to save AI summary to IndexedDB", error);
    }
  }

  // 2. Sync AI summary to dedicated Firestore collection so mobile sees it without altering report docs
  const summaryKey = reportDate || reportId;
  try {
    await Promise.race([
      setDoc(
        doc(db, AI_SUMMARY_COLLECTION, summaryKey),
        {
          summary,
          reportId,
          report_date: reportDate,
          updated_at: updatedAt,
        },
        { merge: true },
      ),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  } catch (err) {
    console.warn("Background Firestore AI summary sync warning:", err);
  }
}
