# Architecture Overview

CupLLM (`0.6.0`) uses a **single-database, stateless-gateway, three-subdomain** architecture engineered for high throughput (`30,000+ RPS` under full PostgreSQL durability), strict tenant and origin isolation, and provable financial conservation (**I1–I6 === 0 atoms drift**).

---

## Runtime Topology

All three backend services (`gateway`, `console-api`, and `worker`) are packaged into a single prebuilt binary (`/app/dist/bin/stg-server`) and share one **PostgreSQL 17** database and one **Redis 7/8** instance. **Caddy** enforces strict 3-subdomain routing and serves the two standalone React SPAs (`front-client` and `front-admin`).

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

### Subdomain Isolation

| Subdomain        | Upstream / Static Root                   | Exposed Paths                                    | Blocked Paths                                |
| ---------------- | ---------------------------------------- | ------------------------------------------------ | -------------------------------------------- |
| `api.<domain>`   | `gateway:8080`                           | `/v1/*`, `/v1beta/models/*`, `/livez`, `/readyz` | Everything else (`404`)                      |
| `app.<domain>`   | `/srv/front-client` + `console-api:8092` | `/api/v1/*`, `/livez`, `/readyz`, SPA routes     | `/admin/*`, `/v1/*`, `/v1beta/*`, `/metrics` |
| `admin.<domain>` | `/srv/front-admin` + `console-api:8093`  | `/admin/v1/*`, `/livez`, `/readyz`, SPA routes   | `/api/*`, `/v1/*`, `/v1beta/*`, `/metrics`   |

Prometheus `/metrics` endpoints are never exposed through Caddy; scrape them directly on private interfaces (`gateway:8080`, `worker:8082`, `console-api:8093`).

### Multi-Core & Horizontal Scaling

- **Single-host multi-worker (`GATEWAY_WORKERS`)**: On Linux, set `GATEWAY_WORKERS=<N|auto>` (`1–64`) so the gateway supervisor spawns `N` worker processes bound to the same port with `reusePort: true` for kernel-level socket distribution. Each worker receives a distinct `GATEWAY_INSTANCE_ID` (`<instanceId>-w1..wN`) for independent Redis hold heartbeats and orphan-hold recovery; size `DB_MAX_CONNECTIONS` per worker against PostgreSQL `max_connections`.
- **Multi-instance / macOS horizontal scaling**: Across hosts (or on macOS where `SO_REUSEPORT` load distribution differs from Linux), run multiple Gateway instances behind tenant-affinity routing (partitioning tenants consistently across nodes) to avoid cross-node PostgreSQL wallet lock contention and scale throughput linearly.

---

## Inference & Settlement Lifecycle

The gateway hot path avoids synchronous database reads by compiling catalog routes and pricing plans into immutable in-memory snapshots (`CompiledCatalogSnapshot` and `CompiledRatingPlan`), refreshed via Redis pub/sub epochs and periodic polling.

Streaming and unary responses use a **full dual-channel delivery and asynchronous settlement architecture with bounded backpressure** to keep user-facing delivery off the synchronous storage path while preserving PostgreSQL as the strongly consistent ledger and maintaining conservation (**I1–I6 === 0**):

