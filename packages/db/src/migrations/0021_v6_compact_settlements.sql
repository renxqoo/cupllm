ALTER TABLE public.pending_settlements ADD COLUMN charge_id TEXT;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.pending_settlements
    WHERE (payload::json #>> '{item,requestId}')::uuid IS DISTINCT FROM request_id
       OR (payload::json #>> '{item,organizationId}')::uuid IS DISTINCT FROM organization_id
  ) THEN
    RAISE EXCEPTION 'Pending settlement identity mismatch';
  END IF;
END
$$;

WITH pending AS (
  SELECT request_id, payload::json -> 'item' AS item FROM public.pending_settlements
)
UPDATE public.pending_settlements p
SET charge_id = pending.item ->> 'id',
    payload = json_build_array(
      pending.item -> 'createdAt',
      pending.item -> 'apiKeyId',
      pending.item -> 'modelId',
      pending.item -> 'channelId',
      pending.item -> 'channelKeyId',
      pending.item -> 'operation',
      pending.item -> 'status',
      pending.item -> 'customerCurrency',
      pending.item -> 'supplierCurrency',
      pending.item -> 'fxRateSnapshot',
      pending.item -> 'memberUserId',
      pending.item -> 'spendWindowKey',
      pending.item -> 'responseId',
      pending.item -> 'ttftMs',
      pending.item -> 'pricingSnapshot',
      pending.item -> 'inputTokens',
      pending.item -> 'outputTokens',
      pending.item -> 'cacheReadTokens',
      pending.item -> 'cacheWrite5mTokens',
      pending.item -> 'cacheWrite1hTokens',
      pending.item -> 'reasoningTokens',
      pending.item -> 'mediaUnits',
      pending.item -> 'customerCostAtoms',
      pending.item -> 'supplierCostAtoms',
      pending.item -> 'supplierCostUsdAtoms',
      pending.item -> 'subsidyAtoms',
      pending.item -> 'latencyMs',
      pending.item -> 'errorCode'
    )::text
FROM pending WHERE p.request_id = pending.request_id;

DROP INDEX public.pending_settlements_due_idx;

CREATE INDEX pending_settlements_due_idx ON public.pending_settlements USING brin (recover_after_ms)
  WITH (pages_per_range = 16, autosummarize = on);

ALTER TABLE public.pending_settlements
  SET (fillfactor = 75, autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 200);
