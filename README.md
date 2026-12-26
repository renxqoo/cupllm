# CupLLM

[![Release](https://img.shields.io/badge/version-0.6.0-blue)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)
[![CI](https://github.com/renxqoo/cupllm/actions/workflows/verify.yml/badge.svg)](https://github.com/renxqoo/cupllm/actions/workflows/verify.yml)
[![Runtime: Bun 1.5.0](https://img.shields.io/badge/bun-1.5.0-f9f1e1)](./.bun-version)

English | [简体中文](./README.zh-CN.md)

**CupLLM** is a high-throughput, commercial-grade LLM Gateway & Billing Platform built on **Bun 1.5.0**, **TypeScript**, **Hono v5**, **React 19**, **PostgreSQL 17**, and **Redis 7/8**.

Designed for **3-minute self-hosted deployment**, **zero-error compatibility with modern coding agents** (Claude Code, Codex, Cursor, Cline, and official SDKs), and **provable financial conservation** (**I1–I6 === 0 atoms drift**) under full PostgreSQL durability (`fsync=on`, `synchronous_commit=on`, `full_page_writes=on`) at **30,000+ RPS**.

---

## Highlights

- **3-Minute Quickstart & 3-Subdomain Topology**: One `docker compose up -d` boots PostgreSQL 17, Redis 7, a single-image backend (`gateway`, `console-api`, `worker`), both React SPAs, and Caddy with strict subdomain isolation:
  - `api.<domain>` → `gateway:8080` (public inference `/v1/*`, `/v1beta/models/*`)
  - `app.<domain>` → `front-client` + `console-api:8092` (developer portal `/api/v1/*`)
  - `admin.<domain>` → `front-admin` + `console-api:8093` (admin console `/admin/v1/*`)
- **30 Built-In Pure-TS Provider Presets & Smart Routing**: Multi-key channel pools with per-key 429 cooldown isolation, 4 routing strategies (`priority`, `cost`, `latency`, `throughput`), OpenRouter-compatible routing extensions (`models[]`, `:floor`, `:nitro`, `:thinking`, `provider.order`, `provider.only`, `provider.ignore`, `provider.zdr`, `provider.data_collection`), pre-first-byte lossless failover, pure-TS PII guard, and community price catalog sync (`openrouter` / `litellm`).
- **Zero-Error Agent & SDK Compatibility (`56/56` Matrix)**: Verified protocol fidelity across **Claude Code** (`/v1/messages`, 5m & 1h prompt caching, extended thinking + `signature`, streaming tool use, `count_tokens`, `anthropic-beta`), **Codex** (`/v1/responses`, reasoning items, streaming `function_call`, strict structured outputs, `input_tokens`), **Cursor / Cline / OpenAI Chat**, **Gemini / Multimodal**, and **OpenRouter ecosystem & async videos**, including cross-protocol translation and verbatim upstream 400/422 preservation.
- **Provable Billing Consistency (`I1–I6 === 0`)**: Atomic Redis Lua ZSET+HASH quota holds (30s renewable leases + gateway heartbeats), monotonic `balance_version` fencing, adaptive synchronous PostgreSQL micro-batch settlement, upstream `max_tokens` budget clamping, client-disconnect anti-free-riding, and O(1) verified cold-month partition archival & drop.
- **Complete Commercialization Out of the Box**: Multi-currency settlement (`USD` at 9 decimals, `POINTS` at 6 decimals, plus custom currencies & FX versions), **GitHub & Google OAuth 2.0** (PKCE + anti-pre-registration hijack + strict `__Host-` cookies & `Origin`/`Sec-Fetch-Site` CSRF), unified Payment SPI (**Stripe**, **Alipay RSA2**, **WeChat Pay v3**, **EPay** active order verification), subscriptions, tiered deduction (`subscription → earliest-expiry grant → cash`), refunds & chargeback clawbacks, invoices, redeem codes, enterprise member sub-quotas, and cross-currency referral rewards.

---

## 3-Minute Docker Quickstart

```sh
git clone https://github.com/renxqoo/cupllm.git
cd cupllm
cp .env.example .env
# Edit .env to replace POSTGRES_PASSWORD, ENCRYPTION_KEYS, and KEY_PEPPER before production use
docker compose up -d
```

Once healthy (~12s on prebuilt images):

| Surface          | Local Default URL              | Purpose                                                                                   |
| ---------------- | ------------------------------ | ----------------------------------------------------------------------------------------- |
| Admin Console    | `http://admin.localhost:8088`  | 60-second setup wizard, channel pools, pricing sync, orders, refunds, gross margin        |
| Developer Portal | `http://app.localhost:8088`    | Self-service signup / OAuth, Playground, API keys, usage, topups, subscriptions, invoices |
| Inference API    | `http://api.localhost:8088/v1` | OpenAI Chat / Responses, Anthropic Messages, Gemini, Embeddings, Images, Audio, Videos    |

For production HTTPS with automatic Caddy TLS, bare-metal systemd units, and PostgreSQL least-privilege roles, see the [Deployment Guide](./docs/deployment.md) and [Configuration Reference](./docs/configuration.md).

### Connect Coding Agents & SDKs

```sh
# Claude Code
export ANTHROPIC_BASE_URL="http://api.localhost:8088"
export ANTHROPIC_API_KEY="sk_live_your_key"
claude

# OpenAI Codex / OpenAI-compatible SDKs (Cursor, Cline, Python/TS SDK)
export OPENAI_BASE_URL="http://api.localhost:8088/v1"
export OPENAI_API_KEY="sk_live_your_key"
```

See [Client & Agent Integration](./docs/client-integration.md) for Anthropic, OpenAI, Gemini, cross-protocol translation, and OpenRouter-compatible metadata examples.

---

## Verified Full-Durability Performance

Measured on **Apple M4 (10C / 16 GiB)** with **Bun 1.5.0**, isolated **PostgreSQL 17.9** (`fsync=on`, `full_page_writes=on`, `synchronous_commit=on`, `wal_compression=lz4`), and isolated **Redis 8.4.0** enabled on every load scenario. Full methodology and all A–G acceptance results are documented in [docs/performance/v6-verification.md](./docs/performance/v6-verification.md).

| Scenario                           | Setup                                                                             | Target                                                | Measured                                                                      | Conservation (I1–I6) |
| ---------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------- |
| **C1. Low-Concurrency Latency**    | 1x GW + Redis, 32 orgs @ 32 conc (5s)                                             | P50 `<= 3.50 ms`, P99 `<= 8.00 ms`                    | P50 **`2.57 ms`**, P99 **`4.43 ms`** (`12,240 RPS`, `0` err)                  | `0` drift            |
| **C2. Single-Node Peak & WAL**     | 1x GW + Redis, 32 orgs @ 1,024 conc (5s)                                          | `>= 15,000 RPS`, WAL `<= 900 B/req`                   | **`20,349 RPS`**, WAL **`706.9 B/req`** (`0` err)                             | `0` drift            |
| **C3. Dual-Node Scaling**          | 2x GW + Redis (`tenant_affinity=1`), 32 orgs @ 1,024 conc (5s)                    | `>= 22,000 RPS`, WAL `<= 900 B/req`                   | **`30,791 RPS`**, WAL **`705.7 B/req`** (`0` err)                             | `0` drift            |
| **C4. Capped Keys + Hotspot Skew** | 1x GW + Redis, 100 `DAILY` keys + 25% 2-hotspot @ 512 conc (5s)                   | `>= 14,000 RPS`, P99 `<= 50 ms`, WAL `<= 1,100 B/req` | **`19,157 RPS`**, P99 **`38.91 ms`**, WAL **`882.3 B/req`** (`0` err)         | `0` drift            |
| **C5. 60s Commercial Soak**        | 2x GW + Worker + Redis, 100 `DAILY` keys + 25% skew + 150ms upstream @ 2,048 conc | `0` err, `0` dups, `tail_drift_ratio <= 1.25`         | **`779,722` reqs**, **`12,960 RPS`**, drift **`0.989`** (`0` err, `0` dups)   | `0` drift            |
| **C6. O(1) Cold-Month Drop**       | 100,000 cold rows (50k USD + 50k POINTS), archive + tamper + drop                 | `<= 500 ms`, `100%` tamper reject, I4 `=== 0`         | **`172.6 ms`** total (**`93.6 ms`** SQL `DETACH+DROP`), `3/3` tamper rejected | `0` drift            |

- **Idle Container Footprint (A3)**: `68.85 MiB` app stack (`gateway` + `console-api` + `worker` + `caddy`), `157.66 MiB` full 6-container stack including PG 17 + Redis 7.
- **SIGKILL Crash Recovery (B6)**: `16/16` in-flight holds swept in `5.10 s` with `0` leaked reservations and `0` free-riding on mid-stream client disconnect.

---

## Architecture

```mermaid
flowchart LR
  Agents["Claude Code / Codex / Cursor / SDKs"] --> Api["api.&lt;domain&gt; (Caddy)"] --> GW["apps/gateway (:8080)"]
  Dev["Developer Browser"] --> App["app.&lt;domain&gt; (Caddy)"] --> FrontClient["apps/front-client"]
  App --> ConsoleC["apps/console-api (:8092)"]
  Admin["Admin Browser"] --> Adm["admin.&lt;domain&gt; (Caddy)"] --> FrontAdmin["apps/front-admin"]
  Adm --> ConsoleA["apps/console-api (:8093)"]
  GW --> Redis[("Redis 7/8")]
  GW --> PG[("PostgreSQL 17 (Single DB)")]
  ConsoleC --> PG
  ConsoleA --> PG
  ConsoleC --> Redis
  Worker["apps/worker (:8082)"] --> PG
  Worker --> Redis
```

### Repository Layout

- `apps/gateway` — Stateless public inference data plane (`/v1/*`, `/v1beta/models/*`, `/livez`, `/readyz`, `/metrics`)
- `apps/console-api` — Dual-port commercial control plane (developer API `:8092`, admin API `:8093`)
- `apps/worker` — PG advisory-lock leader background worker (orphan hold sweep, Redis↔PG reconcile, incremental daily rollups, health probes, price sync, partition runway)
- `apps/front-client` / `apps/front-admin` — Independent React 19 SPAs (Vite, Vitest, Playwright, ESLint)
- `apps/mock-providers` — Multi-protocol local development & compatibility test upstream
- `packages/ai` — Zero-dependency protocol translation, streaming parsers, and upstream request planning
- `packages/kernel` — Pure exact rational pricing & multi-currency atom math
- `packages/contracts` — Shared Zod HTTP contracts, error codes, and public inference route registry
- `packages/runtime` — HTTP/1.1 connection pool, SSRF guard, versioned AES-256-GCM keyring, AWS SigV4 / GCP Vertex auth, lifecycle
- `packages/db` — Single PostgreSQL 17 schema (13 checksummed migrations, 53 tables), Drizzle schema, monthly partitions & verified archive drop
- `packages/billing` — Redis Lua ZSET+HASH `QuotaGuard`, adaptive micro-batch settlement, wallet mutations, `auditBillingConservation`
- `packages/payments` — Unified Payment SPI (`stripe`, `alipay`, `wechat`, `epay`), invoices, and referral payouts
- `packages/providers` — 30 built-in pure-TS provider presets, pure-TS PII guard, moderation webhook client, community price catalog parser
- `packages/console-ui` — Shared UI components, forms, tables, and API error helpers for both frontends

---

## Native Development & Verification

Prerequisites: **Bun 1.5.0**, **PostgreSQL 17**, and **Redis 7/8**.

```sh
bun install
bun run setup:local
bun run infra:up
bun run db:migrate
bun run dev
```

Run the verification and benchmark suites:

```sh
# Full backend CI gate: typecheck, lint, fmt, OpenAPI, unit, compatibility,
# real PG+Redis integration, build, artifact check & SIGKILL durability drill
bun run verify

# Frontend workspaces
bun run --cwd packages/console-ui typecheck
bun run --cwd apps/front-client test
bun run --cwd apps/front-admin test

# Full-durability performance certification (C1-C6)
bun run bench:prod
```

---

## Documentation

Browse the complete [Documentation Index](./docs/README.md):

| Guide                                                                    | Description                                                                   |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| [Deployment Guide](./docs/deployment.md)                                 | Docker Compose HTTPS, Caddy 3-subdomain TLS, systemd, PG 17 roles & Redis     |
| [Configuration Reference](./docs/configuration.md)                       | Complete environment variable reference across all services, OAuth & payments |
| [Client & Agent Integration](./docs/client-integration.md)               | Claude Code, Codex, Cursor, Cline, OpenAI / Anthropic / Gemini SDKs           |
| [Providers & Smart Routing](./docs/providers-and-routing.md)             | All 30 presets, routing strategies, OpenRouter extensions, PII guard & sync   |
| [API Reference](./docs/api-reference.md)                                 | Public inference, Developer Portal & Admin APIs, headers, errors & OpenAPI    |
| [Architecture Overview](./docs/architecture.md)                          | Topology, request/settlement lifecycle, package DAG & architectural guards    |
| [Billing & Database Design](./docs/billing-and-database.md)              | Single PG 17 schema, multi-currency pricing, QuotaGuard & I1–I6 conservation  |
| [Operations & Runbook](./docs/operations.md)                             | Prometheus/Alertmanager rules, cold-month archival, key rotation & recovery   |
| [Development & Testing Guide](./docs/development.md)                     | Native setup, scripts, `stg-server` CLI, testing matrix & benchmarks          |
| [Verification & Benchmark Report](./docs/performance/v6-verification.md) | Full-durability C1–C6 benchmarks and A–G acceptance evidence                  |
| [OpenAPI Specification](./docs/openapi.json)                             | Machine-readable HTTP contract                                                |

---

## Contributing, Security & Community

- **Contributing**: See [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
- **Security**: Report vulnerabilities privately via [SECURITY.md](./SECURITY.md) — never open public issues for security bugs.
- **Support**: See [SUPPORT.md](./SUPPORT.md) for troubleshooting guides and issue templates.
- **Changelog**: See [CHANGELOG.md](./CHANGELOG.md) for release notes.

---

## License

CupLLM is licensed under the [MIT License](./LICENSE).
