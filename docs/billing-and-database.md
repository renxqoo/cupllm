# Billing & Database Design

CupLLM stores all authoritative operational, catalog, identity, payment, and ledger state in a **single PostgreSQL 17 database** paired with **Redis 7/8** for low-latency quota holds, rate limiting, and epoch invalidation.

---

## 1. Single PostgreSQL 17 Schema

Migrations live exclusively in [`packages/db/src/migrations/`](../packages/db/src/migrations/) — currently **22 checksummed SQL migrations** (`0001_v6_baseline.sql` through `0022_v6_refund_receipts.sql`) verified against `manifest.json` and embedded directly into the `stg-server` binary (`embedded.ts`).

The schema defines **61 tables including the migration ledger** organized by domain:

| Domain                | Tables                                                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Identity & Access     | `users`, `oauth_accounts`, `sessions`, `auth_fallback_states`, `organizations`, `org_members`, `org_invitations`, `api_keys`, `api_key_spend_buckets`, `rate_limit_overrides`                                                                                                                                                                          |
| Enterprise & Controls | `enterprise_applications`, `enterprise_member_allocations`, `org_billing_profiles`, `org_routing_preferences`                                                                                                                                                                                                                                          |
| Providers & Catalog   | `channels`, `channel_keys`, `channel_health_events`, `channel_runtime_overrides`, `models`, `model_routes`, `api_services`, `api_service_channels`, `api_service_endpoints`                                                                                                                                                                            |
| Pricing & Currencies  | `currencies`, `fx_rate_versions`, `price_versions`, `pricing_modifiers`, `org_pricing_overrides`, `pricing_snapshots`                                                                                                                                                                                                                                  |
| Wallet & Billing      | `wallets`, `wallet_grants`, `subscriptions`, `wallet_transactions`, `pending_settlements`, `usage_charges` (monthly partitioned), `usage_charges_archived_months`, `usage_daily_rollups`                                                                                                                                                               |
| Commerce & Growth     | `plans`, `payment_orders`, `payment_refunds`, `payment_refund_receipts`, `invoices`, `redeem_codes`, `redeem_code_claims`, `referral_rewards`                                                                                                                                                                                                          |
| Observability & Ops   | `inference_request_logs` (monthly partitioned), `async_tasks`, `stored_responses`, `stored_response_events`, `conversations`, `conversation_items`, `provider_files`, `alert_rules`, `alert_deliveries`, `usage_monitor_findings`, `system_events`, `system_event_receipts`, `mail_jobs`, `admin_audit_logs`, `platform_settings`, `schema_migrations` |

### Hot-Partition Indexing Discipline

`public.usage_charges` is range-partitioned by month (`UTC`) and maintains a minimal index set (3 B-tree indexes + 1 BRIN index on `commit_xid`). Cold months can be detached and dropped by partition. Historical WAL measurements below `900 B/req` predate the durable pending-settlement writes. See the [settlement benchmark](performance/settlement-persistence.md) for a comparison with durable Redis, including the cost of each stream checkpoint. The [longer mixed-load study](performance/settlement-latency.md) separates JSON and SSE latency under contention. Measure the deployed stream mix and checkpoint frequency before sizing production storage.

---

## 2. Multi-Currency & Exact Atom Math

All monetary amounts are represented as **64-bit signed integer atoms (`BigInt`)** — never IEEE-754 floating-point numbers:

- **`USD`**: 9 decimal places (`1 USD = 1,000,000,000` atoms)
- **`POINTS`**: 6 decimal places (`1 POINT = 1,000,000` atoms)
- **Custom currencies** (e.g. `CNY`, `EUR`, `JPY`): configurable decimal scale in `public.currencies` with versioned exact rational FX rates (`fx_rate_versions`)

Each organization selects a settlement currency (switchable while the organization has zero ledger transactions; immutable once transactions exist, enforced by a database trigger).

### Compiled Pricing Engine (`@gateway/kernel`)

