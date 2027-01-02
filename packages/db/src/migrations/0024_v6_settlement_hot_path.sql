DROP INDEX IF EXISTS public.wallet_transactions_cash_received_idx;

CREATE INDEX IF NOT EXISTS wallet_transactions_cash_received_idx
  ON public.wallet_transactions (organization_id)
  WHERE kind IN ('TOPUP', 'ADMIN_ADJUST', 'REFUND', 'CHARGEBACK');

ALTER TABLE public.wallet_transactions SET (toast_tuple_target = 128);
ALTER TABLE public.wallet_transactions ALTER COLUMN batch_request_ids SET STORAGE EXTERNAL;

CREATE OR REPLACE FUNCTION public.enforce_usage_charges_uniqueness() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'pg_temp'
  AS $$
DECLARE
  v_min_created_at timestamptz;
  v_min_month_date date;
  v_max_month_date date;
  v_count bigint;
  v_req_ids uuid[];
  v_ids uuid[];
  v_cur_month date;
  v_cur_start timestamptz;
  v_cur_month_num integer;
  v_prev_month_num integer;
  v_min_month timestamptz;
  v_next_month timestamptz;
  v_archived_end timestamptz;
  v_isolation text;
  v_part_name text;
  v_has_prev boolean := false;
  v_has_next boolean := false;
  v_dup_kind smallint := 0;
