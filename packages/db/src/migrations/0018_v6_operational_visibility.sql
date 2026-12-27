ALTER TABLE public.inference_request_logs
  ADD COLUMN notices JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT inference_request_logs_notices_check CHECK (jsonb_typeof(notices) = 'array');

CREATE INDEX inference_request_logs_noticed_idx
  ON public.inference_request_logs (started_at DESC)
  WHERE notices <> '[]'::jsonb;

CREATE TABLE public.system_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service TEXT NOT NULL,
  code TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  message TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurrences BIGINT NOT NULL DEFAULT 1,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  CONSTRAINT system_events_source_key UNIQUE (service, code, subject),
  CONSTRAINT system_events_detail_check CHECK (jsonb_typeof(detail) = 'object'),
  CONSTRAINT system_events_occurrences_check CHECK (occurrences > 0)
);

CREATE INDEX system_events_last_seen_idx
  ON public.system_events (last_seen_at DESC, id DESC);
CREATE INDEX system_events_open_idx
  ON public.system_events (last_seen_at DESC)
  WHERE resolved_at IS NULL;
