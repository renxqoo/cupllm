# Providers & Smart Routing

CupLLM ships with **33 built-in pure-TypeScript provider presets**, multi-key channel pools with isolated 429 cooldowns, 4 routing strategies, 4-layer organization routing preferences, OpenRouter-compatible per-request routing extensions, pre-first-byte lossless failover, PII guard, moderation webhooks, and community price catalog synchronization.

---

## 33 Built-In Provider Presets

Defined declaratively in `packages/providers/src/presets/` with zero hardcoded vendor `switch` statements in `@gateway/ai`:

### Global Frontier

| Preset Key  | Display Name  | Auth Scheme                 | Default Base URL                            |
| ----------- | ------------- | --------------------------- | ------------------------------------------- |
| `openai`    | OpenAI        | `bearer`                    | `https://api.openai.com`                    |
| `anthropic` | Anthropic     | `header` (`x-api-key`)      | `https://api.anthropic.com`                 |
| `gemini`    | Google Gemini | `header` (`x-goog-api-key`) | `https://generativelanguage.googleapis.com` |
| `xai`       | xAI (Grok)    | `bearer`                    | `https://api.x.ai`                          |
| `mistral`   | Mistral AI    | `bearer`                    | `https://api.mistral.ai`                    |

### Cloud Enterprise

| Preset Key         | Display Name           | Auth Scheme        | Default Base URL                                  |
| ------------------ | ---------------------- | ------------------ | ------------------------------------------------- |
| `azure`            | Azure OpenAI           | `azure_key`        | `https://resource.openai.azure.com`               |
| `bedrock`          | AWS Bedrock            | `aws_sigv4`        | `https://bedrock-runtime.us-east-1.amazonaws.com` |
| `vertex`           | Google Vertex AI       | `gcp_vertex_oauth` | `https://us-central1-aiplatform.googleapis.com`   |
| `vertex_anthropic` | Anthropic on Vertex AI | `gcp_vertex_oauth` | `https://aiplatform.googleapis.com`               |

- **`azure`**: Chat, completions, and embeddings use deployment paths. Responses, images, and audio use the `/openai/v1` paths with `api-version=preview`, and the upstream model name must be the deployment name.
- **`bedrock`**: Claude models only.
- **`vertex_anthropic`**: set the base URL to `https://aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/anthropic`, using the regional host for a regional location.

### China Frontier

| Preset Key           | Display Name             | Auth Scheme | Default Base URL                     |
| -------------------- | ------------------------ | ----------- | ------------------------------------ |
| `deepseek`           | DeepSeek                 | `bearer`    | `https://api.deepseek.com`           |
| `deepseek_anthropic` | DeepSeek (Anthropic)     | `bearer`    | `https://api.deepseek.com/anthropic` |
| `qwen`               | Alibaba DashScope (Qwen) | `bearer`    | `https://dashscope.aliyuncs.com`     |
| `zhipu`              | Zhipu AI (GLM)           | `bearer`    | `https://open.bigmodel.cn`           |
| `moonshot`           | Moonshot AI (Kimi)       | `bearer`    | `https://api.moonshot.cn`            |
| `minimax`            | MiniMax                  | `bearer`    | `https://api.minimax.chat`           |
| `volcengine`         | Volcengine Ark (Doubao)  | `bearer`    | `https://ark.cn-beijing.volces.com`  |
| `siliconflow`        | SiliconFlow              | `bearer`    | `https://api.siliconflow.cn`         |
| `baichuan`           | Baichuan AI              | `bearer`    | `https://api.baichuan-ai.com`        |
| `stepfun`            | StepFun                  | `bearer`    | `https://api.stepfun.com`            |

### Inference Clouds

| Preset Key    | Display Name                     | Auth Scheme | Default Base URL                   |
| ------------- | -------------------------------- | ----------- | ---------------------------------- |
| `openrouter`  | OpenRouter                       | `bearer`    | `https://openrouter.ai`            |
| `groq`        | Groq Cloud                       | `bearer`    | `https://api.groq.com`             |
| `together`    | Together AI                      | `bearer`    | `https://api.together.xyz`         |
| `fireworks`   | Fireworks AI                     | `bearer`    | `https://api.fireworks.ai`         |
| `cohere`      | Cohere                           | `bearer`    | `https://api.cohere.com`           |
| `perplexity`  | Perplexity                       | `bearer`    | `https://api.perplexity.ai`        |
| `cerebras`    | Cerebras                         | `bearer`    | `https://api.cerebras.ai`          |
| `sambanova`   | SambaNova Cloud                  | `bearer`    | `https://api.sambanova.ai`         |
| `novita`      | Novita AI                        | `bearer`    | `https://api.novita.ai`            |
| `nvidia`      | NVIDIA NIM                       | `bearer`    | `https://integrate.api.nvidia.com` |
| `huggingface` | Hugging Face Inference Providers | `bearer`    | `https://router.huggingface.co`    |

