# Billing & Database Design

CupLLM stores all authoritative operational, catalog, identity, payment, and ledger state in a **single PostgreSQL 17 database** paired with **Redis 7/8** for low-latency quota holds, rate limiting, and epoch invalidation.

---

## 1. Single PostgreSQL 17 Schema

Migrations live exclusively in [`packages/db/src/migrations/`](../packages/db/src/migrations/) — currently **13 checksummed SQL migrations** (`0001_v6_baseline.sql` through `0013_v6_conversations_and_background.sql`) verified against `manifest.json` and embedded directly into the `stg-server` binary (`embedded.ts`).

The schema defines **53 tables** organized by domain:

| Domain                | Tables                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity & Access     | `users`, `oauth_accounts`, `sessions`, `organizations`, `org_members`, `org_invitations`, `api_keys`, `api_key_spend_buckets`, `rate_limit_overrides`                                                                                                                                                        |
| Enterprise & Controls | `enterprise_applications`, `enterprise_member_allocations`, `org_billing_profiles`, `org_routing_preferences`                                                                                                                                                                                                |
| Providers & Catalog   | `channels`, `channel_keys`, `channel_health_events`, `channel_runtime_overrides`, `models`, `model_routes`                                                                                                                                                                                                   |
| Pricing & Currencies  | `currencies`, `fx_rate_versions`, `pricing_catalog`, `price_versions`, `pricing_modifiers`, `org_pricing_overrides`, `pricing_snapshots`                                                                                                                                                                     |
| Wallet & Billing      | `wallets`, `wallet_grants`, `subscriptions`, `wallet_transactions`, `usage_charges` (monthly partitioned), `usage_charges_archived_months`, `usage_daily_rollups`                                                                                                                                            |
| Commerce & Growth     | `plans`, `payment_orders`, `payment_refunds`, `invoices`, `redeem_codes`, `redeem_code_claims`, `referral_rewards`                                                                                                                                                                                           |
| Observability & Ops   | `inference_request_logs` (monthly partitioned), `async_tasks`, `stored_responses`, `stored_response_events`, `conversations`, `conversation_items`, `provider_files`, `alert_rules`, `alert_deliveries`, `usage_monitor_findings`, `mail_jobs`, `admin_audit_logs`, `platform_settings`, `schema_migrations` |

### Hot-Partition Indexing Discipline

`public.usage_charges` is range-partitioned by month (`UTC`) and maintains a minimal index set (3 B-tree indexes + 1 BRIN index on `commit_xid`). This keeps PostgreSQL WAL volume under `900 B/req` at `27,000–30,000+ RPS` under full durability (`fsync=on`, `synchronous_commit=on`, `full_page_writes=on`) and enables O(1) `DETACH PARTITION` + `DROP TABLE` archival of cold months.

---

## 2. Multi-Currency & Exact Atom Math

All monetary amounts are represented as **64-bit signed integer atoms (`BigInt`)** — never IEEE-754 floating-point numbers:

- **`USD`**: 9 decimal places (`1 USD = 1,000,000,000` atoms)
- **`POINTS`**: 6 decimal places (`1 POINT = 1,000,000` atoms)
- **Custom currencies** (e.g. `CNY`, `EUR`, `JPY`): configurable decimal scale in `public.currencies` with versioned exact rational FX rates (`fx_rate_versions`)

Each organization selects a settlement currency (switchable while the organization has zero ledger transactions; immutable once transactions exist, enforced by a database trigger).

### Compiled Pricing Engine (`@gateway/kernel`)

All `currencies`, `fx_rate_versions`, `price_versions`, `pricing_modifiers` (including IANA timezone peak/off-peak `time_windows`, `EXCLUSIVE`/`BEST_FOR_CUSTOMER`/`MULTIPLY` stacking), and `org_pricing_overrides` compile into an immutable in-memory `CompiledRatingPlan`:

- Zero database queries during inference pre-hold estimation or final settlement
- Supports token pricing, prompt-caching read/write tiers, reasoning tokens, long-context `cliff` & `progressive` bands, multimodal matrices (images/audio/video seconds), and `min_charge`/`max_charge` bounds
- Compiles eligible linear pricing cards to exact integer `BigInt` arithmetic while preserving bit-exact parity with rational pricing

