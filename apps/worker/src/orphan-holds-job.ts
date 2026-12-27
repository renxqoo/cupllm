import { reportSystemEvent } from "@gateway/db";
import { reconcileQuotaCache, recoverPendingSettlements, type QuotaGuard } from "@gateway/billing";
import type { SQL } from "bun";

export type OrphanHoldsSweepSummary = {
  readonly orgsScanned: number;
  readonly holdsSwept: number;
  readonly orgsSynced: number;
  readonly keyBucketsSynced: number;
  readonly settlementsRecovered: number;
  readonly settlementsRefused: number;
};

export async function runOrphanHoldsSweep(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  options?: { readonly forceReconcile?: boolean | undefined },
): Promise<OrphanHoldsSweepSummary> {
  if (!quotaGuard) {
    return {
      orgsScanned: 0,
      holdsSwept: 0,
      orgsSynced: 0,
      keyBucketsSynced: 0,
      settlementsRecovered: 0,
      settlementsRefused: 0,
    };
  }
  const settlements = await recoverPendingSettlements(db, quotaGuard).catch((error: unknown) => {
    reportSystemEvent(db, {
      service: "worker",
      code: "settlement_recovery_failed",
      error,
    });
    return { recovered: 0, refused: 0 };
  });
  const settled = {
    settlementsRecovered: settlements.recovered,
    settlementsRefused: settlements.refused,
  };
  const swept = await quotaGuard.sweepOrphanHolds();
  if (options?.forceReconcile || swept.holdsSwept > 0) {
    const reconciled = await reconcileQuotaCache(db, quotaGuard);
    return {
      orgsScanned: swept.orgsScanned,
      holdsSwept: swept.holdsSwept,
      orgsSynced: reconciled.orgsSynced,
      keyBucketsSynced: reconciled.keyBucketsSynced,
      ...settled,
    };
  }
  return {
    orgsScanned: swept.orgsScanned,
    holdsSwept: swept.holdsSwept,
    orgsSynced: 0,
    keyBucketsSynced: 0,
    ...settled,
  };
}
