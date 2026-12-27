ALTER TABLE public.organizations
  ADD COLUMN overdraft_limit_atoms bigint,
  ADD CONSTRAINT organizations_overdraft_limit_check
    CHECK (overdraft_limit_atoms IS NULL OR overdraft_limit_atoms >= 0);

CREATE INDEX wallet_transactions_cash_received_idx
  ON public.wallet_transactions (organization_id)
  INCLUDE (kind, currency, cash_delta_atoms, created_at)
  WHERE kind IN ('TOPUP', 'ADMIN_ADJUST', 'REFUND', 'CHARGEBACK');
