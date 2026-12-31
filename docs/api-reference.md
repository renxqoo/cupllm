# API Reference

CupLLM exposes three strictly isolated HTTP surfaces, each documented in the machine-readable OpenAPI 3.1 contract at [`docs/openapi.json`](./openapi.json).

- **Inference API (`api.<domain>`, Gateway `:8080`)** — Public LLM inference, token counting, OpenRouter-compatible metadata, and async tasks
- **Developer Portal API (`app.<domain>/api/v1/*`, Console API `:8092`)** — Account auth, OAuth 2.0, organizations, API keys, usage, Playground, topups, subscriptions, invoices, and alerts
- **Admin Console API (`admin.<domain>/admin/v1/*`, Console API `:8093`)** — Quickstart bootstrap, channels, models, pricing lifecycle, currencies/FX, wallets/orders/refunds, enterprise ops, analytics, and audit logs

---

## 1. Public Inference API (`api.<domain>`)

### Authentication

Provide your organization API key (`sk_live_...`) via request headers:

| Protocol / Operation | Recommended Header            | Alternate Header        |
| -------------------- | ----------------------------- | ----------------------- |
| OpenAI / General     | `Authorization: Bearer <key>` | —                       |
| Anthropic Messages   | `x-api-key: <key>`            | `Authorization: Bearer` |
| Google Gemini        | `x-goog-api-key: <key>`       | `Authorization: Bearer` |

### Inference Endpoints

All public inference paths are defined in `packages/contracts/src/public-inference.ts`:

| Method | Path                                                   | Operation       |
| ------ | ------------------------------------------------------ | --------------- |
| `POST` | `/v1/chat/completions`                                 | `chat`          |
| `POST` | `/v1/responses`                                        | `responses`     |
| `POST` | `/v1/messages`                                         | `messages`      |
| `POST` | `/v1beta/models/{model}:generateContent`               | `gemini`        |
| `POST` | `/v1beta/models/{model}:streamGenerateContent?alt=sse` | `gemini` (SSE)  |
| `POST` | `/v1/embeddings`                                       | `embeddings`    |
| `POST` | `/v1/moderations`                                      | `moderations`   |
| `POST` | `/v1/completions`                                      | `completions`   |
| `POST` | `/v1/images/generations`                               | `images`        |
| `POST` | `/v1/images/edits`                                     | `image_edits`   |
| `POST` | `/v1/audio/speech`                                     | `speech`        |
| `POST` | `/v1/audio/transcriptions`                             | `transcription` |
| `POST` | `/v1/audio/translations`                               | `translation`   |
| `POST` | `/v1/music/generations`                                | `music`         |
| `POST` | `/v1/rerank`                                           | `rerank`        |
| `POST` | `/v1/videos`                                           | `videos`        |
| `POST` | `/v1/files`                                            | `files`         |
| `POST` | `/v1/batches`                                          | `batches`       |

> `/v1/models/{model}:generateContent` and `/v1/models/{model}:streamGenerateContent` aliases are also accepted for Gemini clients.

### API Services

| Method                                  | Path                         | Operation  |
| --------------------------------------- | ---------------------------- | ---------- |
| `GET`, `POST`, `PUT`, `PATCH`, `DELETE` | `/v1/services/{slug}/{path}` | `services` |

Operators define the services and their endpoints. See [API Services](./api-services.md).

### Token Counting Endpoints

| Method | Path                                 | Protocol  |
| ------ | ------------------------------------ | --------- |
| `POST` | `/v1/messages/count_tokens`          | Anthropic |
| `POST` | `/v1/responses/input_tokens`         | OpenAI    |
| `POST` | `/v1beta/models/{model}:countTokens` | Gemini    |

### Ecosystem Metadata & Async Video Tasks