All `currencies`, `fx_rate_versions`, `price_versions`, `pricing_modifiers` (including IANA timezone peak/off-peak `time_windows`, `EXCLUSIVE`/`BEST_FOR_CUSTOMER`/`MULTIPLY` stacking), and `org_pricing_overrides` compile into an immutable in-memory `CompiledRatingPlan`:

- The compiled plan evaluates estimates and prices without a database round trip. Final settlement writes the ledger in PostgreSQL.
- Supports token pricing, prompt-caching read/write tiers, reasoning tokens, long-context `cliff` & `progressive` bands, multimodal matrices (images/audio/video seconds), and `min_charge`/`max_charge` bounds
- Bills cache reads and writes at the normal input rate when a rate card has no price for them. Set the rate to `0` to make them free. Formula cards charge only what their expression names
- Compiles eligible linear pricing cards to exact integer `BigInt` arithmetic while preserving bit-exact parity with rational pricing

---

## 3. Quota Holds, Clamping & Micro-Batch Settlement

### Atomic Redis Lua `QuotaGuard`

Before dispatching upstream, routes whose model has no customer price for the operation are dropped. If none is left, the request fails with `422` `model_not_priced` and nothing is sent upstream. A price of `0` is a price. When a modifier selects an upstream account, eligibility and the reservation quote use that account's price. Settlement reuses the admitted candidate's snapshot. A temporarily unavailable nominal primary can still supply the subsidy baseline without being dispatched.

1. Gateway computes the worst-case request cost (`max_est_atoms`) from `CompiledRatingPlan`. The input bound counts each kind of character conservatively. It is separate from `estimatedInputTokens`, which rate limits and formulas use. Cache write prices count only when the request can cause such writes.
   - **Measured conversations** (`reservation_session_evidence_mode`): when a request continues a conversation that was already answered, the input the provider measured last time replaces the estimate. Redis keeps keyed digests and token counts for 24 hours, never content.
   - **Output segments** (`reservation_output_segment_tokens`): a stream that cannot contain hidden reasoning first holds one segment, then grows as it runs. Models without a reasoning profile hold their whole output limit.
   - **Expected cache hits** (`reservation_cache_mode`): the saving from an expected cache hit is left out of the organization hold and registered as overdraft instead. The registered total never exceeds the overdraft limit of the organization. API key and member limits still count the full cost. After a miss, the organization holds in full until `reservation_cache_recover_hits` hits in a row.
2. If remaining wallet balance, API key spend cap, or enterprise member allocation is tighter than the requested `max_tokens`, Gateway clamps outbound `max_tokens` down to what the caller can afford (respecting the `reservation_min_output_tokens` platform setting), rejecting with HTTP `402` only when even the minimum cannot be funded.
3. Each request has its own hold, visible to every Gateway even during bursts. An atomic Redis Lua script validates and reserves holds in ZSET+HASH structures across organization balance, API key spend window (`DAILY`/`MONTHLY`/`LIFETIME`), and enterprise member sub-quota — with **30-second renewable leases** (`HOLD_TTL_MS`) renewed via a shared timer registry (`HOLD_RENEW_INTERVAL_MS`) and 5-second Gateway instance heartbeats.

**Overdraft limit.** It is `0` unless an operator sets `overdraft_limit_by_currency` or a limit on the organization. The platform limit is also capped at `overdraft_topup_ratio_bps` of the cash the organization topped up at least `overdraft_topup_hold_days` ago, minus refunds. Bonuses, redeem codes, subscriptions, and operator adjustments do not count. An organization with a chargeback has no overdraft, and no limit exceeds the equivalent of $10. When new debt on the platform reaches `overdraft_daily_new_debt_limit_usd_atoms` in one UTC day, all overdrafts stop until the next day.

For a linked top-up, the eligible principal is the original wallet credit less `payment_orders.refunded_credit_atoms`. A clawback of a spent reward does not reduce this principal again. The original top-up timestamp determines maturity. A chargeback still disqualifies the organization.

### Adaptive Synchronous Micro-Batch Settlement

When an inference call finishes (or when a client disconnects mid-stream, preventing free-riding):

