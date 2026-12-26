CREATE TABLE public.conversations (
  id UUID NOT NULL,
  organization_id UUID NOT NULL,
  api_key_id UUID,
  metadata TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT conversations_pkey PRIMARY KEY (id),
  CONSTRAINT conversations_bytes_check CHECK (bytes >= 0),
  CONSTRAINT conversations_organization_id_fkey
    FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE,
  CONSTRAINT conversations_api_key_id_fkey
    FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE SET NULL
);

CREATE INDEX conversations_organization_idx ON public.conversations (organization_id);
CREATE INDEX conversations_api_key_idx ON public.conversations (api_key_id);

CREATE TABLE public.conversation_items (
  id UUID NOT NULL,
  conversation_id UUID NOT NULL,
  position BIGINT GENERATED ALWAYS AS IDENTITY,
  payload TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT conversation_items_pkey PRIMARY KEY (id),
  CONSTRAINT conversation_items_conversation_id_fkey
    FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX conversation_items_position_idx
  ON public.conversation_items (conversation_id, position);

ALTER TABLE public.stored_responses
  ADD COLUMN status TEXT DEFAULT 'completed' NOT NULL,
  ADD COLUMN background BOOLEAN DEFAULT false NOT NULL,
  ADD COLUMN retained BOOLEAN DEFAULT true NOT NULL,
  ADD COLUMN streamed BOOLEAN DEFAULT false NOT NULL,
  ADD COLUMN heartbeat_at TIMESTAMPTZ,
  ADD CONSTRAINT stored_responses_status_check CHECK (
    status IN ('queued', 'in_progress', 'completed', 'incomplete', 'failed', 'cancelled')
  );

CREATE TABLE public.stored_response_events (
  response_id UUID NOT NULL,
  first_sequence BIGINT NOT NULL,
  last_sequence BIGINT NOT NULL,
  payload TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT stored_response_events_pkey PRIMARY KEY (response_id, first_sequence),
  CONSTRAINT stored_response_events_response_id_fkey
    FOREIGN KEY (response_id) REFERENCES public.stored_responses(id) ON DELETE CASCADE,
  CONSTRAINT stored_response_events_sequence_check CHECK (last_sequence >= first_sequence)
);

CREATE INDEX stored_response_events_created_idx ON public.stored_response_events (created_at);

CREATE TABLE public.provider_files (
  organization_id UUID NOT NULL,
  file_id TEXT NOT NULL,
  container_id TEXT,
  api_key_id UUID,
  channel_id UUID NOT NULL,
  channel_key_id UUID NOT NULL,
  bytes BIGINT,
  mime TEXT,
  created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
  CONSTRAINT provider_files_pkey PRIMARY KEY (organization_id, file_id),
  CONSTRAINT provider_files_organization_id_fkey
    FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE,
  CONSTRAINT provider_files_api_key_id_fkey
    FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE SET NULL,
  CONSTRAINT provider_files_channel_id_fkey
    FOREIGN KEY (channel_id) REFERENCES public.channels(id) ON DELETE CASCADE,
  CONSTRAINT provider_files_channel_key_id_fkey
    FOREIGN KEY (channel_key_id) REFERENCES public.channel_keys(id) ON DELETE CASCADE
);

CREATE INDEX provider_files_api_key_idx ON public.provider_files (api_key_id);
CREATE UNIQUE INDEX provider_files_channel_key_file_idx
  ON public.provider_files (channel_key_id, file_id);
CREATE INDEX provider_files_channel_idx ON public.provider_files (channel_id);
