import { initializeApp } from "firebase/app";
import { getFirestore, doc, setDoc, getDoc } from "firebase/firestore";
import config from "../firebase-applet-config.json";
import {
  getLiveCashFlowData,
  getCurrentCashFlowWeekWindow,
  pruneExpiredNonPinnedOverrides,
  FIRESTORE_CF_COLLECTION,
  FIRESTORE_CF_CYCLE_DOC,
  FIRESTORE_CF_OVERRIDES_DOC,
} from "../src/lib/cashflow.functions";
import { normalizeArabicName } from "../src/lib/excel-parser.functions";
import * as fs from "fs";
import * as path from "path";

async function main() {
  console.log("Initializing Firebase app for Cash Flow remote sync...");
  const app = initializeApp(config);
  const db = getFirestore(app, config.firestoreDatabaseId);

  // 1. Load & clean User Overrides in Firestore FIRST (remove stale non-pinned fixedAmounts from older cycles!)
  const cfgPath = path.resolve(process.cwd(), "public", "cashflow_config.json");
  let cfgNotes: Record<string, string> = {};
  let cfgFixed: Record<string, number> = {};
  let cfgPinned: Record<string, boolean> = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfgNotes = cfg.notes || {};
      cfgFixed = cfg.fixedAmounts || {};
      cfgPinned = cfg.pinnedCustomers || {};
    } catch (e) {}
  }

  const ovRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_OVERRIDES_DOC);
  let remoteOv: any = {};
  const ovSnap = await getDoc(ovRef);
  if (ovSnap.exists()) {
    remoteOv = ovSnap.data() || {};
  }

  const cycleRef = doc(db, FIRESTORE_CF_COLLECTION, FIRESTORE_CF_CYCLE_DOC);
  let remoteCycleSource = "";
  let remoteCycleLastEdit: any = null;
  let remoteCycleArchivedSigs: string[] = [];
  let remoteCycleId = "";
  const cSnap = await getDoc(cycleRef);
  if (cSnap.exists()) {
    const cData = cSnap.data();
    remoteCycleSource = String(cData?.source || "");
    remoteCycleLastEdit = cData?.lastEdit || null;
    if (Array.isArray(cData?.archivedTxSignatures)) {
      remoteCycleArchivedSigs = cData.archivedTxSignatures;
    }
    if (
      cData?.weekStart &&
      cData?.weekEnd &&
      Array.isArray(cData?.customers) &&
      cData.customers.length > 0
    ) {
      remoteCycleId = String(cData.cycleId || `week_${cData.weekStart}_to_${cData.weekEnd}`);
    }
  }

  let fallbackRawCycleId = "";
  const rawDataPath = path.resolve(process.cwd(), "public", "cashflow_data.json");
  if (!remoteCycleId && fs.existsSync(rawDataPath)) {
    try {
      const rawCf = JSON.parse(fs.readFileSync(rawDataPath, "utf8"));
      if (rawCf?.weekStart && rawCf?.weekEnd) {
        fallbackRawCycleId = `week_${rawCf.weekStart}_to_${rawCf.weekEnd}`;
      }
    } catch (e) {}
  }

  const weekInfo = getCurrentCashFlowWeekWindow();
  // Respect the open cycle in Firestore / cashflow_data.json; never auto-advance to a new week without End Week button
  const currentCycleId = remoteCycleId || fallbackRawCycleId || `week_${weekInfo.weekStart}_to_${weekInfo.weekEnd}`;

  // Merge pinned without overwriting live Firestore browser edits or resurrecting stale config notes over Excel
  const mergedPinned: Record<string, boolean> = { ...cfgPinned, ...(remoteOv.pinnedStatus || {}) };
  const mergedNotes: Record<string, string> = { ...(remoteOv.notes || {}) };
  const mergedFixed: Record<string, number> = { ...(remoteOv.fixedAmounts || {}) };
  for (const [k, v] of Object.entries(cfgFixed)) {
    const norm = normalizeArabicName(k);
    const hasRemote = Object.keys(mergedFixed).some((rk) => normalizeArabicName(rk) === norm);
    if (!hasRemote && mergedPinned[k]) {
      mergedFixed[k] = Number(v);
    }
  }

  const rawMergedOverrides = {
    fixedAmounts: mergedFixed,
    fixedCycleIds: remoteOv.fixedCycleIds || {},
    notes: mergedNotes,
    pinnedStatus: mergedPinned,
    deletedCustomers: Array.isArray(remoteOv.deletedCustomers) ? remoteOv.deletedCustomers : [],
    deletedCycleIds: remoteOv.deletedCycleIds || {},
    addedCustomers: Array.isArray(remoteOv.addedCustomers) ? remoteOv.addedCustomers : [],
    updatedAt: new Date().toISOString(),
    itemTimestamps: remoteOv.itemTimestamps || {},
    deletedTimestamps: remoteOv.deletedTimestamps || {},
    addedTimestamps: remoteOv.addedTimestamps || {},
    lastEdit: remoteOv.lastEdit || null,
  };

  const { cleaned: cleanedOverrides, changed } = pruneExpiredNonPinnedOverrides(rawMergedOverrides, currentCycleId);
  if (changed || !remoteOv.updatedAt) {
    console.log("Cleaning expired non-pinned fixedAmounts in Firestore user_overrides...");
  }
  // Replace whole overrides doc (no merge:true) so deleted/pruned fixedAmounts keys are actually removed from Firestore
  await setDoc(ovRef, JSON.parse(JSON.stringify(cleanedOverrides)));

  // 2. Get current authentic cashflow summary using cleaned Firestore overrides & live Master_Data
  // Only force-refresh when migrating from schemas predating seed_sync_v12 / browser_sync
  const forceRefreshNonPinnedBaseline = Boolean(
    remoteCycleSource &&
      !remoteCycleSource.includes("seed_sync_v12") &&
      !remoteCycleSource.includes("browser_sync")
  );
  const summary = await getLiveCashFlowData({ forceRefreshNonPinnedBaseline });
  console.log(`Extracted summary: ${summary.customers.length} customers, Total Expected: ${summary.totalExpected}, Total Collected: ${summary.totalCollected}`);

  // 3. Prepare Active Cycle State
  const activeCycleState = {
    cycleId: `week_${summary.weekStart}_to_${summary.weekEnd}`,
    weekStart: summary.weekStart,
    weekEnd: summary.weekEnd,
    weekLabel: summary.weekLabel,
    weeklyGoal: summary.weeklyGoal || 4000000,
    customers: summary.customers,
    archivedTxSignatures: remoteCycleArchivedSigs,
    weeklyTreasuryTransactions: summary.weeklyTreasuryTransactions || [],
    updatedAt: new Date().toISOString(),
    source: "seed_sync_v12",
    lastEdit: remoteCycleLastEdit || remoteOv.lastEdit || null,
  };

  console.log("Saving active cycle state to Firestore...");
  await setDoc(cycleRef, JSON.parse(JSON.stringify(activeCycleState)));

  // Mirror pinned/fixed overrides + weekly goal back to public/dist cashflow_config.json
  // so offline/static consumers match live Firestore edits.
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      cfg.pinnedCustomers = cleanedOverrides.pinnedStatus || cfg.pinnedCustomers || {};
      cfg.fixedAmounts = Object.fromEntries(
        Object.entries(cleanedOverrides.fixedAmounts || {}).filter(
          ([k]) => Boolean(cfg.pinnedCustomers?.[k]),
        ),
      );
      if (summary.weeklyGoal && summary.weeklyGoal > 0) {
        cfg.weeklyGoal = summary.weeklyGoal;
      }
      cfg.updatedAt = new Date().toISOString();
      const cfgJson = JSON.stringify(cfg, null, 2);
      fs.writeFileSync(cfgPath, cfgJson, "utf8");
      const distCfgPath = path.resolve(process.cwd(), "dist", "cashflow_config.json");
      if (fs.existsSync(path.dirname(distCfgPath))) {
        fs.writeFileSync(distCfgPath, cfgJson, "utf8");
      }
    } catch (e) {
      console.warn("Could not mirror overrides to cashflow_config.json:", e);
    }
  }

  const verifySnap = await getDoc(cycleRef);
  if (verifySnap.exists()) {
    const d = verifySnap.data();
    console.log(`SUCCESS! Remote cycle verified in Firestore: cycleId=${d.cycleId}, customers=${d.customers?.length}`);
  } else {
    console.error("FAIL: Could not verify Firestore cycle document!");
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("Error seeding remote cashflow:", err);
  process.exit(1);
});
