import type { SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";
import type * as B from "./types.ts";

type MergedSpendRow = {
  kind: "K" | "M";
  id1: string;
  id2: string;
  currency: SettlementCurrency;
  allocated_atoms: string | null;
  spent_atoms: string;
  version: string;
  expires_at_ms: string | null;
};

type LedgerBatchArrays = {
  readonly subIds: string[];
  readonly subRemaining: bigint[];
  readonly grantIds: string[];
  readonly grantRemaining: bigint[];
  readonly walletIds: string[];
  readonly walletCash: bigint[];
  readonly walletVersions: bigint[];
  readonly txIds: string[];
  readonly txOrgIds: string[];
  readonly txIdempotencyKeys: string[];
  readonly txCurrencies: string[];
  readonly txSubDeltas: bigint[];
  readonly txGrantDeltas: bigint[];
  readonly txCashDeltas: bigint[];
  readonly txGrantBreakdownsJson: string[];
  readonly txSubIdTexts: string[];
  readonly txReferenceIds: string[];
  readonly txBatchCounts: number[];
  readonly txBatchReqIdsJson: string[];
  readonly txBalanceVersions: bigint[];
};

type SpendDeltaArrays = {
  readonly keyIds: string[];
  readonly keyWindows: string[];
  readonly keyCurrencies: string[];
  readonly keyAmounts: bigint[];
  readonly memOrgIds: string[];
  readonly memUserIds: string[];
  readonly memAmounts: bigint[];
};

export type ChargeColumnArrays = {
  readonly id: string[];
  readonly requestId: string[];
  readonly createdAt: string[];
  readonly organizationId: string[];
  readonly apiKeyId: (string | null)[];
  readonly modelId: string[];
  readonly channelId: (string | null)[];
  readonly channelKeyId: (string | null)[];
  readonly operation: string[];
  readonly status: string[];
  readonly inputTokens: string[];
  readonly outputTokens: string[];
  readonly cacheReadTokens: string[];
  readonly cacheWrite5mTokens: string[];
  readonly cacheWrite1hTokens: string[];
  readonly reasoningTokens: string[];
  readonly mediaUnits: string[];
  readonly customerCurrency: string[];
  readonly customerCostAtoms: string[];
  readonly subDeductedAtoms: string[];
  readonly grantDeductedAtoms: string[];
  readonly cashDeductedAtoms: string[];
  readonly supplierCurrency: string[];
  readonly supplierCostAtoms: string[];
  readonly supplierCostUsdAtoms: string[];
  readonly subsidyAtoms: string[];
  readonly fxRateSnapshot: (string | null)[];
  readonly pricingSnapshot: (string | null)[];
  readonly pricingSnapshotId: (string | null)[];
  readonly memberUserId: (string | null)[];
  readonly spendWindowKey: (string | null)[];
  readonly responseId: (string | null)[];
  readonly latencyMs: number[];
  readonly ttftMs: (string | null)[];
  readonly errorCode: (string | null)[];
};

const zeroIfMissing = (value?: bigint) => (value ?? 0n).toString();

function sanitizePgText(value: string | null | undefined, maxLen: number): string | null {
  if (!value) return null;
  const cleaned = value.replaceAll("\0", "").toWellFormed();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).toWellFormed() : cleaned;
}

export function createChargeColumnArrays(): ChargeColumnArrays {
  return {
    id: [],
    requestId: [],
    createdAt: [],
    organizationId: [],
    apiKeyId: [],
    modelId: [],
    channelId: [],
    channelKeyId: [],
    operation: [],
    status: [],
    inputTokens: [],
    outputTokens: [],
    cacheReadTokens: [],
    cacheWrite5mTokens: [],
    cacheWrite1hTokens: [],
    reasoningTokens: [],
    mediaUnits: [],
    customerCurrency: [],
    customerCostAtoms: [],
    subDeductedAtoms: [],
    grantDeductedAtoms: [],
    cashDeductedAtoms: [],
    supplierCurrency: [],
    supplierCostAtoms: [],
    supplierCostUsdAtoms: [],
    subsidyAtoms: [],
    fxRateSnapshot: [],
    pricingSnapshot: [],
    pricingSnapshotId: [],
    memberUserId: [],
    spendWindowKey: [],
    responseId: [],
    latencyMs: [],
    ttftMs: [],
    errorCode: [],
  };
}

