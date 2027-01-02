# Configuration Reference

CupLLM reads configuration exclusively from environment variables. Every variable below is verified against `apps/gateway/src/config.ts`, `apps/console-api/src/config.ts`, `apps/worker/src/config.ts`, `docker-compose.yml`, and `infra/Caddyfile`.

For ready-to-use templates, see:

- [`.env.example`](../.env.example) — Docker Compose and local development
- [`infra/gateway.example.env`](../infra/gateway.example.env) — Production Gateway node
- [`infra/console.example.env`](../infra/console.example.env) — Production Console API node
- [`infra/worker.example.env`](../infra/worker.example.env) — Production Worker node

---

## Core Infrastructure & Secrets

Shared across `gateway`, `console-api`, and `worker`.

| Variable           | Required | Default | Description                                                                                                                                                                                                                              |
| ------------------ | -------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`     | Yes      | —       | PostgreSQL 17 connection URI (e.g. `postgres://stg:pass@postgres:5432/stg?sslmode=verify-full`)                                                                                                                                          |
| `REDIS_URL`        | Yes      | —       | Redis 7/8 URI (`redis://...` or `rediss://...`). All three services refuse to start without it                                                                                                                                           |
| `REDIS_KEY_PREFIX` | No       | `stg`   | Key namespace prefix shared by Gateway, Console API, and Worker                                                                                                                                                                          |
| `ENCRYPTION_KEYS`  | Yes*     | —       | Versioned AES-256-GCM keyring: comma-separated `kid:<64-hex-chars>`. First entry encrypts new secrets; older entries remain valid for decrypt. Required for Gateway & Console API; optional for Worker unless probing encrypted channels |
| `KEY_PEPPER`       | Yes*     | —       | High-entropy secret (at least 32 random chars) used for HMAC-SHA256 digests of API keys and session tokens. Required for Gateway & Console API (and Worker in production if `ALERT_SIGNING_SECRET` is unset)                             |
| `TZ`               | Rec.     | `UTC`   | Always set `TZ=UTC` across all processes so daily caps, partitions, and billing timestamps align                                                                                                                                         |
| `NODE_ENV`         | No       | —       | Set `production` in production deployments                                                                                                                                                                                               |

> **Generating production secrets**:
>
> ```sh
> # 64-hex AES-256 key
> openssl rand -hex 32
> # 32+ char pepper / bootstrap token
> openssl rand -base64 32
> ```

---

## Docker Compose & Caddy 3-Subdomain Proxy

Used by [`docker-compose.yml`](../docker-compose.yml) and [`infra/Caddyfile`](../infra/Caddyfile).

| Variable                      | Default                          | Description                                                                               |
| ----------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------- |
| `STG_DOMAIN`                  | `localhost`                      | Base domain producing `api.<domain>`, `app.<domain>`, and `admin.<domain>`                |
| `STG_SCHEME`                  | `http`                           | URL scheme (`http` for local quickstart, `https` for production TLS)                      |
| `STG_AUTO_HTTPS`              | `off`                            | Caddy `auto_https` mode (`off` locally; `ignore_loaded_certs` or empty for automatic TLS) |
| `STG_HTTP_PORT`               | `8088`                           | Host port mapped to Caddy `:80` (set `80` in production)                                  |
| `STG_HTTPS_PORT`              | `8443`                           | Host port mapped to Caddy `:443` (set `443` in production)                                |
| `STG_RUNTIME_IMAGE`           | `super-token-gateway-runtime:v6` | Backend image tag shared by `migrate`, `gateway`, `console-api`, and `worker`             |
| `STG_PROXY_IMAGE`             | `super-token-gateway-proxy:v6`   | Caddy + bundled React SPAs image tag                                                      |
| `STG_GATEWAY_UPSTREAM`        | `gateway:8080`                   | Upstream address for `api.<domain>`                                                       |
| `STG_CONSOLE_CLIENT_UPSTREAM` | `console-api:8092`               | Upstream address for `app.<domain>/api/v1/*`                                              |
| `STG_CONSOLE_ADMIN_UPSTREAM`  | `console-api:8093`               | Upstream address for `admin.<domain>/admin/v1/*`                                          |
| `POSTGRES_USER`               | `stg`                            | PostgreSQL bootstrap superuser in Docker Compose                                          |
| `POSTGRES_PASSWORD`           | `stg_dev_change_me`              | PostgreSQL password in Docker Compose (replace before production)                         |
| `POSTGRES_DB`                 | `stg`                            | PostgreSQL database name in Docker Compose                                                |

