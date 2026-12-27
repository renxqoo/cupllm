ALTER TABLE public.payment_refunds
  ADD COLUMN dispatch_payload JSONB,
  ADD COLUMN dispatch_started_at TIMESTAMPTZ,
  ADD CONSTRAINT payment_refunds_dispatch_check CHECK (
    dispatch_payload IS NULL OR (status = 'PENDING' AND jsonb_typeof(dispatch_payload) = 'object')
  );

CREATE TABLE public.system_event_receipts (
  id UUID PRIMARY KEY,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX system_event_receipts_recorded_idx
  ON public.system_event_receipts (recorded_at);