export function pushChargeColumnRow(
  cols: ChargeColumnArrays,
  input: {
    readonly item: B.SettlementItem;
    readonly chargeId: string;
    readonly createdAt: string;
    readonly subDeducted: bigint;
    readonly grantDeducted: bigint;
    readonly cashDeducted: bigint;
    readonly supplierCurrency: string;
    readonly supplierCostAtoms: bigint;
    readonly supplierCostUsdAtoms: bigint;
    readonly pricingSnapshotId: number | null;
  },
): void {
  const { item, pricingSnapshotId } = input;
  cols.id.push(input.chargeId);
  cols.requestId.push(item.requestId);
  cols.createdAt.push(input.createdAt);
  cols.organizationId.push(item.organizationId);
  cols.apiKeyId.push(item.apiKeyId ?? null);
  cols.modelId.push(item.modelId);
  cols.channelId.push(item.channelId ?? null);
  cols.channelKeyId.push(item.channelKeyId ?? null);
  cols.operation.push(item.operation);
  cols.status.push(item.status);
  cols.inputTokens.push(zeroIfMissing(item.inputTokens));
  cols.outputTokens.push(zeroIfMissing(item.outputTokens));
  cols.cacheReadTokens.push(zeroIfMissing(item.cacheReadTokens));
  cols.cacheWrite5mTokens.push(zeroIfMissing(item.cacheWrite5mTokens));
  cols.cacheWrite1hTokens.push(zeroIfMissing(item.cacheWrite1hTokens));
  cols.reasoningTokens.push(zeroIfMissing(item.reasoningTokens));
  cols.mediaUnits.push(zeroIfMissing(item.mediaUnits));
  cols.customerCurrency.push(item.customerCurrency);
  cols.customerCostAtoms.push(`${item.customerCostAtoms}`);
  cols.subDeductedAtoms.push(`${input.subDeducted}`);
  cols.grantDeductedAtoms.push(`${input.grantDeducted}`);
  cols.cashDeductedAtoms.push(`${input.cashDeducted}`);
  cols.supplierCurrency.push(input.supplierCurrency);
  cols.supplierCostAtoms.push(`${input.supplierCostAtoms}`);
  cols.supplierCostUsdAtoms.push(`${input.supplierCostUsdAtoms}`);
  cols.subsidyAtoms.push(zeroIfMissing(item.subsidyAtoms));
  cols.fxRateSnapshot.push(item.fxRateSnapshot ?? null);
  cols.pricingSnapshot.push(
    pricingSnapshotId !== null || !item.pricingSnapshot
      ? null
      : JSON.stringify(item.pricingSnapshot),
  );
  cols.pricingSnapshotId.push(pricingSnapshotId !== null ? `${pricingSnapshotId}` : null);
  cols.memberUserId.push(item.memberUserId ?? null);
  cols.spendWindowKey.push(item.spendWindowKey ?? null);
  cols.responseId.push(sanitizePgText(item.responseId, 256));
  cols.latencyMs.push(Math.trunc(item.latencyMs ?? 0));
  cols.ttftMs.push(
    item.ttftMs !== null && item.ttftMs !== undefined ? `${Math.trunc(item.ttftMs)}` : null,
  );
  cols.errorCode.push(sanitizePgText(item.errorCode, 128));
}