The [NVIDIA NIM hosted endpoint](https://docs.api.nvidia.com/nim/reference/minimaxai-minimax-m3-1-flash-infer) and [Hugging Face router](https://huggingface.co/docs/inference-providers/tasks/chat-completion) presets target Chat Completions. Set the route's upstream model to the exact provider model ID, including any Hugging Face routing suffix. Use an NVIDIA API key or a Hugging Face token with Inference Providers permission. For streaming, both presets request usage over SSE. Confirm the selected model supports these options.

### Generic & Self-Hosted

| Preset Key          | Display Name      | Auth Scheme | Default Base URL         |
| ------------------- | ----------------- | ----------- | ------------------------ |
| `ollama`            | Ollama (Local)    | `bearer`    | `http://127.0.0.1:11434` |
| `openai_compatible` | OpenAI Compatible | `bearer`    | `https://api.openai.com` |
| `http_api`          | HTTP API          | `bearer`    | none, set `base_url`     |

`http_api` serves [API services](./api-services.md), not models.

> **Private / Local Upstreams**: To connect to self-hosted Ollama or vLLM on a private network without disabling global SSRF protection, add the upstream's subnet to `PRIVATE_UPSTREAM_CIDRS` instead of setting `ALLOW_PRIVATE_UPSTREAM=true`.

> **Gemini embeddings**: The `gemini` preset covers text generation. For `/v1/embeddings`, add an `openai_compatible` channel and set the embeddings path to Google's OpenAI-compatible endpoint (`/v1beta/openai/embeddings`).

### Contributing a preset

1. Check the provider's API documentation for the base URL, endpoint paths, authentication, streaming format and usage fields. Add the declaration to the matching category in `packages/providers/src/presets/`. Keep vendor names in the preset layer.
2. Update the admin fallback list in `apps/front-admin/src/lib/provider-presets.ts` and the provider tables here. The console exposes the registry at `GET /admin/v1/providers/presets`.
3. Add the key to the expected catalog and test the outgoing request through `prepareUpstreamRequest` for streaming, non-streaming and a custom base URL. Run `bun test packages/providers/src/__test__/presets.test.ts tests/unit/admin-api-coverage.test.ts`. These checks use local fixtures and require no provider credentials.

### Tool Formats and Reasoning History

Two settings on a preset, channel, or route describe upstreams that accept less than their protocol allows:

- `function_tools_only`: the Chat upstream accepts only `tools` with functions. Custom tools and the legacy `functions` fields are then converted, although both sides speak Chat. The `deepseek` preset sets it, because DeepSeek refuses custom tools and ignores `functions` without an error.
- `backfill_missing_reasoning_on_tool_turns`: the upstream refuses a tool call in the history that has no reasoning. An empty reasoning field or block is added. Both DeepSeek presets set it.

Use `deepseek_anthropic`, not `anthropic`, for DeepSeek's Anthropic endpoint. The `anthropic` preset removes unsigned reasoning, which DeepSeek requires.

### PDF Input

PDFs are converted to another protocol only when the model profile declares support in `input_documents`, for example `{ "chat": ["data"], "responses": ["data", "url"] }`. `data` means inline base64 and `url` means a link the provider fetches itself. The `openai`, `anthropic`, `gemini`, `azure` (Responses), `bedrock`, `vertex`, and `vertex_anthropic` presets declare it. For other providers, or to turn it off for one model with an empty list, set `model_profile.input_documents` on the channel or route.

### Video Input

Videos are converted between Chat and Gemini only when the model profile declares support in `input_videos`, for example `{ "gemini": ["data", "url"] }`. The Gemini model profiles declare it. For a Chat upstream that accepts `video_url`, set `model_profile.input_videos` to `{ "chat": ["data", "url"] }` on the channel or route.

### Audio Input

Chat `input_audio` is converted only when the model profile lists the format in `input_audio_formats`. The `gemini` and `vertex` presets declare `wav` and `mp3`. For other targets, set `model_profile.input_audio_formats` on the channel or route.

---

## Multi-Key Channel Pools & Cooldowns

Each channel can hold multiple upstream credentials in `public.channel_keys` (encrypted with `ENCRYPTION_KEYS`).

- **Per-Key 429 Cooldown Isolation**: When an individual key receives HTTP `429` or repeated transient errors, only that key enters cooldown (`cooldown_until` persisted asynchronously to PostgreSQL) while sibling keys in the same channel continue serving traffic.
- **One Key per Conversation**: Requests with cache markers or earlier answers keep using the same healthy key of a channel, because most providers cache per account. Other requests rotate by weight. The conversation moves to another key while its key cools down, then returns. Turn this off with the `session_key_affinity_enabled` platform setting.
- A 429 uses a positive `Retry-After` or provider rule clamped to 1–300 seconds. Otherwise cooldown starts at 30 seconds and doubles up to 300. Authentication and upstream quota errors (including 401, 402 and 403) cool the key for 300 seconds. A second consecutive transient failure within five minutes starts a 15-second cooldown, doubling up to 120 seconds. A completed successful answer clears failure state. A stream cut short by the provider counts as a failure even after it sent output. An answer in a format the Gateway cannot read is retried but does not penalize the key or channel. Cancellation, billing failures and local policy blocks do not penalize a key.
- The Gateway keeps recent channel performance locally (32 outcomes and smoothed latency/throughput), writes key cooldowns, consecutive failures and last error codes asynchronously to `channel_keys`, and records attempt duration, status, error and retry reason in request logs according to the logging mode. Probes are a separate source of health events.
- **Health Probes & Soft Budget Protection**: `apps/worker` periodically probes channels (`WORKER_CHANNEL_HEALTH_MS`), inspects upstream balances where supported, records `channel_health_events`, and automatically disables channels that exceed their configured soft budget.
- **Runtime Overrides**: Operators can temporarily pin a channel's `forced_status` (`DISABLED`, `DRAINING`, etc.), `priority_override`, or `weight_override` with an optional expiry (`channel_runtime_overrides`) without editing base routes.

---

## Routing Strategies

Configured globally via `DEFAULT_ROUTING_STRATEGY`, at the organization level via `org_routing_preferences`, or per-request via suffixes and `provider.sort`:

| Strategy     | Behavior                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `priority`   | Highest effective priority first, then routes that natively speak the client protocol, then weight (default)                                             |
| `cost`       | Lowest real-time supplier cost in USD atoms (computed via `CompiledRatingPlan` × channel `cost_multiplier_bps`). Channels with an unknown cost come last |
| `latency`    | Lowest observed EWMA Time-To-First-Token (`ewmaTtftMs`)                                                                                                  |
| `throughput` | Highest observed EWMA tokens-per-second (`ewmaTps`)                                                                                                      |

### Precedence Order

1. Explicit per-request `provider.sort`
2. Per-request model suffix (`:floor` → `cost`, `:nitro` → `throughput`)
3. Organization routing preference (`org_routing_preferences.default_provider_sort`)
4. Gateway default (`DEFAULT_ROUTING_STRATEGY`)

---

## OpenRouter-Compatible Request Extensions

Implemented in `apps/gateway/src/routing-policy.ts` and stripped from outbound provider bodies before dispatch:

### Model Suffixes

| Suffix      | Effect                                                                      |
| ----------- | --------------------------------------------------------------------------- |
| `:floor`    | Selects `cost` routing strategy for the base model                          |
| `:nitro`    | Selects `throughput` routing strategy for the base model                    |
| `:thinking` | Injects protocol-appropriate default reasoning/thinking fields for the call |

### Request Body Routing Fields

- **`models`** (`string[]`, up to 10 entries): Ordered fallback models tried when the primary model has no eligible/healthy candidate (unless `provider.allow_fallbacks: false`).
- **`provider.order`** (`string[]`): Preferred provider order, matched case-insensitively against channel name, channel ID, `provider_preset` key, or route tags.
- **`provider.only`** (`string[]`): Restrict routing strictly to matching channels (intersected with org-level `allowed_providers` if both are set).
- **`provider.ignore`** (`string[]`): Exclude matching channels (merged with org-level `ignored_providers`).
- **`provider.sort`**: `"price"` / `"cost"`, `"latency"`, `"throughput"`, or `"priority"` (also accepts `{ "by": "..." }`).
- **`provider.zdr`** (`boolean`): When `true`, only routes marked Zero Data Retention (`zdr: true`) are eligible.
- **`provider.data_collection`**: `"allow"` or `"deny"` — filters routes by data-collection policy.
- **`provider.allow_fallbacks`** (`boolean`): When `false`, disables fallback models and rejects routes outside `provider.order`.

---

## Lossless Failover & Fallback Subsidy

- **Pre-First-Byte Failover**: On network errors, timeouts, `429`, or `5xx` **before the upstream produced any content**, CupLLM switches to the next eligible key or channel seamlessly without returning an error or double-charging.
- **Protocol Fit**: Among routes that tie on the chosen strategy and on priority, a route that speaks the client's protocol natively is ranked ahead of one that needs conversion, regardless of weight. Raise a converting route's priority to override this.
- **Attempt Limit**: A request is sent upstream at most `retry_policy.max_attempts` times (1–10, default `3`). Every attempt that reached an upstream counts, whatever its error, including `429` and `401`. Raise the limit on routes whose channel pool needs more failover steps. API services always use the default.
- **Conversion Fallback**: When a request cannot be prepared for a route (`conversion_loss`, `unsupported_capability`, `unmetered_*`, and similar local 4xx checks), CupLLM skips all keys of that route without contacting the upstream or affecting its health, and tries the next route. The attempt is logged with `retry_kind: "incompatible"`. If no route fits, the client receives the first route's original error; if a compatible route was tried and failed upstream, the upstream failure is reported instead. A configured fallback subsidy applies to this kind of fallback too.
- **Post-First-Byte Integrity**: Once SSE bytes have been sent to the client, CupLLM does not switch providers mid-stream (preventing corrupted responses); if the stream terminates early or the client disconnects, settlement accounts accurately for delivered output.
- **Fallback Subsidy**: When a failover route is more expensive than the originally selected route, optional platform subsidy caps absorb the difference cleanly while tracking `subsidy_atoms` in billing conservation. The hourly cap is counted in Redis, so all Gateway instances share it and a restart does not reset it.

---

## Content Safety: PII Guard & Moderation Webhook

### Pure-TS PII Guard (`PII_GUARD_MODE`)

Implemented in `packages/providers/src/pii-guard.ts` with zero external runtime dependencies:

- **Modes**: `off` (default), `redact` (replaces detected tokens before sending upstream), `block` (rejects the request before upstream dispatch)
- **Request coverage**: system instructions, message text, tool results, text documents (also when sent as base64), search results, unsigned reasoning, and the prompts of image, audio, embedding, and rerank requests. Token counting and stored conversations are covered too. Images, audio, PDFs, tool definitions, and tool call arguments are not inspected.
- **Answer coverage**: answer text and reasoning text (Chat reasoning, Claude thinking, Gemini thoughts, and Responses reasoning), streamed or not. Reasoning and answer are reviewed separately, so a moderation webhook is called once for each. Edited Claude thinking and Gemini thoughts lose their signature. Encrypted reasoning, redacted thinking, and tool call arguments are not inspected.
- **Token ID input** is refused with `400` while a guard is on, because it cannot be inspected.
- **Built-in rules**: `private_key` (PEM blocks), `api_key` (`sk-...`, AWS `AKIA...`, GitHub `ghp_`/`github_pat_`, Bearer tokens), `credit_card`, `ssn`, `email`, and `phone` (CN/US/E.164)

### Moderation Webhook

Set `MODERATION_WEBHOOK_URL` to invoke an external content-moderation service before upstream dispatch, governed by `MODERATION_WEBHOOK_TIMEOUT_MS` (default `1500` ms) and `MODERATION_FAILURE_POLICY` (`fail_closed` default or `fail_open`).

---

## Community Pricing Catalog Sync

CupLLM can synchronize upstream model pricing into `pricing_catalog` and `price_versions` either on demand from the Admin Console (`admin.<domain>`) or periodically via `apps/worker`:

- **Sources**: `openrouter` or `litellm` (`WORKER_PRICING_SYNC_SOURCE`)
- **Markup**: Configure `WORKER_PRICING_SYNC_MARKUP_BPS` (e.g. `2000` = +20% customer markup over supplier base rates)
- **Lifecycle**: Imported rates compile into `CompiledRatingPlan` on the next config epoch refresh without restarting Gateway nodes.