| Method   | Path                                        | Description                                                                          |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET`    | `/v1/models`                                | List models permitted for the API key with real-time pricing in org currency         |
| `GET`    | `/v1/models/:id`                            | Single model metadata and pricing summary                                            |
| `GET`    | `/v1/models/:id/endpoints`                  | Active routes for a model with EWMA latency, throughput, ZDR/region, and pricing     |
| `GET`    | `/v1/key` / `/v1/auth/key`                  | API key limits, active spend window usage, remaining budget, and member sub-quota    |
| `GET`    | `/v1/credits`                               | Organization wallet balances and total usage (org owners and admins only)            |
| `GET`    | `/v1/generation?id=<id>`                    | Billed usage, latency, TTFT, and cost by `request_id`, charge ID, or `response_id`   |
| `GET`    | `/v1/generations/:id`                       | Path-parameter alias for `/v1/generation`                                            |
| `GET`    | `/v1/responses/:id`                         | Read a stored response; `stream=true&starting_after=<n>` resumes a background stream |
| `DELETE` | `/v1/responses/:id`                         | Delete a stored response; later turns can no longer be continued                     |
| `POST`   | `/v1/responses/:id/cancel`                  | Cancel a background response                                                         |
| `GET`    | `/v1/responses/:id/input_items`             | List a stored response's input (`limit`, `order`, `after`)                           |
| `POST`   | `/v1/conversations`                         | Create a conversation (`items`, `metadata`)                                          |
| `GET`    | `/v1/conversations/:id`                     | Read a conversation                                                                  |
| `POST`   | `/v1/conversations/:id`                     | Replace its `metadata`                                                               |
| `DELETE` | `/v1/conversations/:id`                     | Delete a conversation and its items                                                  |
| `GET`    | `/v1/conversations/:id/items`               | List items (`limit`, `order`, `after`)                                               |
| `POST`   | `/v1/conversations/:id/items`               | Add up to 20 items                                                                   |
| `GET`    | `/v1/conversations/:id/items/:itemId`       | Read one item                                                                        |
| `DELETE` | `/v1/conversations/:id/items/:itemId`       | Delete one item                                                                      |
| `GET`    | `/v1/containers/:containerId/files/:fileId` | Details of a file written by hosted code; add `/content` to download it              |
| `DELETE` | `/v1/containers/:containerId/files/:fileId` | Delete the file at the provider                                                      |
| `GET`    | `/v1/files/:fileId`                         | Details of an uploaded or generated file, in OpenAI or Claude format; add `/content` |
| `DELETE` | `/v1/files/:fileId`                         | Delete the file at the provider                                                      |
| `GET`    | `/v1/videos`                                | List async video tasks (`status`, `model`, `limit`, `offset`)                        |
| `GET`    | `/v1/videos/:taskId`                        | Poll/fetch async video task status and sanitized result (auto-refunds on failure)    |
| `POST`   | `/v1/videos/:taskId/cancel`                 | Cancel a queued or processing async video task                                       |

### Response & Rate-Limit Headers

Inference responses include standard security headers (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`), request tracing (`x-request-id`), and OpenAI-compatible rate-limit headers when configured:

- `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`
- `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-tokens`
- `retry-after` (returned on `429` rejections)

### Error Contract & HTTP Status Codes

Machine-readable errors follow a structured contract keyed by `error.code` (plus optional `details`); `error.message` is an English diagnostic description. Upstream `400` and `422` errors are preserved verbatim for protocol fidelity.