- **User delivery channel**: Evaluates zero-I/O hold coverage (`isCoveredByHold`) against the live in-memory `HoldLedger` (tracking monotonic authorized cost/segment watermarks and a pessimistic `pendingShrinkCeilingAtoms` bound during in-flight input-hold shrinks). While cumulative cost (including segmented output generation bounds) fits within the effective admitted hold, SSE frames are delivered directly to the client without waiting on Redis or PostgreSQL. Whenever cumulative cost exceeds the effective hold, delivery synchronizes on `checkpoints.save()` (bypassing the background throttle) to expand the Redis hold and persist the checkpoint before releasing further output.
- **Background checkpoint channel (short-stream skip & transient jitter tolerance)**: Triggered asynchronously (`checkpoints.notify()`) with at most one in-flight write per stream. The first covered notification records `firstNotifyAtMs` and waits the `min(100 ms, intervalMs)` throttle window: short streams completing in `<100 ms` cancel the timer on `close()` with **0 intermediate checkpoints** and proceed directly to final settlement, while long streams (`>=100 ms`) persist their first cumulative recovery anchor at `100 ms` and coalesce subsequent covered updates via latest-wins at ≤100 ms cadence with an idle `unref` timer renewing the hold lease. Uncovered hold expansions (`checkpoints.save()`) and service-relay first-byte checkpoints execute synchronously without the 100 ms delay and fail immediately on the first error. During covered background checkpoints, `HOLD_EXHAUSTED` trips delivery immediately, whereas transient storage failures (`billing_unavailable`) retry up to 3 consecutive failures at the `min(100 ms, intervalMs)` throttle cadence (reporting `stream_checkpoint_retry`) before tripping the stream and aborting subsequent delivery.
- **Bounded asynchronous final settlement & automatic backpressure**: Admission already locks funds via an atomic Redis hold. On unary completion or after closing the stream checkpoint channel (`checkpoints.close()` clears timers and drains at most one in-flight checkpoint), when PostgreSQL is healthy and in-flight settlement backlog is below the bounded watermark (`settlementBatcher.acceptsAsyncDelivery() === true`, i.e., `!dbProbe.isDown() && pendingCount < max(1024, maxBatchSize * lanes)`), Gateway waits for the first of a committed wallet result and a recovery acknowledgment. Recovery acknowledgment requires a successful Redis journal write and an accepted PostgreSQL pending row for the same request, organization and charge. Each batch member needs its own receipt. A failed or skipped write leaves the answer waiting for durable renewal or wallet commit. The two paths use atomic Redis AOF finalization (`RECORD_FINAL_BATCH`: durable pending-settlement journal write plus immediate release of 4-dimension concurrency, 2-phase TPM refund, and shrinking/pinning the active hold to exact `actualCostAtoms` with `weight=0` — or `CHECKPOINT_BATCH` + `savePendingBatch` ownership confirmation + `finalizeHolds` for checkpointed streams). The pending-record write is independent of the wallet transaction. A slow pending-record write can delay asynchronous delivery. Redis admission balances, concurrency slots, and TPM counters are therefore immediately exact before HTTP 200 is returned, while PostgreSQL ledger visibility (`usage_charges`, `wallets.cash_atoms`, `/v1/generation`) converges asynchronously within ~1–15 ms via adaptive micro-batches, followed by monotonic `balance_version` Redis calibration, recovery journal cleanup, metrics/system event recording, hold-renewal stop, and full drain on graceful shutdown (`gateway.close()`). If Redis journaling fails, stream ownership (`savePendingBatch`) fails, PostgreSQL is marked down (`dbProbe.isDown()`), or `pendingCount >= maxAsyncPending`, Gateway automatically falls back to synchronous PostgreSQL commit / backpressure (returning HTTP `503` or an SSE error frame if unrecorded settlement fails, and preserving any journal- or recovery-owned hold).

