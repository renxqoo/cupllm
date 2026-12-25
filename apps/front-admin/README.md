# CupLLM Admin Console (`apps/front-admin`)

The platform administration SPA for **CupLLM**, calling Console API's `/admin/v1/*` endpoints on port `8093` (never calling `apps/gateway` directly).

The UI foundation builds on [shadcn-admin](https://github.com/satnaing/shadcn-admin) (MIT, see [`LICENSE`](./LICENSE)).

---

## Local Development

Install dependencies at the repository root and start the backend services (`bun run dev` or `bun run console`). Console API's admin listener defaults to `127.0.0.1:8093`.

```sh
bun install
bun run --cwd apps/front-admin dev
```

In development (`vite.config.ts`), Vite proxies `/admin` to `http://127.0.0.1:8093`, so client-side routes must not start with `/admin`.

On a fresh database, open the login page and complete the 60-second quickstart bootstrap flow to create the initial `SUPER_ADMIN` user (providing `ADMIN_BOOTSTRAP_TOKEN` if configured on `console-api`).

---

## Build & Deployment

```sh
bun run --cwd apps/front-admin build
```

Production bundles are emitted to `dist/` (and copied to `/srv/front-admin` inside the `proxy` stage of the root [`Dockerfile`](../../Dockerfile)).

- **Same-origin via Caddy (Recommended)**: [`infra/Caddyfile`](../../infra/Caddyfile) serves static assets on `admin.<domain>`, rewrites SPA routes to `/index.html`, and proxies `/admin/v1/*` to `console-api:8093`.
- **Session & CSRF Model**: Authentication uses an `HttpOnly`, host-only cookie (`__Host-stg_admin_session` in HTTPS production; `stg_admin_session` when `INSECURE_LOCAL_DEV=1`) with strict `Origin` (`ADMIN_ORIGIN`) and `Sec-Fetch-Site` CSRF validation on all non-safe HTTP methods.
- **UTC Timezone Requirement**: Run PostgreSQL, Gateway, Console API, and Worker with `TZ=UTC`.

---

## Architecture & Directory Layout

| Path                | Responsibility                                                           |
| ------------------- | ------------------------------------------------------------------------ |
| `src/api`           | HTTP client wrapper (`@gateway/console-ui/lib/http`) and admin API types |
| `src/lib`           | Pure amount/pricing/time/validation helpers and structured error mapping |
| `src/hooks`         | Reusable hooks (URL list state, write mutations, pagination)             |
| `src/components/ui` | Base shadcn/ui primitives                                                |
| `src/components`    | Shared layout, forms, tables, and display components                     |
| `src/features`      | Domain feature pages, workflows, and forms                               |
| `src/routes`        | TanStack Router route definitions (`routeTree.gen.ts` is generated)      |
| `src/test-utils`    | Shared browser test fixtures                                             |

Layer boundaries (`api`/`lib` → `hooks` → `components` → `features` → `routes`) and allowed workspace imports (`@gateway/kernel`, `@gateway/ai/values`, `@gateway/ai/playground`, `@gateway/contracts/*`, `@gateway/console-ui/*`) are enforced by [`tests/unit/architecture.test.ts`](../../tests/unit/architecture.test.ts).

Monetary amounts use integer atom strings (`BigInt`, e.g. 9 decimals for `USD`, 6 decimals for `POINTS`, or currency-specific decimals from `currencies`) — never `Number` floating point.

Error handling maps backend `error.code` + `details` in `src/lib/api-error.ts` and `@gateway/console-ui/lib/api-error.ts` (sniffing `error.message` is forbidden by `stg/no-error-message-sniffing`).

---

## Verification

Install Playwright Chromium once before running headless browser tests:

```sh
bun run --cwd apps/front-admin test:browser:install
```

Run checks inside `apps/front-admin` (or via `bun run --cwd apps/front-admin <script>`):

```sh
bun run typecheck
bun run lint
bun run format:check
bun run knip
bun run test
bun run build
```

When adding or modifying admin API endpoints, also verify full route coverage from the repo root:

```sh
bun test tests/unit/admin-api-coverage.test.ts
```