export async function insertUsageChargesInTx(
  tx: SQL,
  cols: ChargeColumnArrays,
): Promise<B.StrRow<"id">[]> {
  return tx`
    INSERT INTO public.usage_charges (
      id, request_id, created_at, organization_id, api_key_id,
      model_id, channel_id, channel_key_id, operation, status,
      input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
      reasoning_tokens, media_units, customer_currency, customer_cost_atoms,
      sub_deducted_atoms, grant_deducted_atoms, cash_deducted_atoms,
      supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms,
      fx_rate_snapshot, pricing_snapshot, pricing_snapshot_id,
      member_user_id, spend_window_key, response_id, latency_ms, ttft_ms, error_code
    )
    SELECT
      v.id, v.request_id, v.created_at::timestamptz, v.organization_id, v.api_key_id::uuid,
      v.model_id, v.channel_id::uuid, v.channel_key_id::uuid, v.operation, v.status,
      v.input_tokens, v.output_tokens, v.cache_read_tokens, v.cache_write_5m_tokens, v.cache_write_1h_tokens,
      v.reasoning_tokens, v.media_units, v.customer_currency, v.customer_cost_atoms,
      v.sub_deducted_atoms, v.grant_deducted_atoms, v.cash_deducted_atoms,
      v.supplier_currency, v.supplier_cost_atoms, v.supplier_cost_usd_atoms, v.subsidy_atoms,
      v.fx_rate_snapshot::numeric(20, 6), v.pricing_snapshot::jsonb, v.pricing_snapshot_id::integer,
      v.member_user_id::uuid, v.spend_window_key, v.response_id, v.latency_ms, v.ttft_ms::integer, v.error_code
    FROM UNNEST(
      ${tx.array(cols.id, "UUID")},
      ${tx.array(cols.requestId, "UUID")},
      ${tx.array(cols.createdAt, "TEXT")},
      ${tx.array(cols.organizationId, "UUID")},
      ${tx.array(cols.apiKeyId, "TEXT")},
      ${tx.array(cols.modelId, "UUID")},
      ${tx.array(cols.channelId, "TEXT")},
      ${tx.array(cols.channelKeyId, "TEXT")},
      ${tx.array(cols.operation, "TEXT")},
      ${tx.array(cols.status, "TEXT")},
      ${tx.array(cols.inputTokens, "BIGINT")},
      ${tx.array(cols.outputTokens, "BIGINT")},
      ${tx.array(cols.cacheReadTokens, "BIGINT")},
      ${tx.array(cols.cacheWrite5mTokens, "BIGINT")},
      ${tx.array(cols.cacheWrite1hTokens, "BIGINT")},
      ${tx.array(cols.reasoningTokens, "BIGINT")},
      ${tx.array(cols.mediaUnits, "BIGINT")},
      ${tx.array(cols.customerCurrency, "TEXT")},
      ${tx.array(cols.customerCostAtoms, "BIGINT")},
      ${tx.array(cols.subDeductedAtoms, "BIGINT")},
      ${tx.array(cols.grantDeductedAtoms, "BIGINT")},
      ${tx.array(cols.cashDeductedAtoms, "BIGINT")},
      ${tx.array(cols.supplierCurrency, "TEXT")},
      ${tx.array(cols.supplierCostAtoms, "BIGINT")},
      ${tx.array(cols.supplierCostUsdAtoms, "BIGINT")},
      ${tx.array(cols.subsidyAtoms, "BIGINT")},
      ${tx.array(cols.fxRateSnapshot, "TEXT")},
      ${tx.array(cols.pricingSnapshot, "TEXT")},
      ${tx.array(cols.pricingSnapshotId, "TEXT")},
      ${tx.array(cols.memberUserId, "TEXT")},
      ${tx.array(cols.spendWindowKey, "TEXT")},
      ${tx.array(cols.responseId, "TEXT")},
      ${tx.array(cols.latencyMs, "INTEGER")},
      ${tx.array(cols.ttftMs, "TEXT")},
      ${tx.array(cols.errorCode, "TEXT")}
    ) AS v(
      id, request_id, created_at, organization_id, api_key_id,
      model_id, channel_id, channel_key_id, operation, status,
      input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
      reasoning_tokens, media_units, customer_currency, customer_cost_atoms,
      sub_deducted_atoms, grant_deducted_atoms, cash_deducted_atoms,
      supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms,
      fx_rate_snapshot, pricing_snapshot, pricing_snapshot_id,
      member_user_id, spend_window_key, response_id, latency_ms, ttft_ms, error_code
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `;
}