```mermaid
sequenceDiagram
  participant Client as Client / Coding Agent
  participant GW as apps/gateway
  participant Redis as Redis QuotaGuard
  participant Up as Upstream Provider
  participant PG as PostgreSQL 17

  Client->>GW: POST /v1/chat/completions (or /v1/messages, /v1/responses, /v1beta/models/*)
  GW->>GW: Authenticate API key (cached) & check IP allowlist / rate limits
  GW->>GW: Parse routing extensions, select candidate pool, estimate max hold & clamp max_tokens
  GW->>Redis: Atomic Lua ZSET+HASH hold (org balance, key cap, member quota)
  GW->>Up: Translate protocol & dispatch upstream request
  alt Pre-first-byte retryable error (429/5xx)
    GW->>GW: Apply per-key cooldown & lossless failover to next key/channel
    GW->>Up: Retry on next candidate
  end
  Up-->>GW: Unary response or SSE stream (renew hold lease every 10s)
  loop Dual-channel metered stream delivery
    alt Cumulative cost covered by active hold (zero-I/O check)
      GW-->>Client: Deliver SSE frames immediately (non-blocking)
      GW--)Redis: Async latest-wins checkpoint (<=100ms throttle; <100ms short streams skip intermediate checkpoints, <=1 in-flight/stream); retry transient storage errors up to 3 consecutive failures before aborting
      GW--)PG: Persist latest cumulative snapshot in pending_settlements (>=100ms streams)
    else Cumulative cost exceeds active hold
      GW->>Redis: Synchronous hold top-up & cumulative checkpoint
      GW->>PG: Persist cumulative charge in pending_settlements
      GW-->>Client: Deliver frames only after hold expansion succeeds
    end
  end
  GW->>GW: Close checkpoints & drain <=1 in-flight checkpoint before final submit
  alt PG healthy & pendingCount < maxAsyncPending & Redis/stream journal ok (acceptsAsyncDelivery = true)
    GW->>Redis: Atomic RECORD_FINAL_BATCH (durable AOF journal + release 4-dim concurrency/TPM + pin hold to actualCostAtoms, weight=0)
    GW->>PG: Upsert pending_settlements and check each returned request
    GW--)PG: Concurrent wallet and usage_charges transaction
    GW-->>Client: Deliver body or terminal DONE on accepted pending row or wallet commit
    GW--)Redis: Remove weight=0 hold & calibrate monotonic balance_version (drained on graceful shutdown)
  else Redis journal failed, stream ownership failed, databaseDown, or pendingCount >= maxAsyncPending
    GW->>PG: Synchronous micro-batch settlement / ownership confirmation (503 / SSE error on unrecorded failure)
    GW->>Redis: Calibrate committed balances or keep recovery-owned holds
    GW-->>Client: Deliver only on durable confirmation, otherwise 503 or SSE billing error
  end
```

---

## Applications (`apps/`)

