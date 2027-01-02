import { nullablePgText } from "@gateway/db";
import type { SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";
import type * as B from "./types.ts";

export type MergedSpendRow = {
  kind: "C" | "K" | "M";
  id1: string;
  id2: string;
  currency: SettlementCurrency;
  allocated_atoms: string | null;
  spent_atoms: string;
  version: string;
  expires_at_ms: string | null;
};

export type LedgerBatchArrays = {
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
  readonly txBatchRequestIds: string[];
  readonly txBalanceVersions: bigint[];
};

export type SpendDeltaArrays = {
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
  readonly createdAt: (string | null)[];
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
  readonly cacheWrite12hTokens: string[];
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
  simpleCash: boolean;
};

const zeroIfMissing = (value?: bigint) => (value ?? 0n).toString();
const uuidArr = (tx: SQL, values: string[]) => tx.array(values, "UUID");
const bigintArr = (tx: SQL, values: bigint[]) => tx.array(values.map(String), "BIGINT");
const textArr = (tx: SQL, values: (string | null)[]) => tx.array(values, "TEXT");

function bindChargeColumns(tx: SQL, cols: ChargeColumnArrays) {
  return [
    uuidArr(tx, cols.id),
    uuidArr(tx, cols.requestId),
    textArr(tx, cols.createdAt),
    uuidArr(tx, cols.organizationId),
    textArr(tx, cols.apiKeyId),
    uuidArr(tx, cols.modelId),
    textArr(tx, cols.channelId),
    textArr(tx, cols.channelKeyId),
    tx.array(cols.operation, "TEXT"),
    tx.array(cols.status, "TEXT"),
    tx.array(cols.inputTokens, "BIGINT"),
    tx.array(cols.outputTokens, "BIGINT"),
    tx.array(cols.cacheReadTokens, "BIGINT"),
    tx.array(cols.cacheWrite5mTokens, "BIGINT"),
    tx.array(cols.cacheWrite1hTokens, "BIGINT"),
    tx.array(cols.cacheWrite12hTokens, "BIGINT"),
    tx.array(cols.reasoningTokens, "BIGINT"),
    tx.array(cols.mediaUnits, "BIGINT"),
    tx.array(cols.customerCurrency, "TEXT"),
    tx.array(cols.customerCostAtoms, "BIGINT"),
    tx.array(cols.subDeductedAtoms, "BIGINT"),
    tx.array(cols.grantDeductedAtoms, "BIGINT"),
    tx.array(cols.cashDeductedAtoms, "BIGINT"),
    tx.array(cols.supplierCurrency, "TEXT"),
    tx.array(cols.supplierCostAtoms, "BIGINT"),
    tx.array(cols.supplierCostUsdAtoms, "BIGINT"),
    tx.array(cols.subsidyAtoms, "BIGINT"),
    textArr(tx, cols.fxRateSnapshot),
    textArr(tx, cols.pricingSnapshot),
    textArr(tx, cols.pricingSnapshotId),
    textArr(tx, cols.memberUserId),
    textArr(tx, cols.spendWindowKey),
    textArr(tx, cols.responseId),
    tx.array(cols.latencyMs, "INTEGER"),
    textArr(tx, cols.ttftMs),
    textArr(tx, cols.errorCode),
  ] as const;
}

function bindSimpleChargeColumns(tx: SQL, cols: ChargeColumnArrays) {
  return [
    uuidArr(tx, cols.id),
    uuidArr(tx, cols.requestId),
    textArr(tx, cols.createdAt),
    uuidArr(tx, cols.organizationId),
    textArr(tx, cols.apiKeyId),
    uuidArr(tx, cols.modelId),
    textArr(tx, cols.channelId),
    textArr(tx, cols.channelKeyId),
    tx.array(cols.operation, "TEXT"),
    tx.array(cols.inputTokens, "BIGINT"),
    tx.array(cols.outputTokens, "BIGINT"),
    tx.array(cols.customerCurrency, "TEXT"),
    tx.array(cols.customerCostAtoms, "BIGINT"),
    tx.array(cols.supplierCostUsdAtoms, "BIGINT"),
    textArr(tx, cols.pricingSnapshotId),
    textArr(tx, cols.spendWindowKey),
    textArr(tx, cols.responseId),
    tx.array(cols.latencyMs, "INTEGER"),
    textArr(tx, cols.ttftMs),
  ] as const;
}

const SIMPLE_CHARGE_INSERT_HEAD = `
  INSERT INTO public.usage_charges (
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation, status,
    input_tokens, output_tokens, customer_currency, customer_cost_atoms,
    cash_deducted_atoms, supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms,
    pricing_snapshot_id, spend_window_key, response_id, latency_ms, ttft_ms
  )
  SELECT
    v.id, v.request_id, coalesce(v.created_at::timestamptz, now()), v.organization_id, v.api_key_id::uuid,
    v.model_id, v.channel_id::uuid, v.channel_key_id::uuid, v.operation, 'SETTLED',
    v.input_tokens, v.output_tokens, v.customer_currency, v.customer_cost_atoms,
    v.customer_cost_atoms, 'USD', v.supplier_cost_usd_atoms, v.supplier_cost_usd_atoms,
    v.pricing_snapshot_id::integer, v.spend_window_key, v.response_id, v.latency_ms, v.ttft_ms::integer
  FROM UNNEST(`;

const SIMPLE_CHARGE_INSERT_TAIL = `) AS v(
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation,
    input_tokens, output_tokens, customer_currency, customer_cost_atoms, supplier_cost_usd_atoms,
    pricing_snapshot_id, spend_window_key, response_id, latency_ms, ttft_ms
  )
  ON CONFLICT DO NOTHING`;

const CHARGE_INSERT_HEAD = `
  INSERT INTO public.usage_charges (
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation, status,
    input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, cache_write_12h_tokens,
    reasoning_tokens, media_units, customer_currency, customer_cost_atoms,
    sub_deducted_atoms, grant_deducted_atoms, cash_deducted_atoms,
    supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms,
    fx_rate_snapshot, pricing_snapshot, pricing_snapshot_id,
    member_user_id, spend_window_key, response_id, latency_ms, ttft_ms, error_code
  )
  SELECT
    v.id, v.request_id, coalesce(v.created_at::timestamptz, now()), v.organization_id, v.api_key_id::uuid,
    v.model_id, v.channel_id::uuid, v.channel_key_id::uuid, v.operation, v.status,
    v.input_tokens, v.output_tokens, v.cache_read_tokens, v.cache_write_5m_tokens, v.cache_write_1h_tokens, v.cache_write_12h_tokens,
    v.reasoning_tokens, v.media_units, v.customer_currency, v.customer_cost_atoms,
    v.sub_deducted_atoms, v.grant_deducted_atoms, v.cash_deducted_atoms,
    v.supplier_currency, v.supplier_cost_atoms, v.supplier_cost_usd_atoms, v.subsidy_atoms,
    v.fx_rate_snapshot::numeric(20, 6), v.pricing_snapshot::jsonb, v.pricing_snapshot_id::integer,
    v.member_user_id::uuid, v.spend_window_key, v.response_id, v.latency_ms, v.ttft_ms::integer, v.error_code
  FROM UNNEST(`;

const CHARGE_INSERT_TAIL = `) AS v(
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation, status,
    input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, cache_write_12h_tokens,
    reasoning_tokens, media_units, customer_currency, customer_cost_atoms,
    sub_deducted_atoms, grant_deducted_atoms, cash_deducted_atoms,
    supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms, subsidy_atoms,
    fx_rate_snapshot, pricing_snapshot, pricing_snapshot_id,
    member_user_id, spend_window_key, response_id, latency_ms, ttft_ms, error_code
  )
  ON CONFLICT DO NOTHING`;

function makeTemplate(parts: readonly string[]): TemplateStringsArray {
  const arr = [...parts];
  Object.defineProperty(arr, "raw", { value: Object.freeze([...parts]) });
  return Object.freeze(arr) as unknown as TemplateStringsArray;
}

const CHARGE_ONLY_TEMPLATE = makeTemplate([
  CHARGE_INSERT_HEAD,
  ...Array.from({ length: 35 }, () => ","),
  CHARGE_INSERT_TAIL,
]);

const UPD_WAL_HEAD = `
  ins_ok AS (SELECT count(*)::int AS cnt FROM ins_charges),
  upd_wal AS (
    UPDATE public.wallets AS w
    SET cash_atoms = v.cash, balance_version = v.ver, updated_at = now()
    FROM UNNEST(`;

const UPD_WAL_TAIL = `) AS v(id, cash, ver)
    WHERE w.organization_id = v.id AND (SELECT cnt FROM ins_ok) = `;

const UPD_KEY_HEAD = `
  upd_key AS (
    INSERT INTO public.api_key_spend_buckets (api_key_id, window_key, currency, spent_atoms, spend_version)
    SELECT v.kid, v.wk, v.cur, v.del, 1
    FROM UNNEST(`;

const UPD_KEY_TAIL = `) AS v(kid, wk, cur, del)
    WHERE (SELECT cnt FROM ins_ok) = `;

const UPD_KEY_CONFLICT = `::integer
    ORDER BY v.kid, v.wk
    ON CONFLICT (api_key_id, window_key) DO UPDATE SET
      spent_atoms = public.api_key_spend_buckets.spent_atoms + EXCLUDED.spent_atoms,
      spend_version = public.api_key_spend_buckets.spend_version + 1,
      updated_at = now()
    RETURNING api_key_id, window_key, currency, spent_atoms::text, spend_version::text
  )`;

const KEY_RESULT_SQL = `
  SELECT 'C'::text AS kind, (SELECT cnt FROM ins_ok)::text AS id1, ''::text AS id2, 'USD'::text AS currency,
    NULL::text AS allocated_atoms, '0'::text AS spent_atoms, '0'::text AS version, NULL::text AS expires_at_ms
  UNION ALL
  SELECT 'K'::text AS kind, api_key_id::text AS id1, window_key AS id2, currency,
    NULL::text AS allocated_atoms, spent_atoms, spend_version AS version, NULL::text AS expires_at_ms
  FROM upd_key`;

const SIMPLE_WALLET_TX_SQL = `
  ins_tx AS (
    INSERT INTO public.wallet_transactions (
      id, organization_id, idempotency_key, kind, currency,
      cash_delta_atoms, reference_type, reference_id,
      batch_count, batch_request_ids, balance_version
    )
    SELECT
      v.id, v.org_id, v.idem, 'USAGE_BATCH', v.cur,
      v.cash_d, 'usage_batch', v.ref_id,
      v.batch_cnt, string_to_array(v.request_ids, ','), v.ver
    FROM UNNEST(`;

const SIMPLE_WALLET_TX_TAIL = `) AS v(id, org_id, idem, cur, cash_d, ref_id, batch_cnt, request_ids, ver)
    WHERE (SELECT cnt FROM ins_ok) = `;

const SIMPLE_WALLET_TX_CONFLICT = `::integer
    ON CONFLICT (organization_id, idempotency_key) WHERE kind = 'USAGE_BATCH'
    DO UPDATE SET
      cash_delta_atoms = public.wallet_transactions.cash_delta_atoms + EXCLUDED.cash_delta_atoms,
      batch_count = public.wallet_transactions.batch_count + EXCLUDED.batch_count,
      batch_request_ids = CASE
        WHEN public.wallet_transactions.batch_count >= 50
          THEN public.wallet_transactions.batch_request_ids
        ELSE (public.wallet_transactions.batch_request_ids || EXCLUDED.batch_request_ids)[1:50]
      END,
      balance_version = GREATEST(public.wallet_transactions.balance_version, EXCLUDED.balance_version)
  )`;

const FULL_WALLET_TX_SQL = `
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
      '[]'::jsonb, NULL::uuid, 'usage_batch', v.ref_id,
      v.batch_cnt, string_to_array(v.request_ids, ','), v.ver
    FROM UNNEST(`;

const FULL_WALLET_TX_TAIL = `) AS v(id, org_id, idem, cur, sub_d, grant_d, cash_d, ref_id, batch_cnt, request_ids, ver)
    WHERE (SELECT cnt FROM ins_ok) = `;

const FULL_WALLET_TX_CONFLICT = `::integer
    ON CONFLICT (organization_id, idempotency_key) WHERE kind = 'USAGE_BATCH'
    DO UPDATE SET
      sub_delta_atoms = public.wallet_transactions.sub_delta_atoms + EXCLUDED.sub_delta_atoms,
      grant_delta_atoms = public.wallet_transactions.grant_delta_atoms + EXCLUDED.grant_delta_atoms,
      cash_delta_atoms = public.wallet_transactions.cash_delta_atoms + EXCLUDED.cash_delta_atoms,
      batch_count = public.wallet_transactions.batch_count + EXCLUDED.batch_count,
      batch_request_ids = CASE
        WHEN public.wallet_transactions.batch_count >= 50
          THEN public.wallet_transactions.batch_request_ids
        ELSE (public.wallet_transactions.batch_request_ids || EXCLUDED.batch_request_ids)[1:50]
      END,
      balance_version = GREATEST(public.wallet_transactions.balance_version, EXCLUDED.balance_version)
  )`;

const SIMPLE_WALLET_ONLY_TEMPLATE = makeTemplate([
  `WITH ins_charges AS (${SIMPLE_CHARGE_INSERT_HEAD}`,
  ...Array.from({ length: 18 }, () => ","),
  `${SIMPLE_CHARGE_INSERT_TAIL} RETURNING 1),${UPD_WAL_HEAD}`,
  ",",
  ",",
  UPD_WAL_TAIL,
  `::integer
  ),${SIMPLE_WALLET_TX_SQL}`,
  ...Array.from({ length: 8 }, () => ","),
  SIMPLE_WALLET_TX_TAIL,
  `${SIMPLE_WALLET_TX_CONFLICT}
  SELECT cnt FROM ins_ok`,
]);

const SIMPLE_WALLET_KEY_TEMPLATE = makeTemplate([
  `WITH ins_charges AS (${SIMPLE_CHARGE_INSERT_HEAD}`,
  ...Array.from({ length: 18 }, () => ","),
  `${SIMPLE_CHARGE_INSERT_TAIL} RETURNING 1),${UPD_WAL_HEAD}`,
  ",",
  ",",
  UPD_WAL_TAIL,
  `::integer
  ),${SIMPLE_WALLET_TX_SQL}`,
  ...Array.from({ length: 8 }, () => ","),
  SIMPLE_WALLET_TX_TAIL,
  `${SIMPLE_WALLET_TX_CONFLICT},${UPD_KEY_HEAD}`,
  ",",
  ",",
  ",",
  UPD_KEY_TAIL,
  `${UPD_KEY_CONFLICT}${KEY_RESULT_SQL}`,
]);

const WALLET_ONLY_TEMPLATE = makeTemplate([
  `WITH ins_charges AS (${CHARGE_INSERT_HEAD}`,
  ...Array.from({ length: 35 }, () => ","),
  `${CHARGE_INSERT_TAIL} RETURNING 1),${UPD_WAL_HEAD}`,
  ",",
  ",",
  UPD_WAL_TAIL,
  `::integer
  ),${FULL_WALLET_TX_SQL}`,
  ...Array.from({ length: 10 }, () => ","),
  FULL_WALLET_TX_TAIL,
  `${FULL_WALLET_TX_CONFLICT}
  SELECT cnt FROM ins_ok`,
]);

const WALLET_KEY_TEMPLATE = makeTemplate([
  `WITH ins_charges AS (${CHARGE_INSERT_HEAD}`,
  ...Array.from({ length: 35 }, () => ","),
  `${CHARGE_INSERT_TAIL} RETURNING 1),${UPD_WAL_HEAD}`,
  ",",
  ",",
  UPD_WAL_TAIL,
  `::integer
  ),${FULL_WALLET_TX_SQL}`,
  ...Array.from({ length: 10 }, () => ","),
  FULL_WALLET_TX_TAIL,
  `${FULL_WALLET_TX_CONFLICT},${UPD_KEY_HEAD}`,
  ",",
  ",",
  ",",
  UPD_KEY_TAIL,
  `${UPD_KEY_CONFLICT}${KEY_RESULT_SQL}`,
]);

const FULL_LEDGER_TEMPLATE = makeTemplate([
  `WITH ins_charges AS (${CHARGE_INSERT_HEAD}`,
  ...Array.from({ length: 35 }, () => ","),
  `${CHARGE_INSERT_TAIL} RETURNING 1),
  ins_ok AS (SELECT count(*)::int AS cnt FROM ins_charges),
  upd_sub AS (
    UPDATE public.subscriptions AS s
    SET remaining_atoms = v.rem, updated_at = now()
    FROM UNNEST(`,
  ",",
  `) AS v(id, rem)
    WHERE s.id = v.id AND (SELECT cnt FROM ins_ok) = `,
  `::integer
  ),
  upd_grant AS (
    UPDATE public.wallet_grants AS g
    SET remaining_atoms = v.rem
    FROM UNNEST(`,
  ",",
  `) AS v(id, rem)
    WHERE g.id = v.id AND (SELECT cnt FROM ins_ok) = `,
  `::integer
  ),
  upd_wal AS (
    UPDATE public.wallets AS w
    SET cash_atoms = v.cash, balance_version = v.ver, updated_at = now()
    FROM UNNEST(`,
  ",",
  ",",
  `) AS v(id, cash, ver)
    WHERE w.organization_id = v.id AND (SELECT cnt FROM ins_ok) = `,
  `::integer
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
      v.batch_cnt, string_to_array(v.request_ids, ','), v.ver
    FROM UNNEST(`,
  ...Array.from({ length: 12 }, () => ","),
  `) AS v(id, org_id, idem, cur, sub_d, grant_d, cash_d, gb_txt, sub_id_txt, ref_id, batch_cnt, request_ids, ver)
    WHERE (SELECT cnt FROM ins_ok) = `,
  `::integer
    ON CONFLICT (organization_id, idempotency_key) WHERE kind = 'USAGE_BATCH'
    DO UPDATE SET
      sub_delta_atoms = public.wallet_transactions.sub_delta_atoms + EXCLUDED.sub_delta_atoms,
      grant_delta_atoms = public.wallet_transactions.grant_delta_atoms + EXCLUDED.grant_delta_atoms,
      cash_delta_atoms = public.wallet_transactions.cash_delta_atoms + EXCLUDED.cash_delta_atoms,
      batch_count = public.wallet_transactions.batch_count + EXCLUDED.batch_count,
      batch_request_ids = CASE
        WHEN public.wallet_transactions.batch_count >= 50
          THEN public.wallet_transactions.batch_request_ids
        ELSE (public.wallet_transactions.batch_request_ids || EXCLUDED.batch_request_ids)[1:50]
      END,
      grant_breakdown = CASE
        WHEN public.wallet_transactions.grant_breakdown = '[]'::jsonb THEN EXCLUDED.grant_breakdown
        WHEN EXCLUDED.grant_breakdown = '[]'::jsonb THEN public.wallet_transactions.grant_breakdown
        ELSE (
          SELECT coalesce(
            jsonb_agg(jsonb_build_object('grant_id', merged.gid, 'delta_atoms', merged.total::text) ORDER BY merged.gid),
            '[]'::jsonb
          )
          FROM (
            SELECT e->>'grant_id' AS gid, sum((e->>'delta_atoms')::bigint) AS total
            FROM jsonb_array_elements(public.wallet_transactions.grant_breakdown || EXCLUDED.grant_breakdown) AS e
            GROUP BY e->>'grant_id'
          ) AS merged
        )
      END,
      balance_version = GREATEST(public.wallet_transactions.balance_version, EXCLUDED.balance_version)
  ),${UPD_KEY_HEAD}`,
  ",",
  ",",
  ",",
  UPD_KEY_TAIL,
  `${UPD_KEY_CONFLICT},
  upd_mem AS (
    UPDATE public.enterprise_member_allocations AS a
    SET spent_atoms = a.spent_atoms + v.del, allocation_version = a.allocation_version + 1
    FROM UNNEST(`,
  ",",
  ",",
  `) AS v(org_id, user_id, del)
    WHERE a.organization_id = v.org_id AND a.user_id = v.user_id AND a.revoked_at IS NULL
      AND (SELECT cnt FROM ins_ok) = `,
  `::integer
    RETURNING
      a.organization_id, a.user_id, a.currency,
      a.allocated_atoms::text, a.spent_atoms::text, a.allocation_version::text,
      CASE WHEN a.expires_at IS NULL THEN '0' ELSE CEIL(EXTRACT(EPOCH FROM a.expires_at) * 1000)::bigint::text END AS expires_at_ms
  )${KEY_RESULT_SQL}
  UNION ALL
  SELECT 'M'::text AS kind, organization_id::text AS id1, user_id::text AS id2, currency,
    allocated_atoms, spent_atoms, allocation_version AS version, expires_at_ms
  FROM upd_mem`,
]);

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
    cacheWrite12hTokens: [],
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
    simpleCash: true,
  };
}

