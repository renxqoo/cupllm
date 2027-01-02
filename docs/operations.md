# Operations & Runbook

This runbook covers production monitoring, alerting, background worker jobs, database partition lifecycle & cold-month archival, encryption key rotation, emergency admin recovery, and incident response.

---

## Upgrade checks for settlement recovery

Before upgrading to 0023, check for tariffs that use the 12h subset as a tier driver. The new validator rejects them even if there is no separate 12h price. A single rejected active or referenced tariff can prevent loading the pricing plan.

```sql
SELECT id, model_id, version, pricing_spec #> '{cliff,driver}' AS driver
FROM public.price_versions
WHERE (pricing_spec #> '{cliff,driver}') ? 'cache_write_12h_tokens';

SELECT id, status
FROM public.async_tasks
WHERE request_pricing_context @? '$.pricing.**.effective_card.cliff.driver[*] ? (@ == "cache_write_12h_tokens")'
  AND (status IN ('QUEUED', 'PROCESSING') OR
       (status = 'SUCCEEDED' AND NOT coalesce(result_json ? 'billing_calibration', false)));
```

Review matching active and referenced versions with the pricing owner. Publish a replacement using total writes as the driver and confirm its thresholds before retiring or unlinking affected versions. Finish outstanding calibrations with the previous version. The migration does not rewrite prices or historical pricing snapshots.

Drain older Gateways and stop the Worker before migrating. Apply migrations through `0025_v6_settlement_atom_bounds.sql` and reapply [the runtime grants](../infra/postgres/roles.sql) as the schema owner, following [deployment](deployment.md). Gateway and Worker need execution rights for both the cash batch function and its atom ceiling check. Both the Worker and Gateway need column-level access to correct cache write quantities during asynchronous settlement. The Worker must be able to persist pricing snapshots and calibrate supplier currency. The Gateway must be able to read log identities to deduplicate recovery after a restart. Use persistent Redis storage with `appendonly yes`, `appendfsync always` and `maxmemory-policy noeviction`. Check the actual write and replication guarantees. The durability drill kills the Gateway, Worker and Redis, verifies the stream record after AOF reload, deletes that record, then starts a fresh Worker. Migration 0020 backfills refund keys from the recorded payment wallet entries. For legacy manual refunds where the original provider ID was never saved, reconcile operator records with the provider before replaying a notification. Migration 0021 rewrites pending payloads and replaces the deadline index. Allow time and WAL space for the outstanding rows. If migration reports `Pending settlement identity mismatch`, preserve the original records and reconcile both identifiers against the charge and wallet evidence before retrying. Keep the Redis journal and database backups through the upgrade. Start the upgraded Worker and verify recovery before resuming Gateway traffic. Older binaries cannot read the new payload format.

Before resuming refund processing, stop older Console API writers and verify that `stg_console` can select and insert `payment_refund_receipts`. Reconcile historical cumulative Alipay notifications against provider records before entering older refunds manually.

**Redis journal upgrade at schema 2026122706.** Even when PostgreSQL already has migration 0021, drain old Gateways and stop every old Worker before enabling the compact Redis writer. Start the new Worker before the new Gateways. It accepts both the previous named items and compact items, and writes only the compact form. A previous Worker can move a new entry to the unreadable hash before its recovery deadline. A database outage may leave that entry as the only copy of a charge.

For rollback to the earlier build on the same schema, stop incoming traffic and drain Gateway writes first. Keep the new Worker running until both pending stores are empty. Check the unreadable hash and reconcile any quarantined entries against the ledger before rollback. If storage is unavailable or a charge remains unresolved, retain the new recovery reader and preserve the data. Never truncate a pending store to make a downgrade possible.

Drain Gateways that use local leases before switching to this version. The Redis admission code uses one `RESERVE_BATCH` script for one or many requests. It reads revocation tombstones and organization balances directly. The retired lease invalidation channels have no remaining subscribers.

