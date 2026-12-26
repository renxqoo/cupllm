# Development & Testing Guide

This guide covers native local development, workspace scripts, build targets, automated test suites, and performance benchmarking for **CupLLM**.

---

## 1. Prerequisites

- **Bun `1.5.0`** (pinned in [`.bun-version`](../.bun-version))
- **PostgreSQL 17** (`initdb`, `pg_ctl`, `psql` available on `PATH` or via `PG_TOOLS_DIRECTORY`)
- **Redis 7 or 8** (`redis-server` available on `PATH` or via `DURABILITY_REDIS_SERVER`)

---

## 2. Native Local Setup

```sh
# Install workspace dependencies
bun install

# Generate .env.local with local ports, keys, and PostgreSQL/Redis paths
bun run setup:local

# Start isolated local PostgreSQL 17 (127.0.0.1:55442) and Redis
bun run infra:up

# Apply pending checksummed SQL migrations
bun run db:migrate

# Launch mock-providers (:9088), gateway (:8080), worker (:8082), and console-api (:8092/:8093)
bun run dev
```

Verify readiness:

```sh
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS http://127.0.0.1:8082/readyz
curl -fsS http://127.0.0.1:8092/readyz
curl -fsS http://127.0.0.1:8093/readyz
```

Run the frontend dev servers in separate terminals when working on UI:

```sh
# Developer portal (http://localhost:5174)
bun run --cwd apps/front-client dev

# Admin console (http://localhost:5173)
bun run --cwd apps/front-admin dev
```

Manage local PostgreSQL & Redis services:

```sh
bun run infra:status
bun run infra:down
```

---

## 3. Root Scripts Reference

Defined in [`package.json`](../package.json):

| Script                                 | Purpose                                                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `bun run setup:local`                  | Generates `.env.local` for native local development                                              |
| `bun run infra:up` / `down` / `status` | Starts, stops, or checks local native PostgreSQL 17 and Redis                                    |
| `bun run db:migrate`                   | Applies pending SQL migrations in `packages/db/src/migrations/`                                  |
| `bun run db:archive`                   | Runs the partition archive/runway CLI (`scripts/archive.ts`)                                     |
| `bun run dev`                          | Starts `mock-providers`, `gateway`, `worker`, and `console-api` together                         |
| `bun run gateway`                      | Runs `apps/gateway` standalone                                                                   |
| `bun run worker`                       | Runs `apps/worker` standalone                                                                    |
| `bun run console`                      | Runs `apps/console-api` standalone                                                               |
| `bun run mock`                         | Runs `apps/mock-providers` standalone                                                            |
| `bun run console:reset-password`       | Resets a user's password via CLI and revokes existing sessions                                   |
| `bun run check`                        | Typechecks the workspace (`bun check --no-script`)                                               |
| `bun run lint`                         | Runs `oxlint --deny-warnings` with the custom `stg/*` architecture plugin                        |
| `bun run fmt` / `fmt:check`            | Formats or checks formatting across backend code and root/docs Markdown                          |
| `bun run openapi` / `openapi:check`    | Regenerates or validates `docs/openapi.json`                                                     |
| `bun run test`                         | Runs all backend unit tests and `tests/unit/` architecture & API coverage tests                  |
| `bun run test:compatibility`           | Runs the 56-test coding agent & multi-protocol compatibility matrix (`tests/compatibility/`)     |
| `bun run test:integration`             | Runs real PostgreSQL 17 + Redis integration tests (`tests/integration/`)                         |
| `bun run build`                        | Builds `dist/bin/stg-server`, `dist/manifest.json`, `dist/front-client`, `dist/front-admin`      |
| `bun run build:aot` / `build:esm`      | Builds specific AOT binary or ESM bundle flavor                                                  |
| `bun run test:artifact`                | Verifies built artifacts and subcommand boot (`scripts/verify-artifact.ts`)                      |
| `bun run test:quickstart`              | Verifies the Docker Compose 3-minute quickstart end-to-end (`scripts/verify-quickstart.ts`)      |
| `bun run test:durability`              | Runs the live `SIGKILL` crash-recovery & anti-free-riding drill (`scripts/verify-durability.ts`) |
| `bun run bench:prod`                   | Runs the C1–C6 full-durability benchmark suite (`scripts/bench-prod.ts`)                         |
| `bun run verify`                       | Runs the full backend CI gate end-to-end                                                         |

