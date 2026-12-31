# Deployment Guide

CupLLM supports two first-class deployment modes:

1. **Docker Compose (Recommended for fast rollout)** — Boots PostgreSQL 17, Redis 7, migrations, `gateway`, `console-api`, `worker`, both React SPAs, and Caddy 3-subdomain TLS proxy in one command.
2. **Bare-Metal / VM with systemd** — Runs the single compiled `/opt/super-token-gateway/dist/bin/stg-server` binary under hardened systemd units alongside managed PostgreSQL 17, Redis 7/8, and Caddy.

---

## 1. 3-Minute Local Docker Quickstart

```sh
git clone https://github.com/renxqoo/cupllm.git
cd cupllm
cp .env.example .env
docker compose up -d
```

Check container health:

```sh
docker compose ps
curl -fsS http://api.localhost:8088/readyz
```

Open the local surfaces (most modern OS resolvers map `*.localhost` to `127.0.0.1` automatically):

| Surface          | Local URL                      | Purpose                                                             |
| ---------------- | ------------------------------ | ------------------------------------------------------------------- |
| Admin Console    | `http://admin.localhost:8088`  | 60-second setup wizard, channels, models, pricing, orders, security |
| Developer Portal | `http://app.localhost:8088`    | Self-service signup, OAuth, Playground, API keys, usage, billing    |
| Inference API    | `http://api.localhost:8088/v1` | OpenAI / Anthropic / Gemini / Embeddings / Images / Audio / Videos  |

---

## 2. Production HTTPS Deployment (Docker Compose)

### DNS Setup

Point three DNS records (`A` / `AAAA`) to your server:

- `api.example.com`
- `app.example.com`
- `admin.example.com`

Ensure ports **80** and **443** are open for ACME HTTP-01 / TLS-ALPN-01 certificate issuance and HTTPS traffic.

### Configure `.env`

Copy `.env.example` to `.env` and replace every placeholder secret:

```sh
STG_DOMAIN=example.com
STG_SCHEME=https
STG_AUTO_HTTPS=ignore_loaded_certs
STG_HTTP_PORT=80
STG_HTTPS_PORT=443

POSTGRES_USER=stg
POSTGRES_PASSWORD=<strong-random-password>
POSTGRES_DB=stg

ENCRYPTION_KEYS=v1:<64-hex-chars-from-openssl-rand-hex-32>
KEY_PEPPER=<48-char-random-secret>
ALERT_SIGNING_SECRET=<48-char-random-secret>

INSECURE_LOCAL_DEV=0
CLIENT_ORIGIN=https://app.example.com
ADMIN_ORIGIN=https://admin.example.com
ADMIN_BOOTSTRAP_TOKEN=<one-time-bootstrap-secret>

ALLOW_PRIVATE_UPSTREAM=false
TRUSTED_PROXY_CIDRS=127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
```

Build and start the stack:

```sh
docker compose up -d --build
```

> **Note**: In `docker-compose.yml`, the `migrate` service runs `/app/dist/bin/stg-server migrate` to completion before `gateway`, `console-api`, and `worker` start. Every container runs with `read_only: true`, non-root user `stg`, and `no-new-privileges:true`.

### First-Boot 60-Second Setup Wizard

1. Navigate to `https://admin.example.com`.
2. Complete the first-boot wizard to create the initial `SUPER_ADMIN` account (enter `ADMIN_BOOTSTRAP_TOKEN` if configured).
3. Add your first upstream provider channel (choose from 30 built-in presets), bind models, and configure pricing or trigger community price sync (`openrouter` / `litellm`).
4. Issue an API key from the Developer Portal (`https://app.example.com`) and verify inference against `https://api.example.com/v1/models`.

---

## 3. Bare-Metal / VM Deployment (`systemd`)

### Build Release Artifacts

On a build host with Bun `1.5.0` (pinned in [`.bun-version`](../.bun-version)):

```sh
bun install --frozen-lockfile
bun run build
```

This produces:

- `dist/bin/stg-server` — Single multi-subcommand binary (`gateway`, `worker`, `console-api`, `mock-providers`, `migrate`, `archive`, `healthcheck`)
- `dist/manifest.json` — Build artifact manifest
- `dist/front-client/` — Static Developer Portal SPA
- `dist/front-admin/` — Static Admin Console SPA

Deploy `dist/` to `/opt/super-token-gateway/dist/` and the static SPAs to `/srv/front-client` and `/srv/front-admin`.

### System Tuning & Service Accounts

```sh
# Increase socket listen backlog for high-concurrency traffic
sudo cp infra/sysctl.d/90-super-token-gateway.conf /etc/sysctl.d/
sudo sysctl --system

# Create isolated unprivileged service users
sudo useradd --system --no-create-home --shell /usr/sbin/nologin llm-gateway
sudo useradd --system --no-create-home --shell /usr/sbin/nologin llm-console
sudo useradd --system --no-create-home --shell /usr/sbin/nologin llm-worker
```

### PostgreSQL 17 Initialization & Least-Privilege Roles

1. Provision a PostgreSQL 17 database with full durability settings:
   - `fsync = on`
   - `full_page_writes = on`
   - `synchronous_commit = on`
   - `wal_compression = lz4`
   - `max_connections = 200` (or higher depending on node count)
   - `shared_buffers = 2GB` (tune to ~25% RAM on dedicated DB hosts)
