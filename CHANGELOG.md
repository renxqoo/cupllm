# Changelog

All notable changes to **CupLLM** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Open-source repository documentation suite: MIT `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `SUPPORT.md`, `CHANGELOG.md`, and GitHub issue/PR templates.
- Consolidated v6 documentation in `docs/`: central index (`docs/README.md`), architecture, configuration, deployment, client integration, providers & routing, API reference, billing & database, operations runbook, and local development guide.
- Developer portal README (`apps/front-client/README.md`) and updated admin console & mock provider documentation.
- Cross-protocol conversion for PDFs, prompt cache markers, Claude signed thinking, web search with citations, remote and tool-result images on Gemini, and mid-conversation system messages.
- Cross-protocol support for tool names and call IDs the target rejects, `allowed_tools`, Chat `thinking`, `seed`, and `top_k`, audio input to Gemini, and tool history from other providers on Gemini 3 and later.
- Stored conversations for `/v1/responses`: `previous_response_id` works with every upstream, and `GET`/`DELETE /v1/responses/:id` and `/input_items` manage stored turns. Requires migration `0012_v6_stored_responses.sql` and the updated `infra/postgres/roles.sql`.
- `/v1/conversations` with its items, and `conversation` on `/v1/responses`, for every upstream.
- Conversation writes count toward the organization and API key RPM limits, and `CONVERSATION_STORAGE_MB` (1024 by default) limits stored conversations per organization.
- Background responses for every upstream, with polling, cancellation, and streams that resume after a disconnect. Requires migration `0013_v6_conversations_and_background.sql` and the updated `infra/postgres/roles.sql`.
- Files written by hosted code can be listed in the answer, downloaded, and deleted, also across protocols.
- Video input and audio output between Chat and Gemini.
- API services: operators can offer any HTTP API under `/v1/services/{slug}/{path}`, billed per call or by a quantity in the answer. Operators define, price, and try them in the admin console. Customers find them with prices and examples in the developer portal. Requires migration `0014_v6_api_services.sql` and the updated `infra/postgres/roles.sql`.
- Per-call billing for web fetch (`web_fetch_calls`: Claude `web_fetch`, Gemini `urlContext`) and remote MCP servers (`mcp_calls`: Responses and Claude) on native routes. Both are refused until they are priced.
- Cross-protocol support for Chat `custom` tools and the legacy `functions`, `function_call`, and `role: "function"` fields, including history, tool choice, and streamed answers. Responses `tool_choice` can name a custom tool.
- Several answers per request (`n`, `candidateCount`) for Chat, text completions, and Gemini, including conversion between Chat and Gemini, streaming, and per-candidate content review.
- Cross-protocol support for token log probabilities, hosted code execution, Gemini image output, and Chat `verbosity`.
- Reasoning and sampling profiles for the current Claude models.
- `deepseek_anthropic` preset for DeepSeek's Anthropic endpoint, and `function_tools_only` for Chat upstreams that accept only function tools. Custom tools and legacy `functions` now work on DeepSeek, which refused the first and ignored the second.
- `vertex_anthropic` preset for Claude on Vertex AI, plus Azure Responses, image, and audio endpoints. Azure Responses requests now use the native Responses API instead of being converted to Chat.

### Changed

- Rebuilt cross-protocol conversion around one codec per protocol and a neutral model, with protocol layering checked by tests.
- Complete upstream answers are now delivered instead of failing with `502` when the client's protocol cannot express a refusal, an unknown finish reason, a legacy `function_call`, or tool arguments cut off by the output limit.
- In `compat` mode, incomplete or misordered tool history is repaired and reported instead of failing with `422`.
- Chat upstream reasoning is recognized in `reasoning_content` or `reasoning` without provider configuration.
- Native requests no longer carry search results, signatures, or unsigned thinking left over from a different upstream.
- In `compat` mode, unsupported effort levels, sampling values, stop sequences, and Claude output schema constraints are adapted and reported instead of failing with `422` or an upstream `400`.
- **Breaking**: native routes now refuse hosted tools, non-default `service_tier`, Claude `speed`, and `inference_geo` with `422` unless they are priced. They were previously forwarded without charging for them. Configure `web_search_calls` rates before upgrading if clients use built-in web search.
- **Breaking**: Claude requests with `mcp_servers` now need an `mcp_calls` price. They were previously forwarded without charging for the calls.
- **Breaking**: `/v1/responses` now stores requests and answers by default, encrypted, for 30 days. Set `RESPONSE_STORE_TTL_DAYS=0` to turn this off, or send `store: false` per request.
- **Breaking**: native routes now refuse Responses `prompt` and `item_reference`, Claude `container` and context compaction, Gemini `cachedContent`, and text completions with several prompts with `422`. They were previously forwarded although their cost could not be reserved.
- **Breaking**: files uploaded before this release, or directly at the provider, must be uploaded again through `POST /v1/files` before requests can use them.
- When an upstream's usage total contradicts its parts, the answer is delivered and billed by its input and output counts, with a warning and a metric. It previously failed with `502`.
- Standardized project documentation branding on **CupLLM** across `README.md`, `README.zh-CN.md`, and `docs/`.
- Removed pre-v6 ADRs, migration notes, reviews, and dated benchmark reports that described deleted systems.
- **Breaking**: `ENCRYPTION_KEYS` must use `kid:<64-hex-chars>` entries. The single-key `ENCRYPTION_KEY` variable and bare hex keys are no longer accepted. Secrets already stored as `v1:default:...` stay readable with `default:<same-hex-key>`.
- Removed fallbacks for wallet transactions, async tasks, and mail jobs written before their current formats.
- **Breaking**: `ALLOW_PRIVATE_ALERT_WEBHOOKS` is no longer read; use `ALLOW_PRIVATE_WEBHOOKS`. Alert webhooks are signed only in `x-stg-alert-signature`; the duplicate `x-stg-signature` header is gone.
- Async task pricing and polling, channel probes, and request settlement now each have one implementation shared by the gateway, the console, and the worker.
- Removed unused code and exports across all packages. A test now fails when a backend export has no production user.
- Removed legacy pre-v6 root design documents in favor of consolidated v6 guides in `docs/`.

### Fixed

- The PII guard and moderation webhook now review Claude thinking, Gemini thoughts, and streamed Responses reasoning. Before, the first two reached clients unreviewed and streamed Responses reasoning was blanked. An answer after reasoning also streams live again when only the PII guard is on
- **Security**: an IPv6 range such as `::/0` in an IP allowlist, trusted proxy list, or private upstream list also matched IPv4 addresses.
- **Security**: personal data in token counting requests was sent upstream without redaction, and Chat reasoning text was delivered without review.
- A `null` value for an unset optional field, such as `metadata` or `previous_response_id`, no longer fails a converted request in `strict` mode.
- A background response with `store: false` no longer expires while it is running, and one that cannot open its stream no longer keeps its reservation.
- Every request that is aborted or drained now writes its request log.
- One channel with a blocked address no longer stops the health probes of the channels after it.
- Token ID prompts, CJK text, and music lyrics are now counted in input estimates.
- **Security**: a customer could read another organization's file by sending its `file_id`. Requests may now only name files that the same organization uploaded or generated through the gateway.
- Requests that use an uploaded file now always go to the provider key that holds it, and reserve cost for its size.
- File uploads to Claude no longer go to `/v1/messages`.
- `infra/postgres/roles.sql` could not be applied to the current schema and lacked privileges the services need. The integration tests now run the services with these roles.
- Worker calibration of async tasks now uses the request's custom pricing metrics. It previously read a field the Gateway never writes and priced them as zero.
- Native requests for several answers now reserve the cost of all of them. They previously reserved the cost of one.
- Streamed upstream events larger than 1 MiB, such as Gemini images, no longer end the stream with an error. The limit is now 32 MiB.
- Non-streaming answers that report only input usage are now billed for estimated output instead of zero output.
- Converted requests no longer fail on null fields, `tool_call.index`, tool loading hints, or `prompt_cache_breakpoint`. Assistant messages dumped by the OpenAI SDK were affected.
- A Gateway configuration reload requested while an older reload is running now returns the new settings instead of the older result.

## [0.6.0] - 2026-12-25

### Added

- **Single-Database Architecture**: Consolidated PostgreSQL 17 schema (`packages/db/src/migrations/0001_v6_baseline.sql` through `0011_v6_integrity_and_pricing_hardening.sql`) and shared Redis 7/8 state across `apps/gateway`, `apps/console-api`, and `apps/worker`.
- **3-Minute Docker Quickstart & 3-Subdomain Topology**: Single multi-stage `Dockerfile` (`stg-server` binary + Caddy proxy with bundled React SPAs) and `docker-compose.yml` enforcing strict origin isolation across `api.<domain>`, `app.<domain>`, and `admin.<domain>`.
- **Multi-Protocol Inference & Coding Agent Compatibility**: Verified protocol translation and native fidelity across OpenAI Chat (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), Google Gemini (`/v1beta/models/*`), Embeddings, Images, Audio, Rerank, Files, Batches, and Async Videos (`56/56` compatibility matrix covering Claude Code, Codex, Cursor, Cline, and Gemini).
- **28 Built-In Pure-TS Provider Presets & Smart Routing**: Declarative provider engine (`packages/ai` + `packages/providers`), multi-key pools with per-key 429 cooldowns, 4 routing strategies (`priority`, `cost`, `latency`, `throughput`), OpenRouter-compatible routing extensions (`models[]`, `:floor`, `:nitro`, `:thinking`, `provider.*`), pre-first-byte lossless failover, PII guard, moderation webhook, and community pricing catalog sync (`openrouter` / `litellm`).
- **Provable Billing Conservation (I1–I6 === 0)**: Atomic Redis Lua ZSET+HASH `QuotaGuard` with renewable leases, monotonic `balance_version` fencing, adaptive synchronous PostgreSQL micro-batch settlement, dynamic multi-currency FX and multimodal/peak-offpeak pricing (`packages/kernel`), upstream `max_tokens` budget clamping, anti-free-riding on stream disconnect, and O(1) verified cold-month partition archival & drop.
- **Commercial Control Plane & Dual Frontends**: Dual-port `console-api` (`:8092` client / `:8093` admin), `apps/front-client` developer portal, `apps/front-admin` admin console, GitHub & Google OAuth 2.0 (PKCE + anti-hijack), unified Payment SPI (Stripe, Alipay RSA2, WeChat Pay v3, EPay), subscriptions, tiered deduction, refunds/chargebacks, invoices, redeem codes, referral rewards, enterprise member quotas, and Prometheus/Alertmanager observability.
