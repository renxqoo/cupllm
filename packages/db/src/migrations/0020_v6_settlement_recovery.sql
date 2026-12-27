CREATE TABLE public.pending_settlements (
  request_id UUID PRIMARY KEY,
  organization_id UUID NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('stream', 'final', 'claimed', 'refused')),
  recover_after_ms BIGINT NOT NULL
);

CREATE INDEX pending_settlements_org_idx ON public.pending_settlements (organization_id);

CREATE INDEX pending_settlements_due_idx
  ON public.pending_settlements (recover_after_ms, request_id);

ALTER TABLE public.payment_refunds ADD COLUMN request_key TEXT;

WITH original AS (
  SELECT DISTINCT ON (r.id) r.id,
    CASE WHEN t.kind = 'SUBSCRIPTION_EXPIRE' THEN left(k.raw_key, -4) ELSE k.raw_key END AS request_key
  FROM public.payment_refunds r
  JOIN public.wallet_transactions t ON t.reference_type = 'payment_refund' AND t.reference_id = r.id::text
  CROSS JOIN LATERAL (
    SELECT substr(t.idempotency_key, length('payment_refund:' || r.provider || ':') + 1) AS raw_key
  ) k
  WHERE starts_with(t.idempotency_key, 'payment_refund:' || r.provider || ':')
  ORDER BY r.id, t.kind = 'SUBSCRIPTION_EXPIRE', t.id
)
UPDATE public.payment_refunds r SET request_key = original.request_key
FROM original WHERE original.id = r.id;

ALTER TABLE public.payment_refunds ADD CONSTRAINT payment_refunds_provider_request_uidx
  UNIQUE (provider, request_key);