Migration `0015_v6_charge_spend_window.sql` adds a nullable column. Historical rows with a null window cannot establish whether a spend limit applied or which window was charged. A refund or surcharge still adjusts the ledger. It skips key counters for those rows. Reconcile any historical bucket correction from independent records before applying it.

### Resuming interrupted refunds

Retry with the original idempotency key, order, kind and amount when `payment_refunds.status` is `PENDING`, `dispatch_payload` is present and `dispatch_started_at` is null. A started dispatch may have reached the provider even if the Gateway received no reply. For these rows and for pending rows created before migration 0019, check the provider record before taking further action. Never clear the claim to force a retry. Keep dispatch data inside the payment service.

### Event replay

PostgreSQL records receipt IDs and event counts atomically. Replay after a lost Redis acknowledgment preserves the earliest timestamp and latest detail. The Worker prunes receipts after 90 days. A spool restored from an older backup may count those events again. System events are operational diagnostics and have no authority over wallet balances.

## 1. Monitoring & Prometheus Alerts

Ready-to-use monitoring configs live in [`infra/monitoring/`](../infra/monitoring/):

- [`infra/monitoring/prometheus.yml`](../infra/monitoring/prometheus.yml) — Scrapes `gateway:8080/metrics`, `worker:8082/metrics`, and `console-api:8093/metrics` every 15s
- [`infra/monitoring/alerts.yml`](../infra/monitoring/alerts.yml) — 13 production alert rules (validated with `infra/monitoring/alerts.test.yml`)
- [`infra/monitoring/alertmanager.example.yml`](../infra/monitoring/alertmanager.example.yml) — Sample Alertmanager routing template

### Built-In Alert Rules