2. For upgrades, follow the [settlement recovery checks](operations.md#upgrade-checks-for-settlement-recovery) before migrating. Migration 0021 changes the pending payload format. Drain older Gateways and stop every older Worker first, even on schema 2026122706. Earlier Workers cannot read the new Redis journal. Start the updated Worker before resuming Gateway traffic. Run migrations using the schema owner role.
   ```sh
   DATABASE_URL="postgres://<owner>:<pass>@postgres.internal:5432/stg_prod?sslmode=verify-full" \
     /opt/super-token-gateway/dist/bin/stg-server migrate
   ```
3. Apply least-privilege runtime capability roles (`stg_gateway`, `stg_worker`, `stg_console`) from [`infra/postgres/roles.sql`](../infra/postgres/roles.sql), then grant each role to its respective login user:
   ```sh
   psql "$OWNER_DATABASE_URL" -f infra/postgres/roles.sql
   psql "$OWNER_DATABASE_URL" -c 'GRANT stg_gateway TO <gateway_login>; GRANT stg_worker TO <worker_login>; GRANT stg_console TO <console_login>'
   ```
   Apply `roles.sql` again after every upgrade that adds migrations. It replaces the earlier privileges in one transaction.

### Redis 7/8 Setup

Configure Redis for quota durability without silent key eviction:

```text
save ""
appendonly yes
appendfsync always
maxmemory 256mb
maxmemory-policy noeviction
```

PostgreSQL and Redis both store metered stream checkpoints. Redis can hold the only copy of an unconfirmed charge during a database outage. Such a record cannot authorize a successful final response. Keep its data directory on persistent storage. Use `always` for acknowledged stream checkpoints. The Gateway batches concurrent writes to share the disk sync cost. Existing external Redis instances must be configured separately. Verify storage latency and capacity under load. With `everysec`, a Redis host failure can lose the last second of writes.

> **Important**: Never use LRU/LFU eviction (`allkeys-lru`, `volatile-lru`) on the CupLLM Redis instance. Evicting active quota hold hashes disrupts in-flight reservation tracking until the Worker reconciles against PostgreSQL.

### Install systemd Units & Environment Files

```sh
sudo mkdir -p /etc/super-token-gateway
sudo chmod 750 /etc/super-token-gateway

# Copy and populate production env templates (chmod 640, owned by respective service groups)
sudo cp infra/gateway.example.env /etc/super-token-gateway/gateway-1.env
sudo cp infra/console.example.env /etc/super-token-gateway/console-1.env
sudo cp infra/worker.example.env  /etc/super-token-gateway/worker.env

# Install systemd units
sudo cp infra/gateway@.service /etc/systemd/system/
sudo cp infra/console-api@.service /etc/systemd/system/
sudo cp infra/worker.service /etc/systemd/system/
sudo systemctl daemon-reload

# Enable and start services
sudo systemctl enable --now gateway@1 console-api@1 worker
```

Configure Caddy using [`infra/Caddyfile`](../infra/Caddyfile) with `STG_GATEWAY_UPSTREAM=127.0.0.1:8080`, `STG_CONSOLE_CLIENT_UPSTREAM=127.0.0.1:8092`, and `STG_CONSOLE_ADMIN_UPSTREAM=127.0.0.1:8093`.

---

## 4. Horizontal Scaling

- **Gateway (`apps/gateway`)**: Stateless; run multiple instances behind Caddy or an L4/L7 load balancer. Consistent tenant hashing (`tenant_affinity`) by organization/API key improves PostgreSQL micro-batch coalescing and lowers per-request WAL overhead.
- **Console API (`apps/console-api`)**: Stateless; scale horizontally behind Caddy. Sessions and OAuth state live in PostgreSQL and Redis.
- **Worker (`apps/worker`)**: Run 1 primary + 1 standby instance. Only one instance acquires the PostgreSQL advisory lock (`WORKER_LEADER_LOCK_KEY=88421001`); standby takes over automatically if the leader exits.

---

## 5. Production Hardening Checklist

- [ ] Replaced default `POSTGRES_PASSWORD`, `ENCRYPTION_KEYS`, `KEY_PEPPER`, and `ALERT_SIGNING_SECRET`
- [ ] Set `INSECURE_LOCAL_DEV=0` and `STG_SCHEME=https` so `__Host-` `Secure` cookies are enforced
- [ ] Set `TZ=UTC` on PostgreSQL, Gateway, Console API, and Worker
- [ ] Kept `ALLOW_PRIVATE_UPSTREAM=false` (use `PRIVATE_UPSTREAM_CIDRS` only for explicitly permitted internal VPC upstreams)
- [ ] Set `TRUSTED_PROXY_CIDRS` strictly to your reverse proxy CIDR(s) so client IP rate limits and IP allowlists cannot be spoofed
- [ ] Applied [`infra/postgres/roles.sql`](../infra/postgres/roles.sql) least-privilege roles
- [ ] Verified `/metrics` ports (`8080`, `8082`, `8093`) are firewall-restricted to your private monitoring network
- [ ] Configured Prometheus & Alertmanager using [`docs/operations.md`](./operations.md)