1. Gateway calculates exact customer charge and supplier cost from observed usage (or delivered stream output on disconnect).
2. Charges enter sharded parallel settlement lanes (`SETTLEMENT_LANES=4`, `BATCH_MAX_SIZE=256`, flush delay `1–3 ms`) that commit atomically in PostgreSQL.
3. Deductions follow strict **3-tier priority**:
   1. Active `subscriptions` (`remaining_atoms`)
   2. Active `wallet_grants` (ordered by earliest expiry first)
   3. Organization `wallets.cash_atoms`
4. PostgreSQL increments monotonic `wallets.balance_version` (and `spend_version` / `allocation_version`); Gateway releases the Redis hold and fences Redis calibration with that version so concurrent topups, refunds, and settlements can never overwrite newer state.

### Durable pending charges

PostgreSQL stores the request ID, organization, charge ID, state and exact recovery deadline in separate columns. The charge ID identifies the writer of an open stream. Each pending payload is an ordered JSON array. [Migration 0021](../packages/db/src/migrations/0021_v6_compact_settlements.sql) converts existing rows. If the original payload has a different request or organization ID, migration rolls back and retains the original data for investigation. The [field order](../packages/billing/src/settlement-codec.ts) is part of the persisted schema. Changing it requires a migration. Token and amount fields use decimal strings. Nested pricing evidence stays intact.

