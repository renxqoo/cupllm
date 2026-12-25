# Providers & Smart Routing

CupLLM ships with **28 built-in pure-TypeScript provider presets**, multi-key channel pools with isolated 429 cooldowns, 4 routing strategies, 4-layer organization routing preferences, OpenRouter-compatible per-request routing extensions, pre-first-byte lossless failover, PII guard, moderation webhooks, and community price catalog synchronization.

---

## 28 Built-In Provider Presets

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

| Preset Key | Display Name     | Auth Scheme        | Default Base URL                                  |
| ---------- | ---------------- | ------------------ | ------------------------------------------------- |
| `azure`    | Azure OpenAI     | `azure_key`        | `https://resource.openai.azure.com`               |
| `bedrock`  | AWS Bedrock      | `aws_sigv4`        | `https://bedrock-runtime.us-east-1.amazonaws.com` |
| `vertex`   | Google Vertex AI | `gcp_vertex_oauth` | `https://us-central1-aiplatform.googleapis.com`   |

### China Frontier

| Preset Key    | Display Name             | Auth Scheme | Default Base URL                    |
| ------------- | ------------------------ | ----------- | ----------------------------------- |
| `deepseek`    | DeepSeek                 | `bearer`    | `https://api.deepseek.com`          |
| `qwen`        | Alibaba DashScope (Qwen) | `bearer`    | `https://dashscope.aliyuncs.com`    |
| `zhipu`       | Zhipu AI (GLM)           | `bearer`    | `https://open.bigmodel.cn`          |
| `moonshot`    | Moonshot AI (Kimi)       | `bearer`    | `https://api.moonshot.cn`           |
| `minimax`     | MiniMax                  | `bearer`    | `https://api.minimax.chat`          |
| `volcengine`  | Volcengine Ark (Doubao)  | `bearer`    | `https://ark.cn-beijing.volces.com` |
| `siliconflow` | SiliconFlow              | `bearer`    | `https://api.siliconflow.cn`        |
| `baichuan`    | Baichuan AI              | `bearer`    | `https://api.baichuan-ai.com`       |
| `stepfun`     | StepFun                  | `bearer`    | `https://api.stepfun.com`           |

### Inference Clouds

| Preset Key   | Display Name    | Auth Scheme | Default Base URL            |
| ------------ | --------------- | ----------- | --------------------------- |
| `openrouter` | OpenRouter      | `bearer`    | `https://openrouter.ai`     |
| `groq`       | Groq Cloud      | `bearer`    | `https://api.groq.com`      |
| `together`   | Together AI     | `bearer`    | `https://api.together.xyz`  |
| `fireworks`  | Fireworks AI    | `bearer`    | `https://api.fireworks.ai`  |
| `cohere`     | Cohere          | `bearer`    | `https://api.cohere.com`    |
| `perplexity` | Perplexity      | `bearer`    | `https://api.perplexity.ai` |
| `cerebras`   | Cerebras        | `bearer`    | `https://api.cerebras.ai`   |
| `sambanova`  | SambaNova Cloud | `bearer`    | `https://api.sambanova.ai`  |
| `novita`     | Novita AI       | `bearer`    | `https://api.novita.ai`     |

### Generic & Self-Hosted

| Preset Key          | Display Name      | Auth Scheme | Default Base URL         |
| ------------------- | ----------------- | ----------- | ------------------------ |
| `ollama`            | Ollama (Local)    | `bearer`    | `http://127.0.0.1:11434` |
| `openai_compatible` | OpenAI Compatible | `bearer`    | `https://api.openai.com` |

> **Private / Local Upstreams**: To connect to self-hosted Ollama or vLLM on a private network without disabling global SSRF protection, add the upstream's subnet to `PRIVATE_UPSTREAM_CIDRS` instead of setting `ALLOW_PRIVATE_UPSTREAM=true`.

---

## Multi-Key Channel Pools & Cooldowns

Each channel can hold multiple upstream credentials in `public.channel_keys` (encrypted with `ENCRYPTION_KEYS`).

- **Per-Key 429 Cooldown Isolation**: When an individual key receives HTTP `429` or repeated transient errors, only that key enters cooldown (`cooldown_until` persisted asynchronously to PostgreSQL) while sibling keys in the same channel continue serving traffic.
- **Health Probes & Soft Budget Protection**: `apps/worker` periodically probes channels (`WORKER_CHANNEL_HEALTH_MS`), inspects upstream balances where supported, records `channel_health_events`, and automatically disables channels that exceed their configured soft budget.
- **Runtime Overrides**: Operators can temporarily pin a channel's `forced_status` (`DISABLED`, `DRAINING`, etc.), `priority_override`, or `weight_override` with an optional expiry (`channel_runtime_overrides`) without editing base routes.

---

## Routing Strategies

Configured globally via `DEFAULT_ROUTING_STRATEGY`, at the organization level via `org_routing_preferences`, or per-request via suffixes and `provider.sort`:

| Strategy     | Behavior                                                                                                        |
| ------------ | --------------------------------------------------------------------------------------------------------------- |
| `priority`   | Highest effective channel priority first, then weighted selection among equal-priority routes (default)         |
| `cost`       | Lowest real-time supplier cost in USD atoms (computed via `CompiledRatingPlan` × channel `cost_multiplier_bps`) |
| `latency`    | Lowest observed EWMA Time-To-First-Token (`ewmaTtftMs`)                                                         |
| `throughput` | Highest observed EWMA tokens-per-second (`ewmaTps`)                                                             |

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

- **Pre-First-Byte Failover**: On network errors, timeouts, `429`, or `5xx` **before any response byte has been sent to the client**, CupLLM switches to the next eligible key or channel seamlessly without returning an error or double-charging.
- **Post-First-Byte Integrity**: Once SSE bytes have been sent to the client, CupLLM does not switch providers mid-stream (preventing corrupted responses); if the stream terminates early or the client disconnects, settlement accounts accurately for delivered output.
- **Fallback Subsidy**: When a failover route is more expensive than the originally selected route, optional platform subsidy caps absorb the difference cleanly while tracking `subsidy_atoms` in billing conservation.

---

## Content Safety: PII Guard & Moderation Webhook

### Pure-TS PII Guard (`PII_GUARD_MODE`)

Implemented in `packages/providers/src/pii-guard.ts` with zero external runtime dependencies:

- **Modes**: `off` (default), `redact` (replaces detected tokens before sending upstream), `block` (rejects the request before upstream dispatch)
- **Built-in rules**: `private_key` (PEM blocks), `api_key` (`sk-...`, AWS `AKIA...`, GitHub `ghp_`/`github_pat_`, Bearer tokens), `credit_card`, `ssn`, `email`, and `phone` (CN/US/E.164)

### Moderation Webhook

Set `MODERATION_WEBHOOK_URL` to invoke an external content-moderation service before upstream dispatch, governed by `MODERATION_WEBHOOK_TIMEOUT_MS` (default `1500` ms) and `MODERATION_FAILURE_POLICY` (`fail_closed` default or `fail_open`).

---

## Community Pricing Catalog Sync

CupLLM can synchronize upstream model pricing into `pricing_catalog` and `price_versions` either on demand from the Admin Console (`admin.<domain>`) or periodically via `apps/worker`:

- **Sources**: `openrouter` or `litellm` (`WORKER_PRICING_SYNC_SOURCE`)
- **Markup**: Configure `WORKER_PRICING_SYNC_MARKUP_BPS` (e.g. `2000` = +20% customer markup over supplier base rates)
- **Lifecycle**: Imported rates compile into `CompiledRatingPlan` on the next config epoch refresh without restarting Gateway nodes.
