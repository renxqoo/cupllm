SELECT pg_advisory_xact_lock(88421011);

ALTER TABLE public.usage_charges
  ADD COLUMN cache_write_12h_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_12h_tokens >= 0);

ALTER TABLE public.usage_daily_rollups
  ADD COLUMN cache_write_5m_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_5m_tokens >= 0),
  ADD COLUMN cache_write_1h_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_1h_tokens >= 0),
  ADD COLUMN cache_write_12h_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_12h_tokens >= 0);

CREATE FUNCTION pg_temp.verified_cache_12h(usage jsonb, standard text, hourly text)
RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN coalesce(hourly, '0') = '0'
    AND standard ~ '^[0-9]{1,19}$'
    AND usage ->> 'cache_write_tokens' = standard
    AND usage ->> 'cache_write_12h_tokens' ~ '^[0-9]{1,19}$'
    AND NOT (usage ?| ARRAY['cache_write_5m_tokens', 'cache_write_1h_tokens'])
  THEN CASE WHEN (usage ->> 'cache_write_12h_tokens')::numeric <= standard::numeric
    THEN (usage ->> 'cache_write_12h_tokens')::numeric END END
$$;

WITH evidence AS (
  SELECT c.id, c.created_at,
         pg_temp.verified_cache_12h(coalesce(p.snapshot, c.pricing_snapshot) -> 'usage',
           c.cache_write_5m_tokens::text, c.cache_write_1h_tokens::text) AS extended
  FROM public.usage_charges c
  LEFT JOIN public.pricing_snapshots p ON p.id = c.pricing_snapshot_id
  WHERE c.cache_write_5m_tokens > 0 AND c.cache_write_1h_tokens = 0
)
UPDATE public.usage_charges c
SET cache_write_5m_tokens = c.cache_write_5m_tokens - e.extended::bigint,
    cache_write_12h_tokens = e.extended::bigint
FROM evidence e
WHERE c.id = e.id AND c.created_at = e.created_at AND e.extended > 0;

