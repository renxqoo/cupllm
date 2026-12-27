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
- Smaller holds for low balances: measured input for continued conversations, output held in segments, and an optional overdraft for expected cache hits. The first and last start in shadow mode, and the overdraft limit defaults to `0`. Requires migration `0017_v6_paid_organizations.sql` and the updated `infra/postgres/roles.sql`.
- Reservation, overdraft, and abuse limits in **Settings → Risk**, and an overdraft limit per organization. Organizations that never paid run at most 3 requests at once by default.
- A customer no longer pays for an answer that was refused with `billing_unavailable`. This happened when Redis did not store the charge and PostgreSQL committed it after `SETTLEMENT_TIMEOUT_MS`. The request now waits for the outcome.
- Key cooldowns, and the results and stream events of background responses, are written again after a short database outage instead of being dropped.
- **System Events** in the admin console: failures inside the gateway, worker, console, and billing that were only written to server logs are listed with their effect and what to do, counted in the to-do list, and can be marked as handled. Request logs explain what the gateway changed in an answer, conflicting usage, missing prices, and dropped request fields, and channel health counts repaired answers. Successful requests with such a notice are now stored in `errors_only` mode. Requires migration `0018_v6_operational_visibility.sql` and the updated `infra/postgres/roles.sql`.
- Conversations stay on one key of a channel so that provider caches are reused.
- `vertex_anthropic` preset for Claude on Vertex AI, plus Azure Responses, image, and audio endpoints. Azure Responses requests now use the native Responses API instead of being converted to Chat.

### Changed

- Rebuilt cross-protocol conversion around one codec per protocol and a neutral model, with protocol layering checked by tests.
- Complete upstream answers are now delivered instead of failing with `502` when the client's protocol cannot express a refusal, an unknown finish reason, a legacy `function_call`, or tool arguments cut off by the output limit.
- **Breaking**: a request is now sent upstream at most `retry_policy.max_attempts` times, `3` by default. The setting was previously ignored and every key was tried.
- Content the upstream returned is now always delivered. Malformed or unknown details, wrong candidate numbers, missing closing events, damaged characters, and errors after the answer finished no longer discard it. Request logs explain what was adjusted, and the Gateway counts it in `stg_gateway_upstream_output_adaptations_total`.
- Stream events that are split, joined, or contain unescaped line breaks and tabs are now reassembled instead of being dropped.
- Answers in a format the Gateway cannot read no longer cool down the key or channel.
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
- **Breaking**: a model without a customer price for the requested operation now returns `422` `model_not_priced`. It was previously served for free. Set a price of `0` to keep a model free.
- **Breaking**: cache reads and writes without a price are now billed at the input rate. They were previously free. Set the cache rate to `0` to keep them free. Existing formula cards do not change; converting a simple price to a formula now adds the cache terms.
- An answer whose charge is recorded in Redis but not committed within `SETTLEMENT_TIMEOUT_MS` is now delivered while settlement continues. It previously failed with `503`, although the customer could still be charged.
- **Breaking**: the Gateway, Console API, and Worker now refuse to start without `REDIS_URL`. They previously kept quotas, login limits, and OAuth state in process memory.
- When Redis is down, Console login limits and OAuth state now move to PostgreSQL instead of process memory. Requires migration `0016_v6_auth_fallback_state.sql` and the updated `infra/postgres/roles.sql`.
- Stream batches now wait for a recoverable cumulative charge before delivery. Worker takeover blocks later writes. The Gateway uses one first-content deadline per attempt, cools repeatedly truncated streams and accepts 64 MiB request bodies by default.
- While PostgreSQL is known to be down, new requests now return `503` `database_unavailable` instead of being answered. If Redis cannot store a checkpoint, running streams stop with `billing_unavailable`.
- **Breaking**: generated content is now always billed. This includes streams cut off by a killed Gateway, a shutdown, or the upstream, answers whose client left before they were shown, and API service streams that break off.
- **Breaking**: a stream now stops with `insufficient_balance` when its cost passes what the balance or a spend limit can cover. It previously ran on and made the balance negative.
- **Breaking**: a request the client abandons after it was sent upstream is now billed, including non-streaming ones. Clients that time out and retry pay for each finished answer; use streaming for long requests.
- **Breaking**: input holds are now conservative, so a low balance can be refused where it was accepted before. The final charge does not change.
- **Breaking**: the format of holds in Redis changed. Stop every Gateway and Worker before upgrading; old and new versions cannot run together.
- **Breaking**: `MIN_CLAMPED_OUTPUT_TOKENS` is no longer read; use the `reservation_min_output_tokens` platform setting.
- Signup bonuses are granted after the email is verified, at most 3 per IP address and day by default. Refunds take back the spent part of top-up bonuses and referral rewards.
- Standardized project documentation branding on **CupLLM** across `README.md`, `README.zh-CN.md`, and `docs/`.
- Removed pre-v6 ADRs, migration notes, reviews, and dated benchmark reports that described deleted systems.
- **Breaking**: `ENCRYPTION_KEYS` must use `kid:<64-hex-chars>` entries. The single-key `ENCRYPTION_KEY` variable and bare hex keys are no longer accepted. Secrets already stored as `v1:default:...` stay readable with `default:<same-hex-key>`.
- Removed fallbacks for wallet transactions, async tasks, and mail jobs written before their current formats.
- **Breaking**: `ALLOW_PRIVATE_ALERT_WEBHOOKS` is no longer read; use `ALLOW_PRIVATE_WEBHOOKS`. Alert webhooks are signed only in `x-stg-alert-signature`; the duplicate `x-stg-signature` header is gone.
- Async task pricing and polling, channel probes, and request settlement now each have one implementation shared by the gateway, the console, and the worker.
- Removed unused code and exports across all packages. A test now fails when a backend export has no production user.
- Removed legacy pre-v6 root design documents in favor of consolidated v6 guides in `docs/`.