export function pushChargeColumnRow(
  cols: ChargeColumnArrays,
  input: {
    readonly item: B.SettlementItem;
    readonly chargeId: string;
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
  if (
    cols.simpleCash &&
    (item.status !== "SETTLED" ||
      input.subDeducted !== 0n ||
      input.grantDeducted !== 0n ||
      input.cashDeducted !== item.customerCostAtoms ||
      input.supplierCurrency !== "USD" ||
      input.supplierCostAtoms !== input.supplierCostUsdAtoms ||
      (item.cacheReadTokens ?? 0n) !== 0n ||
      (item.cacheWrite5mTokens ?? 0n) !== 0n ||
      (item.cacheWrite1hTokens ?? 0n) !== 0n ||
      (item.cacheWrite12hTokens ?? 0n) !== 0n ||
      (item.reasoningTokens ?? 0n) !== 0n ||
      (item.mediaUnits ?? 0n) !== 0n ||
      (item.subsidyAtoms ?? 0n) !== 0n ||
      (item.fxRateSnapshot !== undefined && item.fxRateSnapshot !== null) ||
      (pricingSnapshotId === null &&
        item.pricingSnapshot !== undefined &&
        item.pricingSnapshot !== null) ||
      (item.memberUserId !== undefined && item.memberUserId !== null) ||
      (item.errorCode !== undefined && item.errorCode !== null))
  ) {
    cols.simpleCash = false;
  }
  cols.id.push(input.chargeId);
  cols.requestId.push(item.requestId);
  cols.createdAt.push(item.createdAt ?? null);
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
  cols.cacheWrite12hTokens.push(zeroIfMissing(item.cacheWrite12hTokens));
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
  cols.responseId.push(nullablePgText(item.responseId, 256));
  cols.latencyMs.push(Math.trunc(item.latencyMs ?? 0));
  cols.ttftMs.push(
    item.ttftMs !== null && item.ttftMs !== undefined ? `${Math.trunc(item.ttftMs)}` : null,
  );
  cols.errorCode.push(nullablePgText(item.errorCode, 128));
}

export async function insertUsageChargesInTx(tx: SQL, cols: ChargeColumnArrays): Promise<number> {
  const result = await tx(CHARGE_ONLY_TEMPLATE, ...bindChargeColumns(tx, cols));
  return result.affectedRows;
}

function parseInsertedCount(result: unknown): number {
  if (Array.isArray(result)) return Number((result[0] as { cnt?: number } | undefined)?.cnt ?? 0);
  return Number((result as { affectedRows?: number } | null | undefined)?.affectedRows ?? 0);
}

function parseCombinedRows(rows: unknown): {
  readonly inserted: number;
  readonly spendRows: MergedSpendRow[];
} {
  if (!Array.isArray(rows)) {
    return {
      inserted: Number((rows as { affectedRows?: number } | null | undefined)?.affectedRows ?? 0),
      spendRows: [],
    };
  }
  let inserted = 0;
  const spendRows: MergedSpendRow[] = [];
  for (const row of rows as MergedSpendRow[]) {
    if (row.kind === "C") inserted = Number(row.id1);
    else spendRows.push(row);
  }
  return { inserted, spendRows };
}

export async function insertChargesAndCommitLedgerInTx(
  tx: SQL,
  expectedCount: number,
  cols: ChargeColumnArrays,
  ledger: LedgerBatchArrays,
  spend?: SpendDeltaArrays,
): Promise<{ readonly inserted: number; readonly spendRows: MergedSpendRow[] }> {
  const hasSubsOrGrants = ledger.subIds.length > 0 || ledger.grantIds.length > 0;
  const hasKeys = Boolean(spend && spend.keyIds.length > 0);
  const hasMems = Boolean(spend && spend.memOrgIds.length > 0);
  const walletParams = [
    uuidArr(tx, ledger.walletIds),
    bigintArr(tx, ledger.walletCash),
    bigintArr(tx, ledger.walletVersions),
    expectedCount,
  ] as const;

  if (!hasSubsOrGrants && !hasMems && cols.simpleCash) {
    const simpleChargeParams = bindSimpleChargeColumns(tx, cols);
    const simpleTxParams = [
      uuidArr(tx, ledger.txIds),
      uuidArr(tx, ledger.txOrgIds),
      tx.array(ledger.txIdempotencyKeys, "TEXT"),
      tx.array(ledger.txCurrencies, "TEXT"),
      bigintArr(tx, ledger.txCashDeltas),
      tx.array(ledger.txReferenceIds, "TEXT"),
      tx.array(ledger.txBatchCounts, "INTEGER"),
      tx.array(ledger.txBatchRequestIds, "TEXT"),
      bigintArr(tx, ledger.txBalanceVersions),
      expectedCount,
    ] as const;
    if (!hasKeys) {
      const result = await tx<{ cnt: number }[]>(
        SIMPLE_WALLET_ONLY_TEMPLATE,
        ...simpleChargeParams,
        ...walletParams,
        ...simpleTxParams,
      );
      return { inserted: parseInsertedCount(result), spendRows: [] };
    }
    const rows = await tx<MergedSpendRow[]>(
      SIMPLE_WALLET_KEY_TEMPLATE,
      ...simpleChargeParams,
      ...walletParams,
      ...simpleTxParams,
      uuidArr(tx, spend!.keyIds),
      tx.array(spend!.keyWindows, "TEXT"),
      tx.array(spend!.keyCurrencies, "TEXT"),
      bigintArr(tx, spend!.keyAmounts),
      expectedCount,
    );
    return parseCombinedRows(rows);
  }

  const chargeParams = bindChargeColumns(tx, cols);

  if (!hasSubsOrGrants && !hasKeys && !hasMems) {
    const result = await tx<{ cnt: number }[]>(
      WALLET_ONLY_TEMPLATE,
      ...chargeParams,
      ...walletParams,
      uuidArr(tx, ledger.txIds),
      uuidArr(tx, ledger.txOrgIds),
      tx.array(ledger.txIdempotencyKeys, "TEXT"),
      tx.array(ledger.txCurrencies, "TEXT"),
      bigintArr(tx, ledger.txSubDeltas),
      bigintArr(tx, ledger.txGrantDeltas),
      bigintArr(tx, ledger.txCashDeltas),
      tx.array(ledger.txReferenceIds, "TEXT"),
      tx.array(ledger.txBatchCounts, "INTEGER"),
      tx.array(ledger.txBatchRequestIds, "TEXT"),
      bigintArr(tx, ledger.txBalanceVersions),
      expectedCount,
    );
    return { inserted: parseInsertedCount(result), spendRows: [] };
  }

  if (!hasSubsOrGrants && hasKeys && !hasMems) {
    const rows = await tx<MergedSpendRow[]>(
      WALLET_KEY_TEMPLATE,
      ...chargeParams,
      ...walletParams,
      uuidArr(tx, ledger.txIds),
      uuidArr(tx, ledger.txOrgIds),
      tx.array(ledger.txIdempotencyKeys, "TEXT"),
      tx.array(ledger.txCurrencies, "TEXT"),
      bigintArr(tx, ledger.txSubDeltas),
      bigintArr(tx, ledger.txGrantDeltas),
      bigintArr(tx, ledger.txCashDeltas),
      tx.array(ledger.txReferenceIds, "TEXT"),
      tx.array(ledger.txBatchCounts, "INTEGER"),
      tx.array(ledger.txBatchRequestIds, "TEXT"),
      bigintArr(tx, ledger.txBalanceVersions),
      expectedCount,
      uuidArr(tx, spend!.keyIds),
      tx.array(spend!.keyWindows, "TEXT"),
      tx.array(spend!.keyCurrencies, "TEXT"),
      bigintArr(tx, spend!.keyAmounts),
      expectedCount,
    );
    return parseCombinedRows(rows);
  }

  const rows = await tx<MergedSpendRow[]>(
    FULL_LEDGER_TEMPLATE,
    ...chargeParams,
    uuidArr(tx, ledger.subIds),
    bigintArr(tx, ledger.subRemaining),
    expectedCount,
    uuidArr(tx, ledger.grantIds),
    bigintArr(tx, ledger.grantRemaining),
    expectedCount,
    ...walletParams,
    uuidArr(tx, ledger.txIds),
    uuidArr(tx, ledger.txOrgIds),
    tx.array(ledger.txIdempotencyKeys, "TEXT"),
    tx.array(ledger.txCurrencies, "TEXT"),
    bigintArr(tx, ledger.txSubDeltas),
    bigintArr(tx, ledger.txGrantDeltas),
    bigintArr(tx, ledger.txCashDeltas),
    tx.array(ledger.txGrantBreakdownsJson, "TEXT"),
    tx.array(ledger.txSubIdTexts, "TEXT"),
    tx.array(ledger.txReferenceIds, "TEXT"),
    tx.array(ledger.txBatchCounts, "INTEGER"),
    tx.array(ledger.txBatchRequestIds, "TEXT"),
    bigintArr(tx, ledger.txBalanceVersions),
    expectedCount,
    uuidArr(tx, spend?.keyIds ?? []),
    tx.array(spend?.keyWindows ?? [], "TEXT"),
    tx.array(spend?.keyCurrencies ?? [], "TEXT"),
    bigintArr(tx, spend?.keyAmounts ?? []),
    expectedCount,
    uuidArr(tx, spend?.memOrgIds ?? []),
    uuidArr(tx, spend?.memUserIds ?? []),
    bigintArr(tx, spend?.memAmounts ?? []),
    expectedCount,
  );
  return parseCombinedRows(rows);
}