The Redis pending hash uses the request ID as its key. A JSON envelope keeps the recovery deadline and stream ownership marker. Its item contains the request ID, organization ID and optional charge ID followed by the same 28 values used in PostgreSQL. Retaining the embedded request ID lets the reader reject a mismatched hash key. The Worker also accepts an existing named-field item so it can collect a charge whose only copy predates the upgrade. A claim compares the exact Redis bytes and seals the record in the current format. See [upgrade and rollback](operations.md#upgrade-checks-for-settlement-recovery) before switching writers.

Gateway writes batches using typed arrays and `unnest`. Final records and stream checkpoints share the same PostgreSQL upsert and per-request receipt check. Redis uses separate queues for final records and stream checkpoints. The first final record uses the low-load delay, and an isolated checkpoint uses the next event loop turn. Pending final writes to PostgreSQL run one batch at a time. A BRIN index summarizes ranges of recovery deadlines. The Worker filters on the exact deadline and locks eligible rows. Each page advances by request ID, with a fresh scan on the next recovery pass for locked or newly due rows. Each acknowledged prefix has its own durable write even when its price has not changed. After wallet commit and quota synchronization, the Gateway combines cleanup across lanes up to the batch size or a timer of at most 10 ms. Shutdown drains cleanup. A crash before deletion leaves a replayable, already committed request.

**Generated content is billed:**

- An answer is billed for what the upstream produced, also when the client leaves, the Gateway shuts down, or the upstream breaks off. An answer whose headers have arrived is read to its end, even if the client has left. A stream is billed for the content received until it stopped.
- Before releasing a metered stream prefix, the Gateway checks the Redis hold and writer identity, extends the hold and stores the cumulative charge in `<prefix>:settlements:pending`. It then upserts the same request in PostgreSQL `pending_settlements`. Delivery requires both acknowledgments. Concurrent streams share a Redis script and a PostgreSQL statement per batch. A fixed-price service settles the full call before its first byte. Idle renewals keep the recovery lease alive.
- After 30 seconds without renewal, the Worker seals the exact Redis record if it is still present. It imports missing records and claims due PostgreSQL rows in batches with `FOR UPDATE SKIP LOCKED`. A stale Redis prefix cannot replace the PostgreSQL snapshot. A Redis final record can supersede a PostgreSQL stream only with the same organization and charge ID. A writer may update only its own open stream. A final or claimed record blocks later stream updates, even if the Redis journal is lost. A Worker crash leaves the sealed row eligible for another attempt after 30 seconds.
- Recovery uses the original charge ID, request ID, creation time, cumulative quantities and price evidence. Delivery to a network peer and the storage writes cannot be atomic. Generated content can be recorded just before a disconnect. A stream without final provider usage uses the protocol evidence and estimate available at that point.
- Each refresh also raises the hold when the cost gets close to it. If the growth buffer does not fit, the Gateway retries the exact shortfall. A missing or unconfirmed reservation stops delivery with `billing_unavailable`. If the balance or a spend limit cannot cover the cost, the stream stops with `insufficient_balance` and is billed for what was sent. A single answer, or one output batch, can still cost more than the hold and make the balance negative.
- A missing hold or persistent storage failure stops further stream delivery with `billing_unavailable` (uncovered output exceeding the active hold fails immediately on the first error; covered background checkpoints tolerate up to 2 transient storage retries before halting on the 3rd consecutive failure). Cold admission checks PostgreSQL for uncharged pending requests. While those requests await recovery the organization receives `503 quota_unavailable`. Losing an individual balance hash triggers a rebuild from surviving hold metadata, including key windows and member reservations.
- Attempts replaced by another channel and failures without generated billable output are excluded. Client abandonment after dispatch and failed delivery after recording a generated answer can still incur a charge.

**When PostgreSQL is slow or unavailable:**

- An answer can succeed after a wallet commit (including an idempotent replay) or a confirmed recovery handoff. Handoff requires both Redis journaling and PostgreSQL acceptance of that request in `pending_settlements`. Initial writes, renewals and stream checkpoints check individual returned rows. With backpressure the Gateway waits up to `SETTLEMENT_TIMEOUT_MS` for settlement first, then accepts the same durable handoff. A timeout alone never grants delivery.
- The Gateway batches final records independently of the wallet transaction. It removes recovery data only after the database commit and quota synchronization. Recovery of an already committed charge restores the balances and releases the hold without another debit.
- A connection failure, lock timeout, or serialization conflict is retried for 5 minutes, or 5 seconds during shutdown, but only while the charge is stored in Redis. Each retried batch reports `settlement_retry`. At exhaustion the Gateway reports `settlement_deferred` for retained retryable work. Only confirmed handoffs return `DEFERRED`. A Redis-only record retains the hold for recovery and returns `ERROR` with `recoveryPending`. The client gets HTTP 503 or a stream error without terminal success. Check the request ID before resubmitting because the Worker can still recover a generated charge.
- The Worker settles charges that no Gateway has touched for 30 seconds. It runs before the orphaned hold sweep, every 30 seconds. Replays preserve the original timestamp and request ID. The monthly partition enforces uniqueness of the request ID there.
- A refused charge remains pending for hourly retries and reports `settlement_refused`. A malformed Redis identity is quarantined before importing a batch so that other charges can settle.
- A deferred charge releases its concurrency slot. Expiry checks preserve holds while their journal entries exist. The hold of a waiting charge is kept at its exact cost until the charge is settled, so the customer cannot spend that money twice. `hold_keep_failed` means that this did not work and the balance can become negative.
- The Worker moves unreadable Redis entries to `<prefix>:settlements:unreadable`. An unreadable PostgreSQL row stays available for investigation. Both cases report `settlement_unreadable`.
- The Gateway never acknowledges a finished charge based solely on its local queue. If a finished charge can be stored neither in PostgreSQL nor in Redis, `settlement_lost` reports it in full. For a stream, the Worker still bills the last stored snapshot once Redis is back.
- After a charge fails because PostgreSQL is unreachable, new requests are rejected with `503 database_unavailable` until PostgreSQL answers. Without Redis, new requests are rejected with `503 quota_unavailable`.

The shared rolling subsidy budget uses Redis to track expiry and amounts per reservation ID. Replacing a reservation removes its previous contribution from the cap calculation. A check leaves live grants unchanged. Hourly totals use signed 64-bit Redis increments. The amount of an individual grant is bounded by the per-request Lua-safe amount.

**When a price formula fails:**

- Publishing a formula tests it on sample usage, including a long answer to a short prompt. A formula can still fail on real usage, for example with a negative result.
- If the supplier cost fails, the customer pays the normal price. The supplier cost is stored as `0` and marked `sc_error`.
- If the customer price fails, the answer is delivered and the charge is stored with its usage, pricing identifiers, numeric pricing inputs, a price of `0`, and `rc_error`, so that an operator can bill it.
- Both report `charge_unpriced`, add a notice to the request log, and raise `StgGatewayUnpricedCharges`. Customers do not see the two marks.

### Refunds, Chargebacks & Async Tasks

The provider refund ID and the operator request key have separate unique constraints per payment provider. A manual record with `external_refund_id` and its webhook share one debit regardless of arrival order. An existing usage refund key must match the transaction kind, charge and requested amount. Conflicting reuse returns `IDEMPOTENCY_KEY_CONFLICT`. A committed automatic refund keeps its result if Redis synchronization fails. The Worker reconciles the affected balances.

An Alipay cumulative refund advances the order only by its positive difference from the refunded amount. The transaction records the external identity and reported total in `payment_refund_receipts`, including delayed notifications that add no debit. If a larger callback already covered a smaller one, the smaller ID has no separate refund row. Manual attempts to post that ID return `409 IDEMPOTENCY_KEY_CONFLICT` for reconciliation. Receipts start at migration 0022. Notifications never stored by previous versions cannot be reconstructed from aggregate amounts.

A subscription refund starts at the wallet version of its grant or paid renewal and stops before the next paid renewal on the same subscription. Daily resets and refund reversals belong to the same period. The sum of grants, resets and negative expirations, less any still-live remainder, is the consumed allowance. Only a current live period can be cancelled. Missing order linkage fails with `409 INVALID_STATE`.

A refund reservation and its exact compensation data commit in the same PostgreSQL transaction. The adapter receives the original reason and request identifier after an atomic claim. Reusing a key with a different order, amount or kind is a conflict. A same-key retry can claim a pending, unsent refund. A started attempt or a pre-migration pending row requires provider reconciliation. A definitive pre-execution refusal restores the wallet, respecting grant expiry. If a post-commit Redis balance update fails, `redis_sync_failed` records the failure and the Worker reconciles the versioned balance.

For each grant, subtract unused expired value from the cumulative recovery due after previous clawbacks. Recover from live grant balances first and then from cash. Sweeping an expired grant before the refund leaves the total recovery unchanged.

New asynchronous tasks store both effective pricing snapshots, the channel multiplier and the exact supplier-to-USD atom rate in `request_pricing_context`. A change to a modifier, customer group or channel while a video is running cannot change its unit prices. Older tasks without snapshots retain the original creation-time lookup and cannot recover an overwritten historical rule. A terminal amount outside the recordable range leaves that side's original charge in place and marks it for review.

- **Order Refunds & Chargebacks**: `payment_refunds` claw back credited wallet funds and linked cross-organization `referral_rewards` safely without deadlocks; if clawback pushes `cash_atoms < 0`, `wallets.frozen_debt` freezes further spend until settled.
- **Async Video Tasks**: Pre-charged upon task submission; if the task transitions to `FAILED`, `TIMEOUT`, or `CANCELLED`, CupLLM issues a deterministic single `CHARGE_REFUND` back to the organization wallet.
- **Failed Tasks Without a Charge Yet**: If a task fails before its charge is committed, the refund stays `PENDING` for up to 7 days and is issued when the charge arrives.
- **Async Calibration**: When a task finishes, its final price replaces the original one. A fallback subsidy keeps its share of the price and never exceeds the original amount. Earlier refunds count toward a lower final price. Supplier usage is evaluated independently even for fixed customer prices. If evaluation fails, the task retains the original supplier estimate and records `billing_calibration.sc_error` for review. The actual supplier cost and subsidy are written to the original charge and its daily rollup.
- **API Key Spend Windows**: `usage_charges.spend_window_key` records the window a charge was counted in. Refunds and surcharges change only that recorded window. A null window leaves all buckets untouched, including for pre-0015 charges with no recorded window. Reconcile historical adjustments against the original records before changing a bucket.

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