BEGIN
  SELECT
    min(n.created_at),
    date_trunc('month', min(n.created_at) AT TIME ZONE 'UTC')::date,
    date_trunc('month', max(n.created_at) AT TIME ZONE 'UTC')::date,
    count(*),
    date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date,
    current_setting('transaction_isolation'),
    (SELECT max(m.month_end) FROM public.usage_charges_archived_months m)
  INTO
    v_min_created_at,
    v_min_month_date,
    v_max_month_date,
    v_count,
    v_cur_month,
    v_isolation,
    v_archived_end
  FROM new_charges n;

  IF v_count = 0 THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NOT EXISTS (
      SELECT id, request_id, created_at FROM new_charges
      EXCEPT ALL
      SELECT id, request_id, created_at FROM old_charges
    ) THEN
      RETURN NULL;
    END IF;
  END IF;

  IF v_isolation <> 'read committed' THEN
    RAISE EXCEPTION 'usage_charges mutations require read committed isolation'
      USING ERRCODE = '25001';
  END IF;

  IF v_archived_end IS NOT NULL AND v_min_created_at < v_archived_end THEN
    RAISE EXCEPTION 'Cannot write usage_charges before archived month boundary %', v_archived_end
      USING ERRCODE = 'P0409';
  END IF;

  v_min_month := v_min_month_date::timestamp AT TIME ZONE 'UTC';
  v_next_month := ((v_min_month_date + INTERVAL '1 month')::date)::timestamp AT TIME ZONE 'UTC';

  IF TG_OP = 'INSERT' AND v_min_month_date = v_max_month_date AND v_min_month_date = v_cur_month THEN
    v_cur_start := v_cur_month::timestamp AT TIME ZONE 'UTC';
    v_cur_month_num := (EXTRACT(YEAR FROM v_cur_month)::integer * 100) + EXTRACT(MONTH FROM v_cur_month)::integer;
    PERFORM pg_advisory_xact_lock_shared(88421008, 0);
    PERFORM pg_advisory_xact_lock_shared(88421008, v_cur_month_num);
    IF date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date <> v_cur_month THEN
      RAISE EXCEPTION 'usage_charges crossed UTC month boundary during uniqueness check'
        USING ERRCODE = '40001';
    END IF;
    IF clock_timestamp() < v_cur_start + INTERVAL '15 minutes' THEN
      v_prev_month_num := (EXTRACT(YEAR FROM (v_cur_month - INTERVAL '1 month')::date)::integer * 100)
        + EXTRACT(MONTH FROM (v_cur_month - INTERVAL '1 month')::date)::integer;
      IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_locks l
        WHERE l.locktype = 'advisory'
          AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
          AND l.classid = 88421008
          AND l.objid = v_prev_month_num
          AND l.objsubid = 2
          AND l.mode = 'ShareLock'
          AND l.pid <> pg_backend_pid()
      ) THEN
        PERFORM pg_advisory_xact_lock(88421008, v_prev_month_num);
      END IF;
    END IF;
  ELSE
    PERFORM pg_advisory_xact_lock(88421008, 0);
  END IF;

  IF TG_OP = 'INSERT' AND v_min_month_date = v_max_month_date THEN
    v_part_name := 'usage_charges_' || to_char(v_min_month_date, 'YYYYMM');
    SELECT
      coalesce(bool_or(c.relname !~ '^usage_charges_[0-9]{6}$' OR c.relname < v_part_name), false),
      coalesce(bool_or(c.relname !~ '^usage_charges_[0-9]{6}$' OR c.relname > v_part_name), false)
    INTO v_has_prev, v_has_next
    FROM pg_catalog.pg_inherits i
    JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
    WHERE i.inhparent = 'public.usage_charges'::regclass
      AND c.relname <> v_part_name
      AND pg_catalog.pg_relation_size(c.oid) > 0;

    IF v_has_prev OR v_has_next THEN
      SELECT array_agg(n.request_id), array_agg(n.id)
      INTO v_req_ids, v_ids
      FROM new_charges n;
    END IF;

    IF v_has_prev AND v_has_next THEN
      SELECT
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE (c.created_at < v_min_month OR c.created_at >= v_next_month)
              AND c.request_id = ANY(v_req_ids)
          ) THEN 1
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE (c.created_at < v_min_month OR c.created_at >= v_next_month)
              AND c.id = ANY(v_ids)
          ) THEN 2
          ELSE 0
        END
      INTO v_dup_kind;
    ELSIF v_has_prev THEN
      SELECT
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE c.created_at < v_min_month AND c.request_id = ANY(v_req_ids)
          ) THEN 1
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE c.created_at < v_min_month AND c.id = ANY(v_ids)
          ) THEN 2
          ELSE 0
        END
      INTO v_dup_kind;
    ELSIF v_has_next THEN
      SELECT
        CASE
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE c.created_at >= v_next_month AND c.request_id = ANY(v_req_ids)
          ) THEN 1
          WHEN EXISTS (
            SELECT 1
            FROM public.usage_charges c
            WHERE c.created_at >= v_next_month AND c.id = ANY(v_ids)
          ) THEN 2
          ELSE 0
        END
      INTO v_dup_kind;
    END IF;
  ELSE
    SELECT
      CASE
        WHEN (v_count > 1 AND EXISTS (
          SELECT 1 FROM new_charges GROUP BY request_id HAVING count(*) > 1
        )) OR EXISTS (
          SELECT 1
          FROM new_charges n
          JOIN public.usage_charges c ON c.request_id = n.request_id
          WHERE c.created_at <> n.created_at OR c.id <> n.id
        ) THEN 1
        WHEN (v_count > 1 AND EXISTS (
          SELECT 1 FROM new_charges GROUP BY id HAVING count(*) > 1
        )) OR EXISTS (
          SELECT 1
          FROM new_charges n
          JOIN public.usage_charges c ON c.id = n.id
          WHERE c.created_at <> n.created_at OR c.request_id <> n.request_id
        ) THEN 2
        ELSE 0
      END
    INTO v_dup_kind;
  END IF;

  IF v_dup_kind = 1 THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "usage_charges_request_id_key"'
      USING ERRCODE = '23505', CONSTRAINT = 'usage_charges_request_id_key';
  END IF;

  IF v_dup_kind = 2 THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "usage_charges_pkey"'
      USING ERRCODE = '23505', CONSTRAINT = 'usage_charges_pkey';
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.settle_simple_cash_batch(
  p_expected integer,
  p_c_ids uuid[],
  p_c_req_ids uuid[],
  p_c_created_at text[],
  p_c_org_ids uuid[],
  p_c_key_ids uuid[],
  p_c_model_ids uuid[],
  p_c_channel_ids uuid[],
  p_c_channel_key_ids uuid[],
  p_c_ops text[],
  p_c_in_tok bigint[],
  p_c_out_tok bigint[],
  p_c_cust_ccy text[],
  p_c_cust_cost bigint[],
  p_c_sup_usd bigint[],
  p_c_snap_ids integer[],
  p_c_spend_wk text[],
  p_c_resp_ids text[],
  p_c_lat_ms integer[],
  p_c_ttft_ms integer[],
  p_org_ids uuid[],
  p_org_ccy text[],
  p_org_deltas bigint[],
  p_tx_ids uuid[],
  p_tx_ref_ids text[],
  p_tx_counts integer[],
  p_tx_req_ids text[],
  p_key_ids uuid[],
  p_key_windows text[],
  p_key_ccy text[],
  p_key_amounts bigint[]
) RETURNS TABLE(
  row_kind text,
  id1 text,
  id2 text,
  ccy text,
  v1 text,
  v2 text
)
  LANGUAGE plpgsql
  SET search_path TO 'pg_catalog', 'pg_temp'
  AS $$
