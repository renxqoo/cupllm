import { refreshUsageDailyRollups } from "@gateway/billing";
import type { SQL } from "bun";

export type RollupsJobSummary = {
  readonly processedRows: number;
  readonly upsertedBuckets: number;
  readonly batches: number;
  readonly hasMore: boolean;
};

export type RollupsJobOptions = {
  readonly batchLimit?: number | undefined;
  readonly maxBatches?: number | undefined;
  readonly maxWallMs?: number | undefined;
};

const BRIN_SUMMARIZE_INTERVAL_MS = 5_000;
const lastBrinSummarizeByDb = new WeakMap<SQL, number>();

async function maybeSummarizeUsageChargesBrin(db: SQL): Promise<void> {
  const now = performance.now();
  const last = lastBrinSummarizeByDb.get(db) ?? -Infinity;
  if (now - last < BRIN_SUMMARIZE_INTERVAL_MS) return;
  lastBrinSummarizeByDb.set(db, now);
  try {
    await db`
      SELECT pg_catalog.brin_summarize_new_values(idx.oid)
      FROM pg_catalog.pg_inherits i
      JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid
      JOIN pg_catalog.pg_index ix ON ix.indrelid = child.oid
      JOIN pg_catalog.pg_class idx ON idx.oid = ix.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid = idx.relam
      WHERE i.inhparent = 'public.usage_charges'::regclass
        AND am.amname = 'brin'
        AND pg_catalog.pg_relation_size(child.oid) > 0
    `;
  } catch {}
}

export async function runRollupsRefresh(
  db: SQL,
  options?: RollupsJobOptions,
): Promise<RollupsJobSummary> {
  const batchLimit = options?.batchLimit ?? 10_000;
  const maxBatches = Math.max(1, Math.trunc(options?.maxBatches ?? 100));
  const maxWallMs = Math.max(1, Math.trunc(options?.maxWallMs ?? 5_000));
  const started = performance.now();
  let processedRows = 0;
  let upsertedBuckets = 0;
  let batches = 0;
  let hasMore = false;

  while (batches < maxBatches && (batches === 0 || performance.now() - started < maxWallMs)) {
    const res = await refreshUsageDailyRollups(db, batchLimit);
    batches += 1;
    processedRows += res.processedRows;
    upsertedBuckets += res.upsertedBuckets;
    hasMore = res.hasMore;
    if (!res.hasMore) break;
  }

  if (processedRows > 0) {
    await maybeSummarizeUsageChargesBrin(db);
  }

  return { processedRows, upsertedBuckets, batches, hasMore };
}
