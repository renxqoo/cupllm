import { NIL_UUID, readJsonObject, type UsageRollupWatermark } from "@gateway/db";
import type { SQL } from "bun";
import * as B from "./types.ts";

const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";
const MAX_XID_STRIDE = 2_000;
const ROLLUP_LOCK_KEY = 88421011;

type ProbeRow = {
  safe_xmin: string;
  sample_xid: string | null;
};

type AggResultRow = B.StrRow<"processed_rows" | "upserted_buckets">;

export function parseRollupWatermark(raw: unknown): UsageRollupWatermark {
  const rec: { last_commit_xid?: unknown; last_id?: unknown } = readJsonObject(raw) ?? {};
  return {
    last_commit_xid:
      typeof rec.last_commit_xid === "string" && /^\d+$/.test(rec.last_commit_xid)
        ? rec.last_commit_xid
        : "0",
    last_id:
      typeof rec.last_id === "string" && B.UUID_RE.test(rec.last_id) ? rec.last_id : NIL_UUID,
  };
}

export async function refreshUsageDailyRollups(
  db: SQL,
  batchLimit = 10_000,
): Promise<B.RollupRefreshResult> {
  if (!Number.isInteger(batchLimit) || batchLimit < 1)
    throw new RangeError("batchLimit must be positive");
  const xidStride = BigInt(Math.max(1, Math.min(MAX_XID_STRIDE, Math.ceil(batchLimit / 5))));
  return db.begin("isolation level read committed", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${ROLLUP_LOCK_KEY})`;
    const [wmRow]: { value: unknown }[] =
      await tx`SELECT value FROM public.platform_settings WHERE key = 'usage_rollup_watermark' FOR UPDATE`;
    const wm = parseRollupWatermark(wmRow?.value);
    const wmXid = BigInt(wm.last_commit_xid);
    const isMaxUuid = wm.last_id === MAX_UUID;
    const lo = isMaxUuid ? wmXid + 1n : wmXid;
    const loStr = lo.toString();

    const [probe]: ProbeRow[] = isMaxUuid
      ? await tx`
          WITH snap AS (
            SELECT public.xid8_to_int8(pg_snapshot_xmin(pg_current_snapshot())) AS safe_xmin
          )
          SELECT
            snap.safe_xmin::text AS safe_xmin,
            (
              SELECT min(public.xid8_to_int8(uc.commit_xid))::text
              FROM public.usage_charges uc
              WHERE public.xid8_to_int8(uc.commit_xid) >= ${loStr}::bigint
                AND public.xid8_to_int8(uc.commit_xid) < snap.safe_xmin
            ) AS sample_xid
          FROM snap
        `
      : await tx`
          WITH snap AS (
            SELECT public.xid8_to_int8(pg_snapshot_xmin(pg_current_snapshot())) AS safe_xmin
          )
          SELECT
            snap.safe_xmin::text AS safe_xmin,
            (
              SELECT min(public.xid8_to_int8(uc.commit_xid))::text
              FROM public.usage_charges uc
              WHERE public.xid8_to_int8(uc.commit_xid) >= ${loStr}::bigint
                AND public.xid8_to_int8(uc.commit_xid) < snap.safe_xmin
                AND (public.xid8_to_int8(uc.commit_xid) > ${wm.last_commit_xid}::bigint OR uc.id > ${wm.last_id}::uuid)
            ) AS sample_xid
          FROM snap
        `;
    if (!probe?.sample_xid)
      return { processedRows: 0, upsertedBuckets: 0, watermark: wm, hasMore: false };

    const safeXmin = BigInt(probe.safe_xmin);
    const sampleXid = BigInt(probe.sample_xid);
    const anchor = sampleXid > lo ? sampleXid : lo;
    const windowEnd = anchor + xidStride;
    const hi = windowEnd < safeXmin ? windowEnd : safeXmin;
    const hiStr = hi.toString();

    const [agg]: AggResultRow[] = isMaxUuid
      ? await tx`
          WITH batch AS (
            SELECT
              (created_at AT TIME ZONE 'UTC')::date AS day,
              organization_id,
              coalesce(api_key_id, ${NIL_UUID}::uuid) AS api_key_id,
              model_id,
              coalesce(channel_id, ${NIL_UUID}::uuid) AS channel_id,
              customer_currency,
              status,
              input_tokens,
              output_tokens,
              cache_read_tokens,
              reasoning_tokens,
              customer_cost_atoms,
              supplier_cost_usd_atoms,
              subsidy_atoms
            FROM public.usage_charges
            WHERE public.xid8_to_int8(commit_xid) >= ${loStr}::bigint
              AND public.xid8_to_int8(commit_xid) < ${hiStr}::bigint
          ),
          agg AS (
            SELECT
              day,
              organization_id,
              api_key_id,
              model_id,
              channel_id,
              customer_currency,
              count(*)::bigint AS request_count,
              count(*) FILTER (WHERE status = 'ERROR')::bigint AS error_count,
              coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
              coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
              coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens,
              coalesce(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens,
              coalesce(sum(customer_cost_atoms), 0)::bigint AS customer_cost_atoms,
              coalesce(sum(supplier_cost_usd_atoms), 0)::bigint AS supplier_cost_usd_atoms,
              coalesce(sum(subsidy_atoms), 0)::bigint AS subsidy_atoms
            FROM batch
            GROUP BY day, organization_id, api_key_id, model_id, channel_id, customer_currency
          ),
          upserted AS (
            INSERT INTO public.usage_daily_rollups (
              day, organization_id, api_key_id, model_id, channel_id, customer_currency,
              request_count, error_count, input_tokens, output_tokens, cache_read_tokens,
              reasoning_tokens, customer_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms
            )
            SELECT
              day, organization_id, api_key_id, model_id, channel_id, customer_currency,
              request_count, error_count, input_tokens, output_tokens, cache_read_tokens,
              reasoning_tokens, customer_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms
            FROM agg
            ORDER BY day ASC, organization_id ASC, api_key_id ASC, model_id ASC, channel_id ASC
            ON CONFLICT (day, organization_id, api_key_id, model_id, channel_id) DO UPDATE
            SET request_count = public.usage_daily_rollups.request_count + EXCLUDED.request_count,
                error_count = public.usage_daily_rollups.error_count + EXCLUDED.error_count,
                input_tokens = public.usage_daily_rollups.input_tokens + EXCLUDED.input_tokens,
                output_tokens = public.usage_daily_rollups.output_tokens + EXCLUDED.output_tokens,
                cache_read_tokens = public.usage_daily_rollups.cache_read_tokens + EXCLUDED.cache_read_tokens,
                reasoning_tokens = public.usage_daily_rollups.reasoning_tokens + EXCLUDED.reasoning_tokens,
                customer_cost_atoms = public.usage_daily_rollups.customer_cost_atoms + EXCLUDED.customer_cost_atoms,
                supplier_cost_usd_atoms = public.usage_daily_rollups.supplier_cost_usd_atoms + EXCLUDED.supplier_cost_usd_atoms,
                subsidy_atoms = public.usage_daily_rollups.subsidy_atoms + EXCLUDED.subsidy_atoms
            RETURNING 1
          )
          SELECT
            coalesce((SELECT sum(request_count)::bigint FROM agg), 0)::text AS processed_rows,
            (SELECT count(*)::bigint FROM upserted)::text AS upserted_buckets
        `
      : await tx`
          WITH batch AS (
            SELECT
              (created_at AT TIME ZONE 'UTC')::date AS day,
              organization_id,
              coalesce(api_key_id, ${NIL_UUID}::uuid) AS api_key_id,
              model_id,
              coalesce(channel_id, ${NIL_UUID}::uuid) AS channel_id,
              customer_currency,
              status,
              input_tokens,
              output_tokens,
              cache_read_tokens,
              reasoning_tokens,
              customer_cost_atoms,
              supplier_cost_usd_atoms,
              subsidy_atoms
            FROM public.usage_charges
            WHERE public.xid8_to_int8(commit_xid) >= ${loStr}::bigint
              AND public.xid8_to_int8(commit_xid) < ${hiStr}::bigint
              AND (public.xid8_to_int8(commit_xid) > ${wm.last_commit_xid}::bigint OR id > ${wm.last_id}::uuid)
          ),
          agg AS (
            SELECT
              day,
              organization_id,
              api_key_id,
              model_id,
              channel_id,
              customer_currency,
              count(*)::bigint AS request_count,
              count(*) FILTER (WHERE status = 'ERROR')::bigint AS error_count,
              coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
              coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
              coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens,
              coalesce(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens,
              coalesce(sum(customer_cost_atoms), 0)::bigint AS customer_cost_atoms,
              coalesce(sum(supplier_cost_usd_atoms), 0)::bigint AS supplier_cost_usd_atoms,
              coalesce(sum(subsidy_atoms), 0)::bigint AS subsidy_atoms
            FROM batch
            GROUP BY day, organization_id, api_key_id, model_id, channel_id, customer_currency
          ),
          upserted AS (
            INSERT INTO public.usage_daily_rollups (
              day, organization_id, api_key_id, model_id, channel_id, customer_currency,
              request_count, error_count, input_tokens, output_tokens, cache_read_tokens,
              reasoning_tokens, customer_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms
            )
            SELECT
              day, organization_id, api_key_id, model_id, channel_id, customer_currency,
              request_count, error_count, input_tokens, output_tokens, cache_read_tokens,
              reasoning_tokens, customer_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms
            FROM agg
            ORDER BY day ASC, organization_id ASC, api_key_id ASC, model_id ASC, channel_id ASC
            ON CONFLICT (day, organization_id, api_key_id, model_id, channel_id) DO UPDATE
            SET request_count = public.usage_daily_rollups.request_count + EXCLUDED.request_count,
                error_count = public.usage_daily_rollups.error_count + EXCLUDED.error_count,
                input_tokens = public.usage_daily_rollups.input_tokens + EXCLUDED.input_tokens,
                output_tokens = public.usage_daily_rollups.output_tokens + EXCLUDED.output_tokens,
                cache_read_tokens = public.usage_daily_rollups.cache_read_tokens + EXCLUDED.cache_read_tokens,
                reasoning_tokens = public.usage_daily_rollups.reasoning_tokens + EXCLUDED.reasoning_tokens,
                customer_cost_atoms = public.usage_daily_rollups.customer_cost_atoms + EXCLUDED.customer_cost_atoms,
                supplier_cost_usd_atoms = public.usage_daily_rollups.supplier_cost_usd_atoms + EXCLUDED.supplier_cost_usd_atoms,
                subsidy_atoms = public.usage_daily_rollups.subsidy_atoms + EXCLUDED.subsidy_atoms
            RETURNING 1
          )
          SELECT
            coalesce((SELECT sum(request_count)::bigint FROM agg), 0)::text AS processed_rows,
            (SELECT count(*)::bigint FROM upserted)::text AS upserted_buckets
        `;

    const watermark: UsageRollupWatermark = {
      last_commit_xid: (hi - 1n).toString(),
      last_id: MAX_UUID,
    };
    await tx`INSERT INTO public.platform_settings (key, value, updated_at) VALUES ('usage_rollup_watermark', ${tx.json(watermark)}, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
    return {
      processedRows: B.toNum(agg?.processed_rows ?? "0", "processed_rows"),
      upsertedBuckets: B.toNum(agg?.upserted_buckets ?? "0", "upserted_buckets"),
      watermark,
      hasMore: hi < safeXmin,
    };
  });
}

export async function drainUsageDailyRollups(db: SQL, batchLimit = 10_000) {
  let [totalProcessedRows, totalUpsertedBuckets] = [0, 0];
  let watermark: UsageRollupWatermark = { last_commit_xid: "0", last_id: NIL_UUID };
  for (;;) {
    const res = await refreshUsageDailyRollups(db, batchLimit);
    totalProcessedRows += res.processedRows;
    totalUpsertedBuckets += res.upsertedBuckets;
    watermark = res.watermark;
    if (!res.hasMore) return { totalProcessedRows, totalUpsertedBuckets, watermark };
  }
}

export type ChargeCosts = {
  readonly supplierCurrency: string;
  readonly supplierCostAtoms: bigint;
  readonly supplierCostUsdAtoms: bigint;
  readonly subsidyAtoms: bigint;
};

export async function correctChargeCostsInTx(
  tx: SQL,
  charge: { readonly id: string; readonly created_at_iso: string },
  recorded: ChargeCosts,
  actual: ChargeCosts,
): Promise<void> {
  const supplierUsdDelta = actual.supplierCostUsdAtoms - recorded.supplierCostUsdAtoms;
  const subsidyDelta = actual.subsidyAtoms - recorded.subsidyAtoms;
  if (
    actual.supplierCurrency === recorded.supplierCurrency &&
    supplierUsdDelta === 0n &&
    subsidyDelta === 0n &&
    actual.supplierCostAtoms === recorded.supplierCostAtoms
  )
    return;
  await tx`SELECT pg_advisory_xact_lock_shared(${ROLLUP_LOCK_KEY})`;
  await tx`
    UPDATE public.usage_charges
    SET supplier_currency = ${actual.supplierCurrency},
        supplier_cost_atoms = ${`${actual.supplierCostAtoms}`}::bigint,
        supplier_cost_usd_atoms = ${`${actual.supplierCostUsdAtoms}`}::bigint,
        subsidy_atoms = ${`${actual.subsidyAtoms}`}::bigint
    WHERE id = ${charge.id}::uuid AND created_at = ${charge.created_at_iso}::timestamptz
  `;
  const [wmRow]: { value: unknown }[] =
    await tx`SELECT value FROM public.platform_settings WHERE key = 'usage_rollup_watermark'`;
  const wm = parseRollupWatermark(wmRow?.value);
  await tx`
    UPDATE public.usage_daily_rollups r
    SET supplier_cost_usd_atoms = r.supplier_cost_usd_atoms + ${`${supplierUsdDelta}`}::bigint,
        subsidy_atoms = r.subsidy_atoms + ${`${subsidyDelta}`}::bigint
    FROM public.usage_charges uc
    WHERE uc.id = ${charge.id}::uuid
      AND uc.created_at = ${charge.created_at_iso}::timestamptz
      AND (public.xid8_to_int8(uc.commit_xid), uc.id)
        <= (${wm.last_commit_xid}::bigint, ${wm.last_id}::uuid)
      AND r.day = (uc.created_at AT TIME ZONE 'UTC')::date
      AND r.organization_id = uc.organization_id
      AND r.api_key_id = coalesce(uc.api_key_id, ${NIL_UUID}::uuid)
      AND r.model_id = uc.model_id
      AND r.channel_id = coalesce(uc.channel_id, ${NIL_UUID}::uuid)
  `;
}