WITH pending AS (
  SELECT request_id, payload::jsonb AS data FROM public.pending_settlements
), verified AS (
  SELECT request_id, data,
    pg_temp.verified_cache_12h(data #> '{14,usage}', data ->> 18, data ->> 19) AS extended
  FROM pending WHERE jsonb_array_length(data) = 28
)
UPDATE public.pending_settlements p
SET payload = CASE WHEN v.extended IS NULL THEN v.data || '[null]'::jsonb
  ELSE jsonb_set(v.data, '{18}', to_jsonb(((v.data ->> 18)::numeric - v.extended)::text))
       || jsonb_build_array(v.extended::text) END::text
FROM verified v WHERE v.request_id = p.request_id;

DROP FUNCTION pg_temp.verified_cache_12h(jsonb, text, text);

WITH totals AS (
  SELECT (created_at AT TIME ZONE 'UTC')::date AS day, organization_id,
         coalesce(api_key_id, '00000000-0000-0000-0000-000000000000'::uuid) AS api_key_id,
         model_id, coalesce(channel_id, '00000000-0000-0000-0000-000000000000'::uuid) AS channel_id,
         sum(cache_write_5m_tokens) AS standard, sum(cache_write_1h_tokens) AS hourly,
         sum(cache_write_12h_tokens) AS extended
  FROM public.usage_charges
  WHERE (public.xid8_to_int8(commit_xid), id) <= (
    SELECT (value ->> 'last_commit_xid')::bigint, (value ->> 'last_id')::uuid
    FROM public.platform_settings WHERE key = 'usage_rollup_watermark'
  ) AND (cache_write_5m_tokens > 0 OR cache_write_1h_tokens > 0 OR cache_write_12h_tokens > 0)
  GROUP BY 1, 2, 3, 4, 5
)
UPDATE public.usage_daily_rollups r
SET cache_write_5m_tokens = t.standard, cache_write_1h_tokens = t.hourly, cache_write_12h_tokens = t.extended
FROM totals t
WHERE (r.day, r.organization_id, r.api_key_id, r.model_id, r.channel_id)
    = (t.day, t.organization_id, t.api_key_id, t.model_id, t.channel_id);

CREATE OR REPLACE FUNCTION public.drop_archived_usage_charges_month(
  p_month date,
  p_expected_database text,
  p_exported_at timestamp with time zone,
  p_manifest_sha256 text,
  p_currency_aggregates jsonb
) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'pg_catalog', 'pg_temp'
  AS $$
DECLARE
  v_cur_month date := date_trunc('month', clock_timestamp() AT TIME ZONE 'UTC')::date;
  v_next_month_date date;
  v_part text;
  v_part_oid regclass;
  v_month_end timestamptz;
  v_grace_cutoff timestamptz;
  v_bad_expected boolean := false;
  v_agg_mismatch boolean := false;
  v_rollup_drift boolean := false;
  v_live_aggregates jsonb := '[]'::jsonb;
  v_total_rows bigint := 0;
BEGIN
  IF p_month IS NULL OR p_month <> date_trunc('month', p_month::timestamp)::date THEN
    RAISE EXCEPTION 'Archive drop requires the first day of a UTC month'
      USING ERRCODE = 'P0422';
  END IF;

  IF p_month >= v_cur_month THEN
    RAISE EXCEPTION 'Only strictly past UTC months may be dropped from usage_charges'
      USING ERRCODE = 'P0422';
  END IF;

  v_next_month_date := (p_month + INTERVAL '1 month')::date;
  v_month_end := v_next_month_date::timestamp AT TIME ZONE 'UTC';
  v_grace_cutoff := v_month_end + INTERVAL '60 seconds';

  IF clock_timestamp() < v_grace_cutoff THEN
    RAISE EXCEPTION 'UTC month % is still within the 60-second post-close settlement grace window',
      to_char(p_month, 'YYYY-MM')
      USING ERRCODE = 'P0422';
  END IF;

  IF p_expected_database IS NULL OR p_expected_database <> current_database() THEN
    RAISE EXCEPTION 'Archive manifest database % does not match current database %',
      p_expected_database, current_database()
      USING ERRCODE = 'P0409';
  END IF;

  IF p_exported_at IS NULL OR p_exported_at < v_month_end OR p_exported_at < v_grace_cutoff THEN
    RAISE EXCEPTION 'Archive manifest was exported before the UTC month closed cleanly'
      USING ERRCODE = 'P0422';
  END IF;

  IF p_manifest_sha256 IS NULL
    OR char_length(p_manifest_sha256) <> 64
    OR ltrim(p_manifest_sha256, '0123456789abcdef') <> ''
  THEN
    RAISE EXCEPTION 'Invalid archive manifest SHA-256 digest'
      USING ERRCODE = 'P0422';
  END IF;

  IF p_currency_aggregates IS NULL OR jsonb_typeof(p_currency_aggregates) <> 'array' THEN
    RAISE EXCEPTION 'Archive drop requires a JSON array of per-currency aggregates'
      USING ERRCODE = 'P0422';
  END IF;

  SELECT (
    EXISTS (
      SELECT 1
      FROM jsonb_to_recordset(p_currency_aggregates) AS x(currency text)
      WHERE x.currency IS NULL
         OR NOT EXISTS (SELECT 1 FROM public.currencies c WHERE c.code = x.currency)
    )
    OR (
      SELECT count(*) <> count(DISTINCT x.currency)
      FROM jsonb_to_recordset(p_currency_aggregates) AS x(currency text)
    )
  ) INTO v_bad_expected;
  IF v_bad_expected THEN
    RAISE EXCEPTION 'Invalid or duplicate currencies in archive aggregates'
      USING ERRCODE = 'P0422';
  END IF;

  PERFORM pg_advisory_xact_lock(88421009);
  LOCK TABLE public.usage_charges IN ACCESS EXCLUSIVE MODE;

  v_part := 'usage_charges_' || to_char(p_month, 'YYYYMM');
  v_part_oid := to_regclass('public.' || v_part);
  IF v_part_oid IS NULL OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_inherits
    WHERE inhrelid = v_part_oid
      AND inhparent = 'public.usage_charges'::regclass
  ) THEN
    RETURN jsonb_build_object(
      'dropped', false,
      'partition', v_part,
      'month', to_char(p_month, 'YYYY-MM'),
      'reason', 'partition_not_attached'
    );
  END IF;

  EXECUTE format(
    'WITH live_agg AS (
       SELECT
         customer_currency AS currency,
         count(*)::bigint AS charge_rows,
         coalesce(sum(customer_cost_atoms), 0)::bigint AS total_customer_cost_atoms,
         coalesce(sum(sub_deducted_atoms), 0)::bigint AS total_sub_deducted_atoms,
         coalesce(sum(grant_deducted_atoms), 0)::bigint AS total_grant_deducted_atoms,
         coalesce(sum(cash_deducted_atoms), 0)::bigint AS total_cash_deducted_atoms,
         coalesce(sum(refunded_atoms), 0)::bigint AS total_refunded_atoms,
         coalesce(sum(supplier_cost_usd_atoms), 0)::bigint AS total_supplier_cost_usd_atoms
       FROM public.%I
       GROUP BY customer_currency
     ), expected_agg AS (
       SELECT
         x.currency,
         x.charge_rows,
         x.total_customer_cost_atoms,
         x.total_sub_deducted_atoms,
         x.total_grant_deducted_atoms,
         x.total_cash_deducted_atoms,
         x.total_refunded_atoms,
         x.total_supplier_cost_usd_atoms
       FROM jsonb_to_recordset($1) AS x(
         currency text,
         charge_rows bigint,
         total_customer_cost_atoms bigint,
         total_sub_deducted_atoms bigint,
         total_grant_deducted_atoms bigint,
         total_cash_deducted_atoms bigint,
         total_refunded_atoms bigint,
         total_supplier_cost_usd_atoms bigint
       )
     )
     SELECT
       EXISTS (
         SELECT 1
         FROM live_agg l
         FULL OUTER JOIN expected_agg e ON l.currency = e.currency
         WHERE l.currency IS NULL
            OR e.currency IS NULL
            OR l.charge_rows IS DISTINCT FROM e.charge_rows
            OR l.total_customer_cost_atoms IS DISTINCT FROM e.total_customer_cost_atoms
            OR l.total_sub_deducted_atoms IS DISTINCT FROM e.total_sub_deducted_atoms
            OR l.total_grant_deducted_atoms IS DISTINCT FROM e.total_grant_deducted_atoms
            OR l.total_cash_deducted_atoms IS DISTINCT FROM e.total_cash_deducted_atoms
            OR l.total_refunded_atoms IS DISTINCT FROM e.total_refunded_atoms
            OR l.total_supplier_cost_usd_atoms IS DISTINCT FROM e.total_supplier_cost_usd_atoms
       ),
       coalesce(
         (
           SELECT jsonb_agg(
             jsonb_build_object(
               ''currency'', l.currency,
               ''charge_rows'', l.charge_rows,
               ''total_customer_cost_atoms'', l.total_customer_cost_atoms::text,
               ''total_sub_deducted_atoms'', l.total_sub_deducted_atoms::text,
               ''total_grant_deducted_atoms'', l.total_grant_deducted_atoms::text,
               ''total_cash_deducted_atoms'', l.total_cash_deducted_atoms::text,
               ''total_refunded_atoms'', l.total_refunded_atoms::text,
               ''total_supplier_cost_usd_atoms'', l.total_supplier_cost_usd_atoms::text
             )
             ORDER BY l.currency
           )
           FROM live_agg l
         ),
         ''[]''::jsonb
       ),
       coalesce((SELECT sum(l.charge_rows)::bigint FROM live_agg l), 0)',
    v_part
  ) INTO v_agg_mismatch, v_live_aggregates, v_total_rows USING p_currency_aggregates;

  IF v_agg_mismatch THEN
    RAISE EXCEPTION 'Archive manifest aggregates do not match live partition %', v_part
      USING ERRCODE = 'P0409';
  END IF;

  EXECUTE format(
    'WITH live_rollup AS (
       SELECT
         (created_at AT TIME ZONE ''UTC'')::date AS day,
         organization_id,
         coalesce(api_key_id, ''00000000-0000-0000-0000-000000000000''::uuid) AS api_key_id,
         model_id,
         coalesce(channel_id, ''00000000-0000-0000-0000-000000000000''::uuid) AS channel_id,
         customer_currency,
         count(*)::bigint AS request_count,
         count(*) FILTER (WHERE status = ''ERROR'')::bigint AS error_count,
         coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
         coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
         coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens,
         coalesce(sum(cache_write_5m_tokens), 0)::bigint AS cache_write_5m_tokens,
         coalesce(sum(cache_write_1h_tokens), 0)::bigint AS cache_write_1h_tokens,
         coalesce(sum(cache_write_12h_tokens), 0)::bigint AS cache_write_12h_tokens,
         coalesce(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens,
         coalesce(sum(customer_cost_atoms), 0)::bigint AS customer_cost_atoms,
         coalesce(sum(refunded_atoms), 0)::bigint AS refunded_atoms,
         coalesce(sum(supplier_cost_usd_atoms), 0)::bigint AS supplier_cost_usd_atoms,
         coalesce(sum(subsidy_atoms), 0)::bigint AS subsidy_atoms
       FROM public.%I
       GROUP BY 1, 2, 3, 4, 5, 6
     ), stored_rollup AS (
       SELECT
         day,
         organization_id,
         api_key_id,
         model_id,
         channel_id,
         customer_currency,
         request_count,
         error_count,
         input_tokens,
         output_tokens,
         cache_read_tokens,
         cache_write_5m_tokens,
         cache_write_1h_tokens,
         cache_write_12h_tokens,
         reasoning_tokens,
         customer_cost_atoms,
         refunded_atoms,
         supplier_cost_usd_atoms,
         subsidy_atoms
       FROM public.usage_daily_rollups
       WHERE day >= $1 AND day < $2
     )
     SELECT EXISTS (
       SELECT 1
       FROM live_rollup l
       FULL OUTER JOIN stored_rollup s
         ON l.day = s.day
        AND l.organization_id = s.organization_id
        AND l.api_key_id = s.api_key_id
        AND l.model_id = s.model_id
        AND l.channel_id = s.channel_id
        AND l.customer_currency = s.customer_currency
       WHERE l.day IS NULL
          OR s.day IS NULL
          OR l.request_count <> s.request_count
          OR l.error_count <> s.error_count
          OR l.input_tokens <> s.input_tokens
          OR l.output_tokens <> s.output_tokens
          OR l.cache_read_tokens <> s.cache_read_tokens
          OR l.cache_write_5m_tokens <> s.cache_write_5m_tokens
          OR l.cache_write_1h_tokens <> s.cache_write_1h_tokens
          OR l.cache_write_12h_tokens <> s.cache_write_12h_tokens
          OR l.reasoning_tokens <> s.reasoning_tokens
          OR l.customer_cost_atoms <> s.customer_cost_atoms
          OR l.refunded_atoms <> s.refunded_atoms
          OR l.supplier_cost_usd_atoms <> s.supplier_cost_usd_atoms
          OR l.subsidy_atoms <> s.subsidy_atoms
     )',
    v_part
  ) INTO v_rollup_drift USING p_month, v_next_month_date;

  IF v_rollup_drift THEN
    RAISE EXCEPTION 'Cannot drop % while usage_daily_rollups has drift against live partition', v_part
      USING ERRCODE = 'P0409';
  END IF;

  EXECUTE format('ALTER TABLE public.usage_charges DETACH PARTITION public.%I', v_part);
  EXECUTE format('DROP TABLE public.%I', v_part);

  IF jsonb_array_length(v_live_aggregates) = 0 THEN
    INSERT INTO public.usage_charges_archived_months (
      month_start, currency, month_end, charge_rows,
      total_customer_cost_atoms, total_sub_deducted_atoms, total_grant_deducted_atoms,
      total_cash_deducted_atoms, total_refunded_atoms, total_supplier_cost_usd_atoms,
      manifest_sha256
    ) VALUES (
      p_month, 'USD', v_month_end, 0, 0, 0, 0, 0, 0, 0, p_manifest_sha256
    );
  ELSE
    INSERT INTO public.usage_charges_archived_months (
      month_start, currency, month_end, charge_rows,
      total_customer_cost_atoms, total_sub_deducted_atoms, total_grant_deducted_atoms,
      total_cash_deducted_atoms, total_refunded_atoms, total_supplier_cost_usd_atoms,
      manifest_sha256
    )
    SELECT
      p_month, x.currency, v_month_end, x.charge_rows,
      x.total_customer_cost_atoms, x.total_sub_deducted_atoms, x.total_grant_deducted_atoms,
      x.total_cash_deducted_atoms, x.total_refunded_atoms, x.total_supplier_cost_usd_atoms,
      p_manifest_sha256
    FROM jsonb_to_recordset(v_live_aggregates) AS x(
      currency text,
      charge_rows bigint,
      total_customer_cost_atoms bigint,
      total_sub_deducted_atoms bigint,
      total_grant_deducted_atoms bigint,
      total_cash_deducted_atoms bigint,
      total_refunded_atoms bigint,
      total_supplier_cost_usd_atoms bigint
    );
  END IF;

  RETURN jsonb_build_object(
    'dropped', true,
    'partition', v_part,
    'month', to_char(p_month, 'YYYY-MM'),
    'charge_rows', v_total_rows,
    'currencies', v_live_aggregates
  );
END;
$$;
