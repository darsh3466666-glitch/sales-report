/**
 * Shared report deduplication and merge helpers.
 * Resolves same-date collisions strictly by latest `updated_at` (then `created_at`).
 */

export function getReportUpdatedTimestamp(reportData: any): number {
  const raw =
    reportData?.report?.updated_at ||
    reportData?.report?.created_at ||
    0;
  if (!raw) return 0;
  const ts = new Date(raw).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

export function pickPreferredReport(
  existing: any,
  candidate: any,
  preferCandidateWhenBothMissing = false,
): any {
  if (!existing) return candidate;
  if (!candidate) return existing;

  const tsExisting = getReportUpdatedTimestamp(existing);
  const tsCandidate = getReportUpdatedTimestamp(candidate);

  if (tsExisting === 0 && tsCandidate === 0) {
    return preferCandidateWhenBothMissing ? candidate : existing;
  }
  return tsCandidate >= tsExisting ? candidate : existing;
}

export function mergeSalesReportsByDate(
  baseReports: unknown,
  incomingReports: unknown,
  preferIncomingWhenBothMissing = false,
): any[] {
  const byDate = new Map<string, any>();

  if (Array.isArray(baseReports)) {
    for (const item of baseReports) {
      const rd = item?.report?.report_date;
      if (!rd) continue;
      byDate.set(
        rd,
        pickPreferredReport(byDate.get(rd), item, preferIncomingWhenBothMissing),
      );
    }
  }

  if (Array.isArray(incomingReports)) {
    for (const item of incomingReports) {
      const rd = item?.report?.report_date;
      if (!rd) continue;
      byDate.set(
        rd,
        pickPreferredReport(byDate.get(rd), item, preferIncomingWhenBothMissing),
      );
    }
  }

  return Array.from(byDate.values()).sort((a, b) =>
    String(b?.report?.report_date || "").localeCompare(
      String(a?.report?.report_date || ""),
    ),
  );
}