| Alert Name                     | Severity | Trigger Condition                                                                            | First Response                                                                                                                                                                                                                                                                                        |
| ------------------------------ | -------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `StgGatewayDown`               | critical | No reachable `stg-gateway` instance for 30s                                                  | Check container/systemd logs, `/readyz`, PostgreSQL and Redis connectivity                                                                                                                                                                                                                            |
| `StgGatewayHigh5xxRate`        | warning  | Gateway 5xx ratio > 2% over 5m (min 100 reqs)                                                | Inspect channel health in Admin Console and upstream provider status                                                                                                                                                                                                                                  |
| `StgGatewayHighLatency`        | warning  | Gateway P99 latency > 2s over 5m (min 100 reqs)                                              | Check upstream TTFT, DB pool saturation, and Redis latency                                                                                                                                                                                                                                            |
| `StgGatewaySettlementErrors`   | critical | Any charge refused, or not committed within `SETTLEMENT_TIMEOUT_MS`, in 5m                   | Check PG connectivity, disk space, lock contention, and `usage_charges` runway. Search **System Events** for `settlement_lost`, check `usage_charges` for the request, and bill delivered answers by hand. Charges reported as `settlement_refused` are tried again each hour once the cause is fixed |
| `StgGatewayUnpricedCharges`    | critical | A price formula failed for a finished request in 5m (`side` label)                           | Open the `charge_unpriced` entries in **System Events**, fix the formula, then follow [Charges Without a Price](#charges-without-a-price)                                                                                                                                                             |
| `StgGatewayUsageConflicts`     | warning  | An upstream reported impossible usage or ignored the output limit in 5m (`channel_id` label) | Filter **Request Logs** by notice (`notice=usage_conflict` in the API), compare the charge with the provider bill, and check the context and output limits of the model                                                                                                                               |
| `StgGatewayOverdraftSuspended` | warning  | New debt reached the daily limit                                                             | Review organizations with a negative balance. Overdrafts resume at 00:00 UTC, or after `overdraft_daily_new_debt_limit_usd_atoms` is raised                                                                                                                                                           |
| `StgWorkerDown`                | critical | No reachable `stg-worker` instance for 1m                                                    | Restart `worker` service and verify PG advisory-lock connection                                                                                                                                                                                                                                       |
| `StgWorkerNoLeader`            | critical | `sum(stg_worker_is_leader) < 1` for 30s                                                      | Inspect `pg_locks` for stale advisory lock `88421001` and worker logs                                                                                                                                                                                                                                 |
| `StgWorkerSplitBrain`          | critical | `sum(stg_worker_is_leader) > 1` for 30s                                                      | Verify all workers point to the same PostgreSQL database and lock key                                                                                                                                                                                                                                 |
| `StgWorkerPartitionRunwayLow`  | critical | `stg_worker_partition_runway_months < 2` for 5m                                              | Run `stg-server archive runway 3` manually and check `stg_worker` DB privileges                                                                                                                                                                                                                       |
| `StgWorkerSoftBudgetDisabled`  | warning  | Worker auto-disabled a channel exceeding soft budget                                         | Review supplier spend in Admin Console and top up or raise channel budget                                                                                                                                                                                                                             |
| `StgWorkerOrphanHoldsSpike`    | warning  | > 20 orphaned Redis holds swept in 5m (sustained 2m)                                         | Check for Gateway crashes/OOMKills, clock skew, or Redis network drops                                                                                                                                                                                                                                |
| `StgConsoleDown`               | critical | No reachable `stg-console` instance for 1m                                                   | Inspect `console-api` logs and `/readyz` on `:8092` and `:8093`                                                                                                                                                                                                                                       |
| `StgInstanceScrapeFailed`      | warning  | Any single service target scrape failing for 1m                                              | Verify instance health and private network firewall rules                                                                                                                                                                                                                                             |

---

## 2. Worker Leader Election & Background Jobs

`apps/worker` acquires a PostgreSQL session-level advisory lock (`WORKER_LEADER_LOCK_KEY`, default `88421001`) so only one active leader runs scheduled maintenance jobs at a time:

| Job Module                   | Default Interval | Responsibility                                                                                                                   |
| ---------------------------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `orphan-holds-job.ts`        | 30s              | Settles charges left in Redis by Gateways that stopped, then sweeps expired holds and holds belonging to dead Gateway heartbeats |
| `rollups-job.ts`             | 1s               | Incrementally advances `usage_daily_rollups` watermarks (`0` rollup drift)                                                       |
| `async-tasks-job.ts`         | 10s              | Polls upstream async video tasks, calibrates usage, triggers failure refunds                                                     |
| `channel-health-job.ts`      | 30s              | Probes enabled channels/keys, refreshes upstream balances, enforces soft budgets                                                 |
| `alerts-and-mail-job.ts`     | 30s              | Evaluates alert rules and delivers signed webhooks / queued SMTP mail jobs                                                       |
| `billing-maintenance-job.ts` | 60s              | Expires subscriptions/grants, purges expired `inference_request_logs`, ensures future `usage_charges` partitions                 |
| `reconcile-job` (runner)     | 60s              | Reconciles Redis `QuotaGuard` balances, key caps, and member quotas against PG                                                   |
| `usage-monitor-job.ts`       | 60s              | Detects anomalous spend spikes and records `usage_monitor_findings`                                                              |
| `pricing-sync-job.ts`        | Off (`0`)        | Optional periodic OpenRouter/LiteLLM catalog price synchronization                                                               |

---

## 3. Partition Runway & O(1) Cold-Month Archival

`public.usage_charges` is partitioned monthly (`YYYY-MM` in UTC). While the Worker maintains 3 future months automatically (`WORKER_PARTITION_RUNWAY_MONTHS=3`), operators can manage partitions and archive cold months using either `bun run db:archive` (local/dev) or `/app/dist/bin/stg-server archive` (production binary):

### Pre-Create Future Partitions

```sh
# Ensure current + next 3 months exist
/opt/super-token-gateway/dist/bin/stg-server archive runway 3

# Prepare a specific month explicitly
/opt/super-token-gateway/dist/bin/stg-server archive prepare 2027-01
```

### Archive, Verify & Drop a Cold Month (O(1) `DETACH + DROP`)

CupLLM preserves conservation invariant **I4** across cold-month drops by recording verified SHA-256 manifests and per-currency totals in `public.usage_charges_archived_months`:

```sh
# 1. Export the cold month partition into checksummed NDJSON + manifest.json
DATABASE_URL="$OWNER_DATABASE_URL" \
  /opt/super-token-gateway/dist/bin/stg-server archive export 2026-10 /var/backups/cupllm-archives

# 2. Independently verify the exported archive checksums and totals
/opt/super-token-gateway/dist/bin/stg-server archive verify /var/backups/cupllm-archives/usage_charges_2026_10.manifest.json

# 3. Record archived summary & execute O(1) DETACH + DROP (rejects any tampered manifest)
DATABASE_URL="$OWNER_DATABASE_URL" \
  /opt/super-token-gateway/dist/bin/stg-server archive drop /var/backups/cupllm-archives/usage_charges_2026_10.manifest.json
```

> Copy the verified archive files and manifest to durable object storage (e.g. S3/GCS with object lock) before running `archive drop`.

---

## 4. Database Migrations & Backups

- **Applying Migrations**: Run `stg-server migrate` (or `bun run db:migrate`) with the schema-owner `DATABASE_URL` before rolling out a new release. All migrations are idempotent and SHA-256 verified.
- **PostgreSQL Backups**: Take continuous WAL archives (PITR via `pgBackRest` or WAL-G) plus periodic base backups. PostgreSQL holds the ledger and durable checkpoints. Preserve Redis AOF as well. Live reservations and unconfirmed work during a PostgreSQL outage can depend on Redis. A successful final response requires a committed charge or an accepted PostgreSQL recovery record. A billing error can leave work pending, so reconcile the request ID before retrying.
- **Redis Recovery**: If Redis restarts empty, Gateway and Worker automatically hydrate balances and key spend buckets from PostgreSQL on demand and during the next reconciliation cycle.

---

## 5. Encryption Key Rotation (`ENCRYPTION_KEYS`)

`ENCRYPTION_KEYS` accepts a comma-separated list of `kid:<64-hex-chars>` entries where the **first entry** is the active encryption key and remaining entries are kept for decrypting existing ciphertext:

1. Generate a new 32-byte key:
   ```sh
   openssl rand -hex 32
   ```
2. Prepend the new key ID across `gateway`, `console-api`, and `worker` environments while keeping the previous key:
   ```sh
   ENCRYPTION_KEYS=v2:<new-64-hex-chars>,v1:<old-64-hex-chars>
   ```
3. Perform a rolling restart of `console-api`, `worker`, and `gateway`.
4. Re-encrypt stored channel keys / secrets using the new active key, verify no rows reference `v1`, and then retire `v1` in a subsequent rollout.

---

## 6. Emergency Admin Password Reset

If all `SUPER_ADMIN` credentials are lost, reset an account password directly via CLI with database access (this also revokes all existing sessions for that user and writes an `admin_audit_logs` entry):

```sh
DATABASE_URL="$CONSOLE_DATABASE_URL" \
  bun run console:reset-password --email admin@example.com --password "<new-strong-password>"
```

---

## 7. Crash Recovery & Verification

- **Gateway crash**. The Worker sweeps orphaned reservations after the heartbeat expires. A metered stream transfers its hold to recovery on the first checkpoint. The Worker claims the last cumulative PostgreSQL snapshot after the 30-second lease and bills `gateway_interrupted` once.
- **Uncommitted charges**. Inspect PostgreSQL `pending_settlements` and Redis `<prefix>:settlements:pending` by request ID. Monitor `stg_worker_settlements_recovered_total` and `stg_worker_settlements_refused_total`. Fix the cause of every `settlement_refused` event before the next hourly retry. For `settlement_unreadable`, check the pending table, `usage_charges` and `<prefix>:settlements:unreadable` together before any manual adjustment. An absent Redis record can still have a pending PostgreSQL charge. Preserve both stores.
- **Storage outage**. New requests fail with `503` when the required service is unavailable. A stream stops before releasing a prefix that lacks either acknowledgment. Cold admission can return `quota_unavailable` until outstanding PostgreSQL charges are recovered. Check `settlement_recovery_failed`, `settlement_lost` and `redis_sync_failed`. If the database could not persist a completed charge, its Redis record may be the sole recovery source. Wait for replay and balance reconciliation before making any manual adjustment.
- **Console Sign-In Without Redis**: Login limits and OAuth state move to the PostgreSQL table `auth_fallback_states`, so sign-in, sign-up, and password reset keep working. The counters start at zero when the service changes. Sign-in fails with `503` `rate_limiter_unavailable` only if PostgreSQL is down too.
- **Request Logs Without PostgreSQL**: Request logs wait in the Redis list `<prefix>:request_logs:pending` and are written when PostgreSQL is back. The list keeps the newest 10,000 entries in arrival order. Restoration reads the head without removing it and acknowledges rows only after a successful commit or a permanent rejection. Replays deduplicate by request ID and start time. Dropped entries are counted and reported as `request_log_flush_failed` or `request_log_dropped`.
- **System Events**: Failures inside the gateway, worker, console, and billing are stored in `system_events` and shown in the admin console under **System Events** with their effect and what to do. Repeats of one problem share one entry with a counter. An entry marked as handled opens again if the problem returns. If PostgreSQL is down, entries wait in the Redis list `<prefix>:system_events:pending` (newest 10,000) and the Worker stores them when it is back. If Redis is down too, each service keeps up to 500 distinct entries in memory; a process that exits then loses them, so every event is also one line on standard error. The Worker deletes entries 30 days after they were handled, or 90 days after they last happened.
- **Graceful Draining**: On `SIGTERM` / `SIGINT`, Gateway marks `/readyz` as `503 draining`, waits for in-flight requests to complete (`stop_grace_period: 15s`), flushes pending settlement batches, request logs, and cooldown updates, and closes DB/Redis pools cleanly.

### Charges Without a Price

A charge whose price formula failed is marked in its pricing snapshot: `rc_error` for the customer price and `sc_error` for the supplier cost. To list them:

```sql
SELECT uc.request_id, uc.created_at, uc.organization_id, uc.input_tokens, uc.output_tokens,
  COALESCE(ps.snapshot, uc.pricing_snapshot) AS pricing_snapshot
FROM usage_charges uc
LEFT JOIN pricing_snapshots ps ON ps.id = uc.pricing_snapshot_id
WHERE uc.created_at > now() - interval '7 days'
  AND COALESCE(ps.snapshot, uc.pricing_snapshot) ?| ARRAY['rc_error', 'sc_error'];
```

- **`rc_error`**: The customer got the answer and paid nothing. Work out the price from the recorded usage and debit the wallet in the Admin Console.
- **`sc_error`**: The customer paid the correct price, but the supplier cost is recorded as `0`. Margin reports are too high by the missing cost.
- The value names the cause. `fx_rate_unavailable` means no rate to USD was active; add the rate. `cost_out_of_range` means the amount cannot be recorded; check the reported usage and the price.

### Turning On Smaller Holds

`reservation_session_evidence_mode` and `reservation_cache_mode` start in `shadow`: they count what would have happened and change no hold. Set them to `on` in **Settings → Risk** once the counters support it:

- `stg_gateway_session_inputs_total{outcome}`: at least 1,000 `covered` and no `exceeded`.
- `stg_gateway_cache_expectations_total{outcome}`: at least 1,000 in total and at least 99% `hit`. Then set an overdraft limit as well; without one, `on` changes nothing.

Setting a mode to `off`, or the overdraft limit to `0`, takes effect without a deployment.