### Fixed

- Usage an upstream cannot have produced no longer reaches the ledger. It is replaced by an estimate, with the reported numbers kept for operators.
- Emoji, rare scripts, random text, and inline attachments no longer pass admission with holds far below their cost.
- JSON answers labeled with another content type are now billed and reviewed.
- A supplier cost without an exchange rate is marked `fx_rate_unavailable`, and cost routing no longer prefers channels whose cost is unknown.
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
- A PostgreSQL outage no longer loses charges. Settlement retries connection failures and lock conflicts. Charges wait in Redis until they are committed, and the Worker settles them if the Gateway was killed or gave up. The Redis in `docker-compose.yml` now persists its data; turn on `appendonly` in your own Redis.
- A charge that PostgreSQL refuses is now kept with its hold and tried again every hour, and the answer is delivered. It was previously only logged, and the customer could spend the money again.
- A supplier cost formula that fails, for example with a negative result, no longer leaves the answer unbilled or stops the final price of an async task. The customer pays the normal price and the missing cost is marked for review.
- A delivered answer whose customer price formula fails is now recorded with its usage for manual billing. It previously left no charge at all.
- Publishing a price formula now also tests a long answer to a short prompt.
- One unreadable pending charge no longer stops the Worker from settling the others and from sweeping orphaned holds.
- A Redis outage now always returns `503` `quota_unavailable`. Some requests returned `QUOTA_UNAVAILABLE` with the internal error message, or were logged as `insufficient_balance`.
- A mail queued in the same millisecond as a Worker run is now sent in that run instead of the next one.
- The hourly fallback subsidy cap is now shared by all Gateway instances and survives restarts. Each process previously had its own.
- A task that failed before its charge was committed is now refunded. It previously stayed charged.
- Request logs wait in Redis and are written later when PostgreSQL is unavailable. They were previously dropped.
- Finished async tasks no longer charge the fallback subsidy back to the customer, get stuck when the charge was already partly refunded, or lose the `service_tier` price.
- Supplier cost and subsidy in usage reports now follow the final usage of an async task.
- Refunds and surcharges now change the API key spend window the original charge was counted in. Requires migration `0015_v6_charge_spend_window.sql` and the updated `infra/postgres/roles.sql`.

- Every Gateway now reserves individual requests in Redis, including busy organizations. A pending payment keeps its funds reserved across expiry without occupying an inference slot. Worker replay restores key and member counters after a commit interrupted by a crash. Reapply [the database grants](infra/postgres/roles.sql) after migration.
- Repeating a subsidy reservation no longer reduces the available hourly budget twice. A stream can continue when its current cost fits but the growth buffer does not. A failed quota update stops an uncovered stream.
- A partial cache write split now preserves the total. Tiered price conversion keeps explicit zero rates. Supplier costs can change at completion even when the customer price is fixed.
- Request log recovery now acknowledges a batch only after writing it or recording a permanent rejection. Replaying the same entries after a restart avoids duplicate rows.