---

## Gateway (`apps/gateway`)

| Variable                        | Default                    | Allowed Range / Values                      | Description                                                                                                                                               |
| ------------------------------- | -------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                          | `0.0.0.0`                  | IP / hostname                               | HTTP bind address (`127.0.0.1` recommended behind local Caddy)                                                                                            |
| `PORT`                          | `8080`                     | `0–65535`                                   | Public inference HTTP port                                                                                                                                |
| `GATEWAY_INSTANCE_ID`           | `gw-<random12>`            | string                                      | Stable instance identifier for Redis hold heartbeats and `/livez`                                                                                         |
| `GATEWAY_WORKERS`               | `1`                        | `1–64` or `auto`                            | Multi-worker process count                                                                                                                                |
| `DB_MAX_CONNECTIONS`            | `12`                       | `1–64`                                      | PostgreSQL pool size (`GATEWAY_DB_MAX_CONNECTIONS` in Docker Compose)                                                                                     |
| `MAX_IN_FLIGHT`                 | `4096`                     | `1–100000`                                  | Maximum concurrent in-flight inference requests before backpressure                                                                                       |
| `MAX_BODY_BYTES`                | `67108864` (64 MiB)        | `4096–134217728`                            | Maximum inbound request body size in bytes                                                                                                                |
| `MAX_IN_FLIGHT_BODY_BYTES`      | `268435456` (256 MiB)      | twice `MAX_BODY_BYTES`–8589934592           | Raw inference body bytes in use per Gateway process including temporary chunk joins                                                                       |
| `REQUEST_BODY_IDLE_TIMEOUT_MS`  | `60000`                    | `500–240000`                                | Maximum inactivity while receiving request body bytes (ms)                                                                                                |
| `RESPONSE_STORE_TTL_DAYS`       | `30`                       | `0–365`                                     | Days to keep `/v1/responses` turns for `previous_response_id`; `0` stores nothing                                                                         |
| `CONVERSATION_STORAGE_MB`       | `1024`                     | `0–1048576`                                 | Stored `/v1/conversations` data per organization; `0` removes the limit                                                                                   |
| `UPSTREAM_MAX_CONNECTIONS`      | `max(1024, MAX_IN_FLIGHT)` | `64–65535`                                  | Outbound HTTP/1.1 connection pool capacity                                                                                                                |
| `UPSTREAM_DIAL_CONCURRENCY`     | `256`                      | `8–4096`                                    | Concurrent upstream TCP/TLS dial limit                                                                                                                    |
| `CONNECT_TIMEOUT_MS`            | `5000`                     | `100–60000`                                 | Upstream connection timeout (ms)                                                                                                                          |
| `FIRST_CONTENT_TIMEOUT_MS`      | `60000`                    | `500–1800000`                               | Per-attempt budget through first SSE output or the complete unary response (ms)                                                                           |
| `STREAM_IDLE_TIMEOUT_MS`        | `60000`                    | `500–1800000`                               | Idle timeout between upstream SSE chunks (ms)                                                                                                             |
| `HOLD_TTL_MS`                   | `30000`                    | `5000–300000`                               | Redis quota hold lease TTL (ms)                                                                                                                           |
| `HOLD_RENEW_INTERVAL_MS`        | `10000`                    | `1000–60000`                                | Hold renewal target in ms, capped at one third of the TTL                                                                                                 |
| `SETTLEMENT_TIMEOUT_MS`         | `10000`                    | `500–60000`                                 | Backpressured unary wait before accepting a recovery receipt from both Redis and PostgreSQL (ms)                                                          |
| `ADAPTIVE_LOW_FLUSH_MS`         | `1`                        | `0–50`                                      | Micro-batch flush delay under low load (ms)                                                                                                               |
| `ADAPTIVE_HIGH_FLUSH_MS`        | `3`                        | `ADAPTIVE_LOW_FLUSH_MS–100`                 | Micro-batch flush delay under high load (ms)                                                                                                              |
| `BATCH_MAX_SIZE`                | `256`                      | `1–1024`                                    | Maximum charges committed per settlement micro-batch                                                                                                      |
| `SETTLEMENT_LANES`              | `4`                        | `1–16`                                      | Parallel PostgreSQL settlement lanes                                                                                                                      |
| `SNAPSHOT_REFRESH_MS`           | `30000`                    | `1000–300000`                               | Periodic catalog & pricing snapshot refresh interval (ms)                                                                                                 |
| `API_KEY_CACHE_TTL_MS`          | `30000`                    | `500–300000`                                | In-memory API key auth cache TTL (ms)                                                                                                                     |
| `DEFAULT_ROUTING_STRATEGY`      | `priority`                 | `priority`, `cost`, `latency`, `throughput` | Default channel selection strategy when not overridden by request or org prefs                                                                            |
| `REQUEST_LOG_MODE`              | `errors_only`              | `errors_only`, `all`                        | Structured stdout request logging verbosity                                                                                                               |
| `INFERENCE_LOG_MODE`            | `errors_only`              | `full`, `errors_only`, `off`                | Which requests are stored in `inference_request_logs`. `errors_only` also keeps answers that were repaired, had conflicting usage, or could not be priced |
| `PII_GUARD_MODE`                | `off`                      | `off`, `redact`, `block`                    | Pure-TS PII scanner action on outbound prompts                                                                                                            |
| `MODERATION_WEBHOOK_URL`        | —                          | `http(s)://...`                             | Optional external moderation webhook URL                                                                                                                  |
| `MODERATION_WEBHOOK_TIMEOUT_MS` | `1500`                     | `100–30000`                                 | Moderation webhook timeout (ms)                                                                                                                           |
| `MODERATION_FAILURE_POLICY`     | `fail_closed`              | `fail_closed`, `fail_open`                  | Action when moderation webhook times out or errors                                                                                                        |
| `ALLOW_PRIVATE_UPSTREAM`        | `false`                    | `true`, `false` (`1`/`0`, `yes`/`no`)       | Allow outbound calls to private/loopback IPs (keep `false` in production)                                                                                 |
| `PRIVATE_UPSTREAM_CIDRS`        | —                          | Comma-separated CIDRs                       | Explicit private CIDR allowlist when targeting internal/VPC upstreams (e.g. Ollama)                                                                       |
| `TRUSTED_PROXY_CIDRS`           | —                          | Comma-separated CIDRs                       | Reverse proxy CIDRs trusted to supply `X-Forwarded-For` / `X-Real-IP`                                                                                     |