DECLARE
  v_org_count integer := coalesce(array_length(p_org_ids, 1), 0);
  v_key_count integer := coalesce(array_length(p_key_ids, 1), 0);
  v_locked integer;
  v_bad_wallet boolean;
  v_now timestamptz := now();
  v_now_ms bigint := ceil(extract(epoch FROM v_now) * 1000)::bigint;
  v_epoch_min text := floor(extract(epoch FROM v_now) / 60)::bigint::text;
  v_inserted integer;
BEGIN
  IF v_org_count = 0 OR current_setting('transaction_isolation') <> 'read committed' THEN
    RETURN QUERY SELECT 'F'::text, ''::text, ''::text, ''::text, ''::text, ''::text;
    RETURN;
  END IF;

  SELECT
    count(*)::int,
    coalesce(bool_or(w.currency <> d.ccy OR (w.cash_atoms - d.delta) > 9007199254740991), false)
  INTO v_locked, v_bad_wallet
  FROM (
    SELECT w2.organization_id, w2.currency, w2.cash_atoms
    FROM public.wallets w2
    WHERE w2.organization_id = ANY(p_org_ids)
    ORDER BY w2.organization_id ASC
    FOR UPDATE
  ) w
  JOIN UNNEST(p_org_ids, p_org_ccy, p_org_deltas) AS d(org_id, ccy, delta)
    ON d.org_id = w.organization_id;

  IF v_locked <> v_org_count OR v_bad_wallet THEN
    RETURN QUERY SELECT 'F'::text, ''::text, ''::text, ''::text, ''::text, ''::text;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscriptions
    WHERE organization_id = ANY(p_org_ids)
      AND status = 'ACTIVE'
      AND remaining_atoms > 0
      AND period_end > v_now
  ) OR EXISTS (
    SELECT 1 FROM public.wallet_grants
    WHERE organization_id = ANY(p_org_ids)
      AND remaining_atoms > 0
      AND (expires_at IS NULL OR expires_at > v_now)
  ) THEN
    RETURN QUERY SELECT 'F'::text, ''::text, ''::text, ''::text, ''::text, ''::text;
    RETURN;
  END IF;

  INSERT INTO public.usage_charges (
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation, status,
    input_tokens, output_tokens, customer_currency, customer_cost_atoms,
    cash_deducted_atoms, supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms,
    pricing_snapshot_id, spend_window_key, response_id, latency_ms, ttft_ms
  )
  SELECT
    v.id, v.request_id, coalesce(v.created_at::timestamptz, v_now), v.organization_id, v.api_key_id,
    v.model_id, v.channel_id, v.channel_key_id, v.operation, 'SETTLED',
    v.input_tokens, v.output_tokens, v.customer_currency, v.customer_cost_atoms,
    v.customer_cost_atoms, 'USD', v.supplier_cost_usd_atoms, v.supplier_cost_usd_atoms,
    v.pricing_snapshot_id, v.spend_window_key, v.response_id, v.latency_ms, v.ttft_ms
  FROM UNNEST(
    p_c_ids, p_c_req_ids, p_c_created_at, p_c_org_ids, p_c_key_ids,
    p_c_model_ids, p_c_channel_ids, p_c_channel_key_ids, p_c_ops,
    p_c_in_tok, p_c_out_tok, p_c_cust_ccy, p_c_cust_cost, p_c_sup_usd,
    p_c_snap_ids, p_c_spend_wk, p_c_resp_ids, p_c_lat_ms, p_c_ttft_ms
  ) AS v(
    id, request_id, created_at, organization_id, api_key_id,
    model_id, channel_id, channel_key_id, operation,
    input_tokens, output_tokens, customer_currency, customer_cost_atoms, supplier_cost_usd_atoms,
    pricing_snapshot_id, spend_window_key, response_id, latency_ms, ttft_ms
  )
  ON CONFLICT DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted <> p_expected THEN
    RAISE EXCEPTION 'SETTLE_FALLBACK' USING ERRCODE = 'P0001';
  END IF;

  IF v_key_count = 0 THEN
    RETURN QUERY
    WITH upd_w AS (
      UPDATE public.wallets AS w
      SET cash_atoms = w.cash_atoms - d.delta,
          balance_version = w.balance_version + 1,
          updated_at = v_now
      FROM UNNEST(p_org_ids, p_org_deltas) AS d(org_id, delta)
      WHERE w.organization_id = d.org_id
      RETURNING w.organization_id, w.currency, w.cash_atoms, w.balance_version
    ),
    ins_tx AS (
      INSERT INTO public.wallet_transactions (
        id, organization_id, idempotency_key, kind, currency,
        cash_delta_atoms, reference_type, reference_id,
        batch_count, batch_request_ids, balance_version
      )
      SELECT
        d.tx_id, d.org_id, 'ub:' || v_epoch_min || ':0', 'USAGE_BATCH', d.ccy,
        -d.delta, 'usage_batch', d.ref_id,
        d.cnt, string_to_array(d.req_ids, ','), w.balance_version
      FROM UNNEST(p_tx_ids, p_org_ids, p_org_ccy, p_org_deltas, p_tx_ref_ids, p_tx_counts, p_tx_req_ids)
        AS d(tx_id, org_id, ccy, delta, ref_id, cnt, req_ids)
      JOIN upd_w w ON w.organization_id = d.org_id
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
    )
    SELECT 'W'::text, w.organization_id::text, v_now_ms::text, w.currency::text,
           w.cash_atoms::text, w.balance_version::text
    FROM upd_w w;
  ELSE
    RETURN QUERY
    WITH upd_w AS (
      UPDATE public.wallets AS w
      SET cash_atoms = w.cash_atoms - d.delta,
          balance_version = w.balance_version + 1,
          updated_at = v_now
      FROM UNNEST(p_org_ids, p_org_deltas) AS d(org_id, delta)
      WHERE w.organization_id = d.org_id
      RETURNING w.organization_id, w.currency, w.cash_atoms, w.balance_version
    ),
    ins_tx AS (
      INSERT INTO public.wallet_transactions (
        id, organization_id, idempotency_key, kind, currency,
        cash_delta_atoms, reference_type, reference_id,
        batch_count, batch_request_ids, balance_version
      )
      SELECT
        d.tx_id, d.org_id, 'ub:' || v_epoch_min || ':0', 'USAGE_BATCH', d.ccy,
        -d.delta, 'usage_batch', d.ref_id,
        d.cnt, string_to_array(d.req_ids, ','), w.balance_version
      FROM UNNEST(p_tx_ids, p_org_ids, p_org_ccy, p_org_deltas, p_tx_ref_ids, p_tx_counts, p_tx_req_ids)
        AS d(tx_id, org_id, ccy, delta, ref_id, cnt, req_ids)
      JOIN upd_w w ON w.organization_id = d.org_id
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
    ),
    upd_key AS (
      INSERT INTO public.api_key_spend_buckets (api_key_id, window_key, currency, spent_atoms, spend_version)
      SELECT v.kid, v.wk, v.cur, v.del, 1
      FROM UNNEST(p_key_ids, p_key_windows, p_key_ccy, p_key_amounts) AS v(kid, wk, cur, del)
      ORDER BY v.kid, v.wk
      ON CONFLICT (api_key_id, window_key) DO UPDATE SET
        spent_atoms = public.api_key_spend_buckets.spent_atoms + EXCLUDED.spent_atoms,
        spend_version = public.api_key_spend_buckets.spend_version + 1,
        updated_at = v_now
      RETURNING api_key_id, window_key, currency, spent_atoms::text, spend_version::text
    )
    SELECT 'W'::text, w.organization_id::text, v_now_ms::text, w.currency::text,
           w.cash_atoms::text, w.balance_version::text
    FROM upd_w w
    UNION ALL
    SELECT 'K'::text, k.api_key_id::text, k.window_key, k.currency::text,
           k.spent_atoms, k.spend_version
    FROM upd_key k;
  END IF;
END;
$$;