| App                   | Port(s)           | Responsibility                                                                                                                            |
| --------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/gateway`        | `:8080`           | Stateless public inference data plane, protocol translation, smart routing, Redis quota holds, adaptive micro-batch settlement, metrics   |
| `apps/console-api`    | `:8092`, `:8093`  | Dual-port commercial control plane: developer portal API (`/api/v1/*`) and admin API (`/admin/v1/*`), OAuth 2.0, payments, billing        |
| `apps/worker`         | `:8082`           | PostgreSQL advisory-lock leader running orphan hold sweeps, Redis↔PG reconciliation, daily rollups, health probes, price sync, partitions |
| `apps/front-client`   | SPA (`:5174` dev) | Developer portal (React 19, Vite, TanStack Router/Query): model marketplace, Playground, API keys, usage, topups, subscriptions, invoices |
| `apps/front-admin`    | SPA (`:5173` dev) | Platform admin console: 60s setup wizard, channel pools, model catalog, pricing rules, orders/refunds, margin analytics, audit logs       |
| `apps/mock-providers` | `:9088`           | Standalone multi-protocol mock upstream (`hono`-only dependency) used by local development and compatibility/integration tests            |

---

## Shared Libraries (`packages/`)

Workspace dependencies form a strictly acyclic DAG enforced by [`tests/unit/architecture.test.ts`](../tests/unit/architecture.test.ts):

```mermaid
flowchart TD
  ai["@gateway/ai (zero internal deps)"]
  kernel["@gateway/kernel (pure math, zero I/O)"]
  contracts["@gateway/contracts (Zod schemas & routes)"]
  runtime["@gateway/runtime (HTTP pool, keyring, SigV4/Vertex, headers)"]
  db["@gateway/db (PG 17 migrations, Drizzle, partitions, archive)"]
  billing["@gateway/billing (QuotaGuard Lua, micro-batch settlement, I1–I6)"]
  payments["@gateway/payments (Stripe, Alipay, WeChat, EPay, invoices)"]
  providers["@gateway/providers (31 presets, PII guard, probes, price sync)"]
  ui["@gateway/console-ui (shared React UI primitives & form/table kit)"]

  kernel --> ai
  contracts --> kernel
  contracts --> ai
  runtime --> kernel
  runtime --> contracts
  runtime --> ai
  db --> kernel
  db --> contracts
  billing --> kernel
  billing --> contracts
  billing --> db
  payments --> kernel
  payments --> contracts
  payments --> db
  payments --> billing
  payments --> runtime
  providers --> kernel
  providers --> contracts
  providers --> ai
  providers --> runtime
  ui --> kernel
  ui --> contracts
  ui --> ai
```

### Package Boundaries

- **`packages/ai`**: Pure protocol translation (Chat, Responses, Messages, Gemini), SSE parsers, tool/thinking bridge, declarative provider execution engine, and `@gateway/ai/playground`. Zero `@gateway/*` dependencies; no vendor names, model names, upstream URLs, or money math. Exposes only `.`, `./values`, and `./playground`.
  - `src/protocol/` has one directory per wire protocol (`chat/`, `responses/`, `messages/`, `gemini/`). They never import each other. Each one converts to and from the neutral model in `ir/`, and declares its limits as data. `convert/` runs the conversion through codec tables without comparing protocol names, `shared/` holds rules several protocols use, and `native/` relays same-protocol traffic. Adding a protocol means adding one directory and registering its codecs. See [Protocol Compatibility](./protocol-compatibility.md).
- **`packages/kernel`**: Pure exact rational pricing engine (`CompiledRatingPlan`) and `USD`/`POINTS`/custom-currency integer atom math. Zero I/O (`node:`, `bun`, `fetch`, timers, `process` are forbidden).
- **`packages/contracts`**: Shared Zod schemas, `GatewayError`, public inference path registry (`publicInferencePaths`), and console DTO types.
- **`packages/runtime`**: HTTP/1.1 connection transport, SSRF IP/CIDR guard, versioned AES-256-GCM encryption keyring, AWS SigV4 and GCP Vertex OAuth signing, `applyApiSecurityHeaders`, and graceful shutdown `Lifecycle`.
- **`packages/db`**: Single PostgreSQL 17 schema (16 checksummed migrations embedded in the binary), Drizzle definitions, pool presets, monthly partition runway helpers, and verified cold-month archival/drop.
- **`packages/billing`**: Redis Lua ZSET+HASH `QuotaGuard` (the in-memory version is a test double; services require Redis), adaptive micro-batch settlement with bounded async delivery backpressure, tiered wallet mutations, and `auditBillingConservation` (I1–I6).
- **`packages/payments`**: Unified Payment SPI (`stripe`, `alipay`, `wechat`, `epay`), invoice generation, redeem codes, and cross-currency referral rewards.
- **`packages/providers`**: 31 built-in pure-TS provider presets, pure-TS PII guard, moderation webhook client, channel/balance probes, async task polling, and OpenRouter/LiteLLM pricing catalog parsers.
- **`packages/console-ui`**: Shared UI components, forms, tables, and HTTP/error helpers used by both `front-client` and `front-admin`.

---

## Automated Architecture Guards

Architectural rules are verified on every commit by `tests/unit/architecture.test.ts` and `scripts/lint-stg-plugin.mjs`:

- **Acyclic workspace and inference-stage dependency graphs**
- **Strict app import restrictions** (e.g., `gateway` and `worker` cannot import `drizzle-orm` directly or `@gateway/payments`; only `gateway` and `providers` may import full `@gateway/ai`)
- **Single source of truth** for public inference paths (`@gateway/contracts`) and public console routes (`PUBLIC_CLIENT_ROUTES`, `PUBLIC_ADMIN_ROUTES`)
- **Fail-closed security headers** exclusively via `applyApiSecurityHeaders` (no HTTP/1.0 `Pragma` headers)
- **Data vs. presentation separation**: No CJK literals or locale regexes in backend code; frontend error handling maps structured `error.code` + `details` rather than sniffing `error.message`
- **Migration integrity**: Every `.sql` file in `packages/db/src/migrations/` must match its SHA-256 checksum in both `manifest.json` and `embedded.ts`
- **Production config validation**: All `infra/*.example.env` templates are tested against `loadGatewayConfig`, `loadConsoleConfig`, and `loadWorkerConfig` under `NODE_ENV=production`