| HTTP Status | Meaning                                                                                                                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`       | Invalid request body, malformed parameter, or upstream validation failure                                                                          |
| `401`       | Missing, invalid, expired, or revoked API key / session                                                                                            |
| `402`       | Insufficient wallet balance, frozen debt, key cap exceeded, or `member_allocation_exceeded`                                                        |
| `403`       | Model/operation unauthorized, IP not in allowlist (`ip_not_allowed`), conversation storage used up (`conversation_storage_full`), or CSRF rejected |
| `404`       | Model, route, generation, or async task not found                                                                                                  |
| `408`       | Upload stopped sending body bytes for `REQUEST_BODY_IDLE_TIMEOUT_MS` (`request_body_timeout`)                                                      |
| `409`       | Resource or idempotency conflict                                                                                                                   |
| `413`       | Payload exceeds `MAX_BODY_BYTES`, or a stored conversation is too large (`conversation_too_large`)                                                 |
| `422`       | Unprocessable entity, unsupported capability, or a model without a price (`model_not_priced`)                                                      |
| `429`       | IP, org, key, or model RPM/TPM/concurrency rate limit exceeded                                                                                     |
| `502`       | Upstream provider failure or invalid upstream payload                                                                                              |
| `503`       | Service draining, concurrency or upload capacity limit (`body_capacity_exceeded`), or database/Redis unavailable                                   |
| `504`       | Upstream connect, first-content, or stream-idle timeout                                                                                            |

---

## 2. Developer Portal API (`app.<domain>/api/v1/*`)

Both console ports limit standard JSON bodies to 256 KiB. Playground requests allow 16 MiB. Oversized bodies return `413 body_too_large`. Checkout return and cancellation links must match an allowed client origin. Redeem attempts are limited to 10 per organization and 20 per IP in 15 minutes.

Administrator-created owners awaiting activation can verify by password reset or OAuth without losing membership or platform limits. Self-registration sets a password before verification. When the verified email owner claims such an account, the console revokes existing sessions and keys, clears untrusted preferences and retains administrator-imposed RPM and TPM limits.

- **Authentication**: Host-only `HttpOnly` cookie (`__Host-stg_client_session` in production HTTPS; `stg_client_session` when `INSECURE_LOCAL_DEV=1`).
- **CSRF Protection**: All non-safe methods (`POST`, `PUT`, `PATCH`, `DELETE`) require an exact `Origin` matching `CLIENT_ORIGIN` and reject `Sec-Fetch-Site: cross-site`. Payment webhooks (`/api/v1/webhooks/payments/{stripe|alipay|wechat|epay}`) are CSRF-exempt and authenticate via provider-specific cryptographic signatures or active order verification.
- **Public Routes** (defined in `PUBLIC_CLIENT_ROUTES` in `apps/console-api/src/security.ts`):
  - Auth & OAuth: `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `POST /api/v1/auth/password-reset/{request,confirm}`, `POST /api/v1/auth/verify-email/confirm`, `GET /api/v1/auth/oauth/{providers,:provider/start,:provider/callback}`
  - Public catalog & discovery: `GET /api/v1/currencies`, `GET /api/v1/models`, `GET /api/v1/models/:publicId/endpoints`, `GET /api/v1/plans`, `GET /api/v1/payments/providers`, `GET /api/v1/invitations/preview`
  - Payment webhooks: `POST /api/v1/webhooks/payments/:provider`, `GET /api/v1/webhooks/payments/epay`
- **Authenticated Domains**: Profile & active session management, organizations, members & invitations, enterprise member allocations, org IP allowlists & rate-limit overrides, API key management, multi-protocol Playground, API service list and try-out, usage logs/rollups, wallets/topups/subscriptions/invoices/redeem codes/referrals, async tasks, and alert rules.

---

## 3. Admin Console API (`admin.<domain>/admin/v1/*`)

A manual `CHARGEBACK` requires the external dispute identifier in `external_refund_id` and never initiates a provider refund. An ordinary `REFUND` may omit the identifier to request provider dispatch. See [order refund identity and reconciliation](billing-and-database.md). The maximum configured TPM is 150,119,987,579. Quota amounts checked by Redis must fit within ±4,503,599,627,370,495 atoms and satisfy the sign rules of the field.

- **Authentication**: Host-only `HttpOnly` cookie (`__Host-stg_admin_session` in production HTTPS; `stg_admin_session` when `INSECURE_LOCAL_DEV=1`) bound to `role = 'SUPER_ADMIN'`.
- **CSRF Protection**: All non-safe methods require an exact `Origin` matching `ADMIN_ORIGIN` and reject `Sec-Fetch-Site: cross-site`.
- **Public Routes** (`PUBLIC_ADMIN_ROUTES`):
  - `POST /admin/v1/auth/login`
  - `GET /admin/v1/quickstart/status`
  - `POST /admin/v1/quickstart/bootstrap`
- **Authenticated Domains**: Quickstart wizard, channel pools & key health/probes/overrides, model catalog & batch onboarding, API services with their endpoints and try-out, currencies & FX versions, price versions/modifiers/org overrides/simulator & community catalog sync, wallets/orders/refunds/chargebacks/plans/redeem codes/invoices, organizations & enterprise applications, global API keys/request logs/charges/async tasks, margin & usage analytics, anomaly monitor, platform settings, mail/archives, and admin audit logs.

---

## 4. Health & Metrics Endpoints

| Service       | Liveness                             | Readiness                              | Prometheus Metrics   |
| ------------- | ------------------------------------ | -------------------------------------- | -------------------- |
| `gateway`     | `GET :8080/livez`                    | `GET :8080/readyz`                     | `GET :8080/metrics`  |
| `worker`      | `GET :8082/livez`                    | `GET :8082/readyz`                     | `GET :8082/metrics`  |
| `console-api` | `GET :8092/livez`, `GET :8093/livez` | `GET :8092/readyz`, `GET :8093/readyz` | `GET :8093/metrics`* |

\* `console-api` `:8093/metrics` allows direct loopback scrapes (`127.0.0.0/8`, `::1/128`) or an authenticated `SUPER_ADMIN` session.

---

## 5. OpenAPI Generation & Verification

Whenever routes or schemas change in `apps/gateway` or `apps/console-api`:

```sh
# Regenerate docs/openapi.json
bun run openapi

# Verify docs/openapi.json is up to date (run in CI)
bun run openapi:check
```
