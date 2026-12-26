CREATE TABLE public.stored_responses (
  id UUID NOT NULL,
  organization_id UUID NOT NULL,
  api_key_id UUID,
  previous_id UUID,
  payload TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT stored_responses_pkey PRIMARY KEY (id),
  CONSTRAINT stored_responses_organization_id_fkey
    FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE,
  CONSTRAINT stored_responses_api_key_id_fkey
    FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE SET NULL,
  CONSTRAINT stored_responses_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX stored_responses_expires_idx ON public.stored_responses (expires_at);
CREATE INDEX stored_responses_organization_idx ON public.stored_responses (organization_id);
CREATE INDEX stored_responses_api_key_idx ON public.stored_responses (api_key_id);
