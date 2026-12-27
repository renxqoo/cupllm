CREATE TABLE public.auth_fallback_states (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL DEFAULT 0,
  payload JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT auth_fallback_states_attempts_check CHECK (attempts >= 0)
);

CREATE INDEX auth_fallback_states_expires_at_idx
  ON public.auth_fallback_states (expires_at);