---

### Inference timeouts and uploads

A connection has 5 seconds by default, within the 60-second attempt budget. Waiting 31 seconds for first output is valid. Receiving HTTP headers or SSE keepalive comments does not restart that budget. After the first frame the 60-second idle timer applies while waiting for more upstream bytes. An upstream heartbeat counts as activity. No timer limits the total duration of an active SSE stream. Client cancellation and shutdown interrupt reads. Each eligible retry starts a fresh attempt.

Each nonempty upload chunk restarts the request body idle timer. The Gateway counts actual bytes even without Content-Length. The shared raw byte budget includes a temporary second copy during chunk assembly and retains the payload allowance through stream settlement. Process memory also includes decoding, conversion and response buffers. Each worker gets its own budget.

A 30 MiB binary image takes 40 MiB in base64 before the data URL and JSON envelope. The 64 MiB limit counts encoded bytes including multipart framing. Align reverse proxy and provider limits. JSON and protocol conversion need additional memory. Prefer file references or multipart for operations that support them.

The request byte limit is independent of the catalog context window. A 201 MiB request exceeds even the maximum configured 128 MiB. The Gateway rejects an oversized declared length before reading the body. For chunked requests it stops at the first chunk over the limit and returns `413 body_too_large` without waiting for the sender to finish. A reverse proxy or HTTP server can reject the request earlier.

Model discovery, onboarding, model edits and pricing simulations accept `context_window` from 1 through 2,147,483,647 tokens. Discovery checks the next available field if one is invalid and defaults to 128,000 if none are valid. The separate maximum output setting still permits up to 10,000,000 tokens.

## Console API (`apps/console-api`)

### Core Listener & Security