const uuidArr = (tx: SQL, values: string[]) => tx.array(values, "UUID");
const bigintArr = (tx: SQL, values: bigint[]) => tx.array(values.map(String), "BIGINT");

export async function executeLedgerCteInTx(
  tx: SQL,
  ledger: LedgerBatchArrays,
  spend?: SpendDeltaArrays,
): Promise<MergedSpendRow[]> {
  if (!spend) {
    await tx`
      WITH
      upd_sub AS (
        UPDATE public.subscriptions AS s
        SET remaining_atoms = v.rem, updated_at = now()
        FROM UNNEST(${uuidArr(tx, ledger.subIds)}, ${bigintArr(tx, ledger.subRemaining)}) AS v(id, rem)
        WHERE s.id = v.id
      ),
      upd_grant AS (
        UPDATE public.wallet_grants AS g
        SET remaining_atoms = v.rem
        FROM UNNEST(${uuidArr(tx, ledger.grantIds)}, ${bigintArr(tx, ledger.grantRemaining)}) AS v(id, rem)
        WHERE g.id = v.id
      ),
      upd_wal AS (
        UPDATE public.wallets AS w
        SET cash_atoms = v.cash, balance_version = v.ver, updated_at = now()
        FROM UNNEST(${uuidArr(tx, ledger.walletIds)}, ${bigintArr(tx, ledger.walletCash)}, ${bigintArr(tx, ledger.walletVersions)}) AS v(id, cash, ver)
        WHERE w.organization_id = v.id
      )
      INSERT INTO public.wallet_transactions (
        id, organization_id, idempotency_key, kind, currency,
        sub_delta_atoms, grant_delta_atoms, cash_delta_atoms,
        grant_breakdown, subscription_id, reference_type, reference_id,
        batch_count, batch_request_ids, balance_version
      )
      SELECT
        v.id, v.org_id, v.idem, 'USAGE_BATCH', v.cur,
        v.sub_d, v.grant_d, v.cash_d,
        v.gb_txt::jsonb, NULLIF(v.sub_id_txt, '')::uuid, 'usage_batch', v.ref_id,
        v.batch_cnt,
        ARRAY(SELECT jsonb_array_elements_text(v.req_ids_json::jsonb)),
        v.ver
      FROM UNNEST(
        ${uuidArr(tx, ledger.txIds)},
        ${uuidArr(tx, ledger.txOrgIds)},
        ${tx.array(ledger.txIdempotencyKeys, "TEXT")},
        ${tx.array(ledger.txCurrencies, "TEXT")},
        ${bigintArr(tx, ledger.txSubDeltas)},
        ${bigintArr(tx, ledger.txGrantDeltas)},
        ${bigintArr(tx, ledger.txCashDeltas)},
        ${tx.array(ledger.txGrantBreakdownsJson, "TEXT")},
        ${tx.array(ledger.txSubIdTexts, "TEXT")},
        ${tx.array(ledger.txReferenceIds, "TEXT")},
        ${tx.array(ledger.txBatchCounts, "INTEGER")},
        ${tx.array(ledger.txBatchReqIdsJson, "TEXT")},
        ${bigintArr(tx, ledger.txBalanceVersions)}
      ) AS v(id, org_id, idem, cur, sub_d, grant_d, cash_d, gb_txt, sub_id_txt, ref_id, batch_cnt, req_ids_json, ver)
      ON CONFLICT (organization_id, idempotency_key) WHERE kind = 'USAGE_BATCH'
      DO UPDATE SET
        sub_delta_atoms = public.wallet_transactions.sub_delta_atoms + EXCLUDED.sub_delta_atoms,
        grant_delta_atoms = public.wallet_transactions.grant_delta_atoms + EXCLUDED.grant_delta_atoms,
        cash_delta_atoms = public.wallet_transactions.cash_delta_atoms + EXCLUDED.cash_delta_atoms,
        batch_count = public.wallet_transactions.batch_count + EXCLUDED.batch_count,
        batch_request_ids = (public.wallet_transactions.batch_request_ids || EXCLUDED.batch_request_ids)[1:50],
        grant_breakdown = CASE
          WHEN public.wallet_transactions.grant_breakdown = '[]'::jsonb THEN EXCLUDED.grant_breakdown
          WHEN EXCLUDED.grant_breakdown = '[]'::jsonb THEN public.wallet_transactions.grant_breakdown
          ELSE (
            SELECT coalesce(
              jsonb_agg(
                jsonb_build_object('grant_id', merged.gid, 'delta_atoms', merged.total::text)
                ORDER BY merged.gid
              ),
              '[]'::jsonb
            )
            FROM (
              SELECT
                e->>'grant_id' AS gid,
                sum((e->>'delta_atoms')::bigint) AS total
              FROM jsonb_array_elements(
                public.wallet_transactions.grant_breakdown || EXCLUDED.grant_breakdown
              ) AS e
              GROUP BY e->>'grant_id'
            ) AS merged
          )
        END,
        balance_version = GREATEST(public.wallet_transactions.balance_version, EXCLUDED.balance_version)
    `;
    return [];
  }

  return tx<MergedSpendRow[]>`
    WITH
    upd_sub AS (
      UPDATE public.subscriptions AS s
      SET remaining_atoms = v.rem, updated_at = now()
      FROM UNNEST(${uuidArr(tx, ledger.subIds)}, ${bigintArr(tx, ledger.subRemaining)}) AS v(id, rem)
      WHERE s.id = v.id
    ),
    upd_grant AS (
      UPDATE public.wallet_grants AS g
      SET remaining_atoms = v.rem
      FROM UNNEST(${uuidArr(tx, ledger.grantIds)}, ${bigintArr(tx, ledger.grantRemaining)}) AS v(id, rem)
      WHERE g.id = v.id
    ),
    upd_wal AS (
      UPDATE public.wallets AS w
      SET cash_atoms = v.cash, balance_version = v.ver, updated_at = now()
      FROM UNNEST(${uuidArr(tx, ledger.walletIds)}, ${bigintArr(tx, ledger.walletCash)}, ${bigintArr(tx, ledger.walletVersions)}) AS v(id, cash, ver)
      WHERE w.organization_id = v.id
    ),
    ins_tx AS (
      INSERT INTO public.wallet_transactions (
        id, organization_id, idempotency_key, kind, currency,
        sub_delta_atoms, grant_delta_atoms, cash_delta_atoms,
        grant_breakdown, subscription_id, reference_type, reference_id,
        batch_count, batch_request_ids, balance_version
      )
      SELECT
        v.id, v.org_id, v.idem, 'USAGE_BATCH', v.cur,
        v.sub_d, v.grant_d, v.cash_d,
        v.gb_txt::jsonb, NULLIF(v.sub_id_txt, '')::uuid, 'usage_batch', v.ref_id,
        v.batch_cnt,
        ARRAY(SELECT jsonb_array_elements_text(v.req_ids_json::jsonb)),
        v.ver
      FROM UNNEST(
        ${uuidArr(tx, ledger.txIds)},
        ${uuidArr(tx, ledger.txOrgIds)},
        ${tx.array(ledger.txIdempotencyKeys, "TEXT")},
        ${tx.array(ledger.txCurrencies, "TEXT")},
        ${bigintArr(tx, ledger.txSubDeltas)},
        ${bigintArr(tx, ledger.txGrantDeltas)},
        ${bigintArr(tx, ledger.txCashDeltas)},
        ${tx.array(ledger.txGrantBreakdownsJson, "TEXT")},
        ${tx.array(ledger.txSubIdTexts, "TEXT")},
        ${tx.array(ledger.txReferenceIds, "TEXT")},
        ${tx.array(ledger.txBatchCounts, "INTEGER")},
        ${tx.array(ledger.txBatchReqIdsJson, "TEXT")},
        ${bigintArr(tx, ledger.txBalanceVersions)}
      ) AS v(id, org_id, idem, cur, sub_d, grant_d, cash_d, gb_txt, sub_id_txt, ref_id, batch_cnt, req_ids_json, ver)
      ON CONFLICT (organization_id, idempotency_key) WHERE kind = 'USAGE_BATCH'
      DO UPDATE SET
        sub_delta_atoms = public.wallet_transactions.sub_delta_atoms + EXCLUDED.sub_delta_atoms,
        grant_delta_atoms = public.wallet_transactions.grant_delta_atoms + EXCLUDED.grant_delta_atoms,
        cash_delta_atoms = public.wallet_transactions.cash_delta_atoms + EXCLUDED.cash_delta_atoms,
        batch_count = public.wallet_transactions.batch_count + EXCLUDED.batch_count,
        batch_request_ids = (public.wallet_transactions.batch_request_ids || EXCLUDED.batch_request_ids)[1:50],
        grant_breakdown = CASE
          WHEN public.wallet_transactions.grant_breakdown = '[]'::jsonb THEN EXCLUDED.grant_breakdown
          WHEN EXCLUDED.grant_breakdown = '[]'::jsonb THEN public.wallet_transactions.grant_breakdown
          ELSE (
            SELECT coalesce(
              jsonb_agg(
                jsonb_build_object('grant_id', merged.gid, 'delta_atoms', merged.total::text)
                ORDER BY merged.gid
              ),
              '[]'::jsonb
            )
            FROM (
              SELECT
                e->>'grant_id' AS gid,
                sum((e->>'delta_atoms')::bigint) AS total
              FROM jsonb_array_elements(
                public.wallet_transactions.grant_breakdown || EXCLUDED.grant_breakdown
              ) AS e
              GROUP BY e->>'grant_id'
            ) AS merged
          )
        END,
        balance_version = GREATEST(public.wallet_transactions.balance_version, EXCLUDED.balance_version)
    ),
    upd_key AS (
      INSERT INTO public.api_key_spend_buckets (api_key_id, window_key, currency, spent_atoms, spend_version)
      SELECT v.kid, v.wk, v.cur, v.del, 1
      FROM UNNEST(
        ${uuidArr(tx, spend.keyIds)},
        ${tx.array(spend.keyWindows, "TEXT")},
        ${tx.array(spend.keyCurrencies, "TEXT")},
        ${bigintArr(tx, spend.keyAmounts)}
      ) AS v(kid, wk, cur, del)
      ORDER BY v.kid, v.wk
      ON CONFLICT (api_key_id, window_key) DO UPDATE SET
        spent_atoms = public.api_key_spend_buckets.spent_atoms + EXCLUDED.spent_atoms,
        spend_version = public.api_key_spend_buckets.spend_version + 1,
        updated_at = now()
      RETURNING api_key_id, window_key, currency, spent_atoms::text, spend_version::text
    ),
    upd_mem AS (
      UPDATE public.enterprise_member_allocations AS a
      SET
        spent_atoms = a.spent_atoms + v.del,
        allocation_version = a.allocation_version + 1
      FROM UNNEST(
        ${uuidArr(tx, spend.memOrgIds)},
        ${uuidArr(tx, spend.memUserIds)},
        ${bigintArr(tx, spend.memAmounts)}
      ) AS v(org_id, user_id, del)
      WHERE a.organization_id = v.org_id
        AND a.user_id = v.user_id
        AND a.revoked_at IS NULL
      RETURNING
        a.organization_id,
        a.user_id,
        a.currency,
        a.allocated_atoms::text,
        a.spent_atoms::text,
        a.allocation_version::text,
        CASE
          WHEN a.expires_at IS NULL THEN '0'
          ELSE CEIL(EXTRACT(EPOCH FROM a.expires_at) * 1000)::bigint::text
        END AS expires_at_ms
    )
    SELECT
      'K'::text AS kind,
      api_key_id::text AS id1,
      window_key AS id2,
      currency,
      NULL::text AS allocated_atoms,
      spent_atoms,
      spend_version AS version,
      NULL::text AS expires_at_ms
    FROM upd_key
    UNION ALL
    SELECT
      'M'::text AS kind,
      organization_id::text AS id1,
      user_id::text AS id2,
      currency,
      allocated_atoms,
      spent_atoms,
      allocation_version AS version,
      expires_at_ms
    FROM upd_mem
  `;
}