- Account-specific prices now apply to each candidate during admission and settlement. An unavailable primary can still establish the fallback subsidy.
- In-flight tasks retain their submission prices. Out-of-range terminal costs preserve the previous charge on the affected side for review.
- A role-only stream failure creates no charge. Incomplete storage withholds the final text. Distinct candidate indexes cannot mix in a single answer, and cache-shaped tool arguments keep their values.
- Expired bonus and referral balances are excluded from recovery. Refunding a payment does not subtract reward clawbacks from eligible principal. Registration bonuses use a shared transactional counter across Redis outages.
- Metered streams require a PostgreSQL checkpoint and Redis hold confirmation. A Worker can recover the acknowledged charge after Redis journal loss. Cold admission guards uncollected charges. External refund notifications and operator records share the provider refund ID. Apply `0020_v6_settlement_recovery.sql` and the runtime grants.
- Redis settlement entries share the PostgreSQL field order. Upgrade the Worker before enabling new writers, including installations already at 0021. See the [mixed-load results](docs/performance/settlement-latency.md) and [rollback procedure](docs/operations.md#upgrade-checks-for-settlement-recovery).
- Compact PostgreSQL checkpoints retain the original metering and pricing evidence. Migration `0021_v6_compact_settlements.sql` rewrites queued charges. Stop old writers before migrating and reapply the runtime grants. See the [performance measurements](docs/performance/settlement-persistence.md).
- Unsent refunds can resume with the same idempotency key. System events survive acknowledgment loss without duplicate counts for the receipt retention period. Apply `0019_v6_delivery_receipts.sql` and the updated runtime grants.

## [0.6.0] - 2026-12-25

### Added

- **Single-Database Architecture**: Consolidated PostgreSQL 17 schema (`packages/db/src/migrations/0001_v6_baseline.sql` through `0011_v6_integrity_and_pricing_hardening.sql`) and shared Redis 7/8 state across `apps/gateway`, `apps/console-api`, and `apps/worker`.
- **3-Minute Docker Quickstart & 3-Subdomain Topology**: Single multi-stage `Dockerfile` (`stg-server` binary + Caddy proxy with bundled React SPAs) and `docker-compose.yml` enforcing strict origin isolation across `api.<domain>`, `app.<domain>`, and `admin.<domain>`.
- **Multi-Protocol Inference & Coding Agent Compatibility**: Verified protocol translation and native fidelity across OpenAI Chat (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), Google Gemini (`/v1beta/models/*`), Embeddings, Images, Audio, Rerank, Files, Batches, and Async Videos (`56/56` compatibility matrix covering Claude Code, Codex, Cursor, Cline, and Gemini).
- **28 Built-In Pure-TS Provider Presets & Smart Routing**: Declarative provider engine (`packages/ai` + `packages/providers`), multi-key pools with per-key 429 cooldowns, 4 routing strategies (`priority`, `cost`, `latency`, `throughput`), OpenRouter-compatible routing extensions (`models[]`, `:floor`, `:nitro`, `:thinking`, `provider.*`), pre-first-byte lossless failover, PII guard, moderation webhook, and community pricing catalog sync (`openrouter` / `litellm`).
- **Provable Billing Conservation (I1–I6 === 0)**: Atomic Redis Lua ZSET+HASH `QuotaGuard` with renewable leases, monotonic `balance_version` fencing, adaptive synchronous PostgreSQL micro-batch settlement, dynamic multi-currency FX and multimodal/peak-offpeak pricing (`packages/kernel`), upstream `max_tokens` budget clamping, anti-free-riding on stream disconnect, and O(1) verified cold-month partition archival & drop.
- **Commercial Control Plane & Dual Frontends**: Dual-port `console-api` (`:8092` client / `:8093` admin), `apps/front-client` developer portal, `apps/front-admin` admin console, GitHub & Google OAuth 2.0 (PKCE + anti-hijack), unified Payment SPI (Stripe, Alipay RSA2, WeChat Pay v3, EPay), subscriptions, tiered deduction, refunds/chargebacks, invoices, redeem codes, referral rewards, enterprise member quotas, and Prometheus/Alertmanager observability.