| Variable                       | Default                         | Description                                                                                                    |
| ------------------------------ | ------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `CONSOLE_HOST` (or `HOST`)     | `0.0.0.0`                       | Bind host for Developer Portal API (`:8092`)                                                                   |
| `CONSOLE_ADMIN_HOST`           | `CONSOLE_HOST`                  | Bind host for Admin Console API (`:8093`)                                                                      |
| `CONSOLE_CLIENT_PORT` (`PORT`) | `8092`                          | Developer Portal API port (`/api/v1/*`)                                                                        |
| `CONSOLE_ADMIN_PORT`           | `8093`                          | Admin Console API port (`/admin/v1/*`)                                                                         |
| `CLIENT_ORIGIN`                | `http://127.0.0.1:8092`         | Comma-separated allowed `Origin` values for CSRF enforcement on `/api/v1/*`                                    |
| `ADMIN_ORIGIN`                 | `http://127.0.0.1:8093`         | Comma-separated allowed `Origin` values for CSRF enforcement on `/admin/v1/*`                                  |
| `INSECURE_LOCAL_DEV`           | `false` (`1` in `.env.example`) | Set `0`/`false` in production HTTPS to enforce `__Host-` + `Secure` session cookies                            |
| `GATEWAY_BASE_URL`             | `http://127.0.0.1:8080`         | Internal Gateway URL used by Console Playground                                                                |
| `DB_MAX_CONNECTIONS`           | `12`                            | PostgreSQL pool size (`CONSOLE_DB_MAX_CONNECTIONS` in Docker Compose; `1–100`)                                 |
| `SESSION_TTL_SEC`              | `604800` (7 days)               | Session cookie lifetime in seconds (`300–7776000`)                                                             |
| `OAUTH_STATE_TTL_SEC`          | `300` (5 minutes)               | OAuth PKCE/state TTL in seconds (`30–1800`)                                                                    |
| `ADMIN_BOOTSTRAP_TOKEN`        | —                               | Optional shared secret required by `POST /admin/v1/quickstart/bootstrap` when creating the first `SUPER_ADMIN` |
| `ALERT_SIGNING_SECRET`         | Derived from `KEY_PEPPER`       | HMAC signing secret for outbound alert webhooks                                                                |
| `ALLOW_PRIVATE_UPSTREAM`       | `false`                         | SSRF override for channel probes and price catalog sync                                                        |
| `PRIVATE_UPSTREAM_CIDRS`       | —                               | Allowed private CIDRs for probes/webhooks                                                                      |
| `ALLOW_PRIVATE_WEBHOOKS`       | `false`                         | Allows alert webhooks to private IPs                                                                           |
| `TRUSTED_PROXY_CIDRS`          | —                               | Trusted reverse proxy CIDRs for client IP resolution and org IP allowlists                                     |
| `SMTP_HOST`                    | —                               | Enables SMTP configured fallback flag (full SMTP credentials are configured in Admin Settings)                 |

### OAuth 2.0 Providers (Optional)

| Provider | Variables                                                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub   | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, optional `GITHUB_OAUTH_REDIRECT_URI`, `GITHUB_OAUTH_AUTHORIZE_URL`, `GITHUB_OAUTH_TOKEN_URL`, `GITHUB_OAUTH_USER_URL`, `GITHUB_OAUTH_EMAILS_URL` |
| Google   | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, optional `GOOGLE_OAUTH_REDIRECT_URI`, `GOOGLE_OAUTH_AUTHORIZE_URL`, `GOOGLE_OAUTH_TOKEN_URL`, `GOOGLE_OAUTH_JWKS_URL`                            |

### Payment Providers (Optional)

Each adapter activates automatically when all its required variables are set:

| Provider        | Required Variables                                                                                                    | Optional Overrides                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Stripe**      | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`                                                                          | `STRIPE_API_BASE_URL`, `STRIPE_RETURN_URL`, `STRIPE_CANCEL_URL`                |
| **Alipay RSA2** | `ALIPAY_APP_ID`, `ALIPAY_SELLER_ID`, `ALIPAY_PRIVATE_KEY_PEM`, `ALIPAY_PUBLIC_KEY_PEM`                                | `ALIPAY_GATEWAY_URL`, `ALIPAY_NOTIFY_URL`, `ALIPAY_RETURN_URL`                 |
| **WeChat v3**   | `WECHAT_APP_ID`, `WECHAT_MCH_ID`, `WECHAT_MERCHANT_SERIAL_NO`, `WECHAT_MERCHANT_PRIVATE_KEY_PEM`, `WECHAT_API_V3_KEY` | `WECHAT_PLATFORM_PUBLIC_KEYS_JSON`, `WECHAT_API_BASE_URL`, `WECHAT_NOTIFY_URL` |
| **EPay**        | `EPAY_API_BASE_URL`, `EPAY_MERCHANT_ID`, `EPAY_MERCHANT_KEY`                                                          | `EPAY_PAYMENT_TYPE`, `EPAY_NOTIFY_URL`, `EPAY_RETURN_URL`                      |

---

## Worker (`apps/worker`)

| Variable                            | Default                   | Allowed Range / Values  | Description                                                                  |
| ----------------------------------- | ------------------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `WORKER_HEALTH_HOST` (or `HOST`)    | `0.0.0.0`                 | IP / hostname           | Bind address for `/livez`, `/readyz`, `/metrics`                             |
| `WORKER_HEALTH_PORT` (or `PORT`)    | `8082`                    | `0–65535`               | HTTP port for health and Prometheus metrics                                  |
| `WORKER_DB_MAX`                     | `8` (`4` in compose)      | `3–16`                  | PostgreSQL connection pool size (holds 1 dedicated advisory-lock connection) |
| `WORKER_LEADER_LOCK_KEY`            | `88421001`                | `1–2147483647`          | PostgreSQL advisory lock key for single-leader election                      |
| `WORKER_ORPHAN_SWEEP_MS`            | `30000`                   | `500–300000`            | Expired/orphaned Redis quota hold sweep interval (ms)                        |
| `WORKER_RECONCILE_MS`               | `60000`                   | `1000–600000`           | Redis↔PG wallet & key-spend reconciliation interval (ms)                     |
| `WORKER_ROLLUP_MS`                  | `1000`                    | `100–60000`             | Incremental `usage_daily_rollups` watermark refresh interval (ms)            |
| `WORKER_BILLING_MAINTENANCE_MS`     | `60000`                   | `1000–3600000`          | Subscription expiry, grant maintenance, partition runway check (ms)          |
| `WORKER_CHANNEL_HEALTH_MS`          | `30000`                   | `1000–300000`           | Upstream channel/key health probe & soft-budget guard interval (ms)          |
| `WORKER_ASYNC_TASKS_MS`             | `10000`                   | `500–300000`            | Async video task polling & refund reconciliation interval (ms)               |
| `WORKER_ALERTS_MS`                  | `30000`                   | `500–300000`            | Alert rule evaluation and SMTP/webhook mail delivery interval (ms)           |
| `WORKER_USAGE_MONITOR_MS`           | `60000`                   | `500–3600000`           | Anomaly usage monitor evaluation interval (ms)                               |
| `WORKER_REQUEST_LOG_RETENTION_DAYS` | `30`                      | `1–3650`                | Retention window for partitioned `inference_request_logs` (days)             |
| `WORKER_PARTITION_RUNWAY_MONTHS`    | `3`                       | `1–12`                  | Number of future monthly `usage_charges` partitions kept pre-created         |
| `WORKER_PRICING_SYNC_MS`            | `0` (off)                 | `0–86400000`            | Automated community pricing catalog sync interval (`0` disables auto-sync)   |
| `WORKER_PRICING_SYNC_SOURCE`        | —                         | `openrouter`, `litellm` | Community catalog source format                                              |
| `WORKER_PRICING_SYNC_URL`           | —                         | `https://...`           | Custom URL for pricing catalog JSON                                          |
| `WORKER_PRICING_SYNC_MARKUP_BPS`    | `0`                       | `0–1000000`             | Default customer markup in basis points (`1000` = +10%)                      |
| `ALERT_WEBHOOK_URL`                 | —                         | `http(s)://...`         | Global fallback alert webhook destination                                    |
| `ALERT_SIGNING_SECRET`              | Derived from `KEY_PEPPER` | string                  | HMAC signing key for outbound webhook payloads                               |
| `ALLOW_PRIVATE_WEBHOOKS`            | `false`                   | `true`, `false`         | Allow alert webhooks to target private/loopback addresses                    |
| `ALLOW_PRIVATE_UPSTREAM`            | `false`                   | `true`, `false`         | Allow channel health probes and pricing sync to target private addresses     |
| `PRIVATE_UPSTREAM_CIDRS`            | —                         | Comma-separated CIDRs   | Explicit private CIDR allowlist                                              |

---

## Local Tooling & Mock Providers

| Variable                  | Default                            | Description                                                       |
| ------------------------- | ---------------------------------- | ----------------------------------------------------------------- |
| `PG_TOOLS_DIRECTORY`      | Auto-detected                      | Path to PostgreSQL 17 `bin/` (`initdb`, `pg_ctl`, `psql`)         |
| `DURABILITY_REDIS_SERVER` | Auto-detected                      | Path to `redis-server` binary for local infra & durability drills |
| `MOCK_HOST`               | `127.0.0.1` (`0.0.0.0` in Compose) | Bind address for `apps/mock-providers`                            |
| `MOCK_PORT`               | `9088`                             | Port for `apps/mock-providers`                                    |
| `MOCK_CONTROL_TOKEN`      | —                                  | Bearer token required by `apps/mock-providers` `/__control/*`     |