---

## 3. Quota Holds, Clamping & Micro-Batch Settlement

### Atomic Redis Lua `QuotaGuard`

Before dispatching upstream:

1. Gateway estimates worst-case request cost (`max_est_atoms`) from `CompiledRatingPlan`.
2. If remaining wallet balance, API key spend cap, or enterprise member allocation is tighter than the requested `max_tokens`, Gateway clamps outbound `max_tokens` down to what the caller can afford (respecting `MIN_CLAMPED_OUTPUT_TOKENS`), rejecting with HTTP `402` only when even the minimum cannot be funded.
3. A single atomic Redis Lua script validates and reserves holds in ZSET+HASH structures across organization balance, API key spend window (`DAILY`/`MONTHLY`/`LIFETIME`), and enterprise member sub-quota — with **30-second renewable leases** (`HOLD_TTL_MS`) renewed via a shared timer registry (`HOLD_RENEW_INTERVAL_MS`) and 5-second Gateway instance heartbeats.

### Adaptive Synchronous Micro-Batch Settlement

When an inference call finishes (or when a client disconnects mid-stream, preventing free-riding):

1. Gateway calculates exact customer charge and supplier cost from observed usage (or delivered stream output on disconnect).
2. Charges enter sharded parallel settlement lanes (`SETTLEMENT_LANES=4`, `BATCH_MAX_SIZE=256`, flush delay `1–3 ms`) that commit atomically in PostgreSQL.
3. Deductions follow strict **3-tier priority**:
   1. Active `subscriptions` (`remaining_atoms`)
   2. Active `wallet_grants` (ordered by earliest expiry first)
   3. Organization `wallets.cash_atoms`
4. PostgreSQL increments monotonic `wallets.balance_version` (and `spend_version` / `allocation_version`); Gateway releases the Redis hold and fences Redis calibration with that version so concurrent topups, refunds, and settlements can never overwrite newer state.

### Refunds, Chargebacks & Async Tasks

- **Order Refunds & Chargebacks**: `payment_refunds` claw back credited wallet funds and linked cross-organization `referral_rewards` safely without deadlocks; if clawback pushes `cash_atoms < 0`, `wallets.frozen_debt` freezes further spend until settled.
- **Async Video Tasks**: Pre-charged upon task submission; if the task transitions to `FAILED`, `TIMEOUT`, or `CANCELLED`, CupLLM issues a deterministic single `CHARGE_REFUND` back to the organization wallet.

---

## 4. Mathematical Conservation Invariants (I1–I6)

Verified continuously across integration tests, `SIGKILL` crash drills, and benchmarks via `auditBillingConservation(db, quotaGuard)` in [`packages/billing/src/conservation.ts`](../packages/billing/src/conservation.ts):

| Invariant | Definition                                                                                                                                               | Target     |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **I1**    | For every org, `wallets.cash_atoms === SUM(wallet_transactions.cash_delta_atoms)`                                                                        | `0` drift  |
| **I2**    | For every org, `SUM(wallet_grants.remaining_atoms) === SUM(wallet_transactions.grant_delta_atoms)`                                                       | `0` drift  |
| **I3**    | For every subscription, `subscriptions.remaining_atoms === SUM(wallet_transactions.sub_delta_atoms)` (and zero orphan `sub_delta_atoms`)                 | `0` drift  |
| **I4**    | Per currency: `SUM(usage_charges) + SUM(usage_charges_archived_months) === SUM(-USAGE_BATCH)` for charges & refunds, and **0 duplicate `request_id`**    | `0` drift  |
| **I5**    | Bounds checks: no negative/over-limit `remaining_atoms`, `customer_cost === sub + grant + cash`, valid refund/referral/member allocation bounds          | `0` errors |
| **I6**    | At quiescence, Redis `QuotaGuard` org balances, versions, frozen flags, key spend buckets, and member allocations match PostgreSQL with `0` active holds | `0` drift  |
