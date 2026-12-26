ALTER TABLE public.models
  ADD COLUMN kind TEXT DEFAULT 'model' NOT NULL,
  ADD CONSTRAINT models_kind_check CHECK (kind IN ('model', 'service'));

CREATE TABLE public.api_services (
  id UUID DEFAULT gen_random_uuid() NOT NULL,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  enabled BOOLEAN DEFAULT true NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT api_services_pkey PRIMARY KEY (id),
  CONSTRAINT api_services_slug_key UNIQUE (slug),
  CONSTRAINT api_services_slug_check CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,62}$')
);

CREATE TABLE public.api_service_channels (
  service_id UUID NOT NULL,
  channel_id UUID NOT NULL,
  priority INTEGER DEFAULT 100 NOT NULL,
  weight INTEGER DEFAULT 100 NOT NULL,
  CONSTRAINT api_service_channels_pkey PRIMARY KEY (service_id, channel_id),
  CONSTRAINT api_service_channels_service_id_fkey
    FOREIGN KEY (service_id) REFERENCES public.api_services(id) ON DELETE CASCADE,
  CONSTRAINT api_service_channels_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE,
  CONSTRAINT api_service_channels_weight_check CHECK (weight >= 0)
);

CREATE INDEX api_service_channels_channel_idx ON public.api_service_channels (channel_id);

CREATE TABLE public.api_service_endpoints (
  model_id UUID NOT NULL,
  service_id UUID NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  retry_safe BOOLEAN DEFAULT false NOT NULL,
  CONSTRAINT api_service_endpoints_pkey PRIMARY KEY (model_id),
  CONSTRAINT api_service_endpoints_model_id_fkey
    FOREIGN KEY (model_id) REFERENCES public.models(id) ON DELETE CASCADE,
  CONSTRAINT api_service_endpoints_service_id_fkey
    FOREIGN KEY (service_id) REFERENCES public.api_services(id) ON DELETE RESTRICT,
  CONSTRAINT api_service_endpoints_route_key UNIQUE (service_id, method, path),
  CONSTRAINT api_service_endpoints_method_check CHECK (
    method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')
  ),
  CONSTRAINT api_service_endpoints_path_check CHECK (path LIKE '/%')
);
