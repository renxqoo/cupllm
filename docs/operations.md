# Operations & Runbook

This runbook covers production monitoring, alerting, background worker jobs, database partition lifecycle & cold-month archival, encryption key rotation, emergency admin recovery, and incident response.

---

## 1. Monitoring & Prometheus Alerts

Ready-to-use monitoring configs live in [`infra/monitoring/`](../infra/monitoring/):

- [`infra/monitoring/prometheus.yml`](../infra/monitoring/prometheus.yml) — Scrapes `gateway:8080/metrics`, `worker:8082/metrics`, and `console-api:8093/metrics` every 15s
- [`infra/monitoring/alerts.yml`](../infra/monitoring/alerts.yml) — 12 production alert rules (validated with `infra/monitoring/alerts.test.yml`)
- [`infra/monitoring/alertmanager.example.yml`](../infra/monitoring/alertmanager.example.yml) — Sample Alertmanager routing template

### Built-In Alert Rules

| Alert Name                    | Severity | Trigger Condition                                    | First Response                                                                  |
| ----------------------------- | -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| `StgGatewayDown`              | critical | No reachable `stg-gateway` instance for 30s          | Check container/systemd logs, `/readyz`, PostgreSQL and Redis connectivity      |
| `StgGatewayHigh5xxRate`       | warning  | Gateway 5xx ratio > 2% over 5m (min 100 reqs)        | Inspect channel health in Admin Console and upstream provider status            |
| `StgGatewayHighLatency`       | warning  | Gateway P99 latency > 2s over 5m (min 100 reqs)      | Check upstream TTFT, DB pool saturation, and Redis latency                      |
| `StgGatewaySettlementErrors`  | critical | Any micro-batch settlement commit error in 5m        | Check PG connectivity, disk space, lock contention, and `usage_charges` runway  |
| `StgWorkerDown`               | critical | No reachable `stg-worker` instance for 1m            | Restart `worker` service and verify PG advisory-lock connection                 |
| `StgWorkerNoLeader`           | critical | `sum(stg_worker_is_leader) < 1` for 30s              | Inspect `pg_locks` for stale advisory lock `88421001` and worker logs           |
| `StgWorkerSplitBrain`         | critical | `sum(stg_worker_is_leader) > 1` for 30s              | Verify all workers point to the same PostgreSQL database and lock key           |
| `StgWorkerPartitionRunwayLow` | critical | `stg_worker_partition_runway_months < 2` for 5m      | Run `stg-server archive runway 3` manually and check `stg_worker` DB privileges |
| `StgWorkerSoftBudgetDisabled` | warning  | Worker auto-disabled a channel exceeding soft budget | Review supplier spend in Admin Console and top up or raise channel budget       |
| `StgWorkerOrphanHoldsSpike`   | warning  | > 20 orphaned Redis holds swept in 5m (sustained 2m) | Check for Gateway crashes/OOMKills, clock skew, or Redis network drops          |
| `StgConsoleDown`              | critical | No reachable `stg-console` instance for 1m           | Inspect `console-api` logs and `/readyz` on `:8092` and `:8093`                 |
| `StgInstanceScrapeFailed`     | warning  | Any single service target scrape failing for 1m      | Verify instance health and private network firewall rules                       |

---

## 2. Worker Leader Election & Background Jobs

`apps/worker` acquires a PostgreSQL session-level advisory lock (`WORKER_LEADER_LOCK_KEY`, default `88421001`) so only one active leader runs scheduled maintenance jobs at a time:

| Job Module                   | Default Interval | Responsibility                                                                                                   |
| ---------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `orphan-holds-job.ts`        | 30s              | Sweeps expired holds and holds belonging to dead Gateway heartbeats                                              |
| `rollups-job.ts`             | 1s               | Incrementally advances `usage_daily_rollups` watermarks (`0` rollup drift)                                       |
| `async-tasks-job.ts`         | 10s              | Polls upstream async video tasks, calibrates usage, triggers failure refunds                                     |
| `channel-health-job.ts`      | 30s              | Probes enabled channels/keys, refreshes upstream balances, enforces soft budgets                                 |
| `alerts-and-mail-job.ts`     | 30s              | Evaluates alert rules and delivers signed webhooks / queued SMTP mail jobs                                       |
| `billing-maintenance-job.ts` | 60s              | Expires subscriptions/grants, purges expired `inference_request_logs`, ensures future `usage_charges` partitions |
| `reconcile-job` (runner)     | 60s              | Reconciles Redis `QuotaGuard` balances, key caps, and member quotas against PG                                   |
| `usage-monitor-job.ts`       | 60s              | Detects anomalous spend spikes and records `usage_monitor_findings`                                              |
| `pricing-sync-job.ts`        | Off (`0`)        | Optional periodic OpenRouter/LiteLLM catalog price synchronization                                               |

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
- **PostgreSQL Backups**: Take continuous WAL archives (PITR via `pgBackRest` or WAL-G) plus periodic base backups. All authoritative financial state lives in PostgreSQL; Redis holds ephemeral hot-path state that reconstructs from PostgreSQL automatically.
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

- **Gateway `SIGKILL` / Sudden Crash**: Gateway sends a Redis heartbeat every 5 seconds (15s TTL) and renews active holds every 10 seconds (30s TTL). If a node terminates abruptly, `worker`'s `orphan-holds-job` sweeps all orphaned holds once the dead instance's heartbeat expires — releasing reserved balances cleanly with zero leaked quota.
- **Graceful Draining**: On `SIGTERM` / `SIGINT`, Gateway marks `/readyz` as `503 draining`, waits for in-flight requests to complete (`stop_grace_period: 15s`), flushes pending settlement batches, request logs, and cooldown updates, and closes DB/Redis pools cleanly.