---

## 4. Single Binary (`stg-server`) Subcommands

`bun run build` compiles `scripts/server-entry.ts` into `dist/bin/stg-server`:

```sh
dist/bin/stg-server --version
dist/bin/stg-server gateway
dist/bin/stg-server console-api
dist/bin/stg-server worker
dist/bin/stg-server mock-providers
dist/bin/stg-server migrate
dist/bin/stg-server archive <export|verify|drop|runway|prepare> ...
dist/bin/stg-server healthcheck [--timeout-ms=2000] <url> [url...]
```

---

## 5. Testing Strategy

See [Review invariants and counterexamples](review-invariants.md) for the coverage of the protocol, billing and storage properties.

### Backend Suites

- **Unit & Architecture (`bun run test`)**: Fast in-memory tests colocated in `src/__test__/` plus cross-workspace invariants in `tests/unit/architecture.test.ts`, `tests/unit/admin-api-coverage.test.ts`, and `tests/unit/client-api-coverage.test.ts`.
- **Compatibility Matrix (`bun run test:compatibility`)**: Exercises Claude Code (`/v1/messages`), Codex (`/v1/responses`), Cursor/Cline (`/v1/chat/completions`), Gemini (`/v1beta/models/*`), multimodal, lossless failover, and OpenRouter ecosystem routes against `apps/mock-providers`.
- **Real DB + Redis Integration (`bun run test:integration`)**: Runs against live PostgreSQL 17 and Redis, checking concurrency, OAuth security, payment webhooks, multi-currency pricing, risk controls, enterprise allocations, and `auditBillingConservation` (`I1–I6 === 0`). The services under test connect with the restricted roles from `infra/postgres/roles.sql`, so a query without a matching grant fails here.
- **Durability Drill (`bun run test:durability`)**: Spawns real Gateway + Worker processes, issues in-flight streaming requests, sends `SIGKILL`, and proves `100%` orphan hold recovery and mid-stream disconnect accounting.

### Frontend Suites

Install Playwright Chromium once before running Vitest browser tests:

```sh
bun run --cwd apps/front-admin test:browser:install
```

Run checks per frontend workspace (matching `.github/workflows/verify.yml`):

```sh
# packages/console-ui
bun run --cwd packages/console-ui typecheck
bun run --cwd packages/console-ui lint
bun run --cwd packages/console-ui format:check

# apps/front-client
bun run --cwd apps/front-client typecheck
bun run --cwd apps/front-client lint
bun run --cwd apps/front-client format:check
bun run --cwd apps/front-client test
bun run --cwd apps/front-client build

# apps/front-admin
bun run --cwd apps/front-admin typecheck
bun run --cwd apps/front-admin lint
bun run --cwd apps/front-admin format:check
bun run --cwd apps/front-admin test
bun run --cwd apps/front-admin build
```

---

## 6. Full-Durability Benchmarking

Run the C1–C6 full-durability benchmark suite (isolated PostgreSQL 17 with `fsync=on`, `synchronous_commit=on`, `full_page_writes=on`, `wal_compression=lz4`, plus isolated Redis):

```sh
bun run bench:prod
```

Or run the full acceptance harness including LOC budget enforcement (`scripts/count-loc.ts`) and golden verification vectors:

```sh
bun scripts/verify-v6-acceptance.ts --with-bench
```

See [`docs/performance/v6-verification.md`](./performance/v6-verification.md) for reference measurements and methodology.
