CREATE TABLE public.payment_refund_receipts (
  provider TEXT NOT NULL,
  external_refund_id TEXT NOT NULL,
  payment_order_id UUID NOT NULL REFERENCES public.payment_orders(id) ON DELETE RESTRICT,
  cumulative_fiat_cents INTEGER NOT NULL CHECK (cumulative_fiat_cents > 0),
  PRIMARY KEY (provider, external_refund_id)
);
