# CupLLM Developer Portal (`apps/front-client`)

The self-service developer portal SPA for **CupLLM**, calling Console API's `/api/v1/*` endpoints on port `8092`.

Covers account registration & GitHub/Google OAuth 2.0, model marketplace, multi-protocol Playground, organization & member management, API key lifecycle, usage & request logs, wallet topups, subscriptions, invoices, redeem codes, referrals, alerts, and IP/rate-limit controls.

---

## Local Development

Install dependencies at the repository root and start the backend stack (`bun run dev` or `bun run console` + `bun run gateway`).

```sh
bun install
bun run --cwd apps/front-client dev
```

Vite runs on `http://localhost:5174` (`vite.config.ts`) and proxies:

- `/api/` → `http://127.0.0.1:8092` (Console Client API)
- `/v1/` and `/v1beta/` → `http://127.0.0.1:8080` (Gateway Inference API)

---

## Build & Deployment

```sh
bun run --cwd apps/front-client build
```

Production assets are emitted to `dist/` and packaged into `/srv/front-client` inside the `proxy` stage of the root [`Dockerfile`](../../Dockerfile).

- **Same-origin via Caddy (Recommended)**: [`infra/Caddyfile`](../../infra/Caddyfile) serves static assets on `app.<domain>`, rewrites SPA routes to `/index.html`, and proxies `/api/v1/*` to `console-api:8092`.
- **Session & CSRF Model**: Authentication uses an `HttpOnly`, host-only cookie (`__Host-stg_client_session` in HTTPS production; `stg_client_session` when `INSECURE_LOCAL_DEV=1`) with strict `Origin` (`CLIENT_ORIGIN`) and `Sec-Fetch-Site` CSRF enforcement.

---

## Architecture & Directory Layout

| Path                | Responsibility                                                             |
| ------------------- | -------------------------------------------------------------------------- |
| `src/api`           | HTTP client wrapper (`@gateway/console-ui/lib/http`) and client API calls  |
| `src/lib`           | Pure formatting, validation, and structured `error.code` mapping           |
| `src/hooks`         | Reusable React hooks                                                       |
| `src/components/ui` | Base UI primitives                                                         |
| `src/components`    | Shared layout, form, table, and display components                         |
| `src/features`      | Domain views (marketplace, Playground, keys, usage, billing, orgs, alerts) |
| `src/routes`        | TanStack Router routes (`routeTree.gen.ts` is generated)                   |
| `src/test-utils`    | Shared browser test fixtures                                               |

Layer direction, shared component reuse (`@gateway/console-ui`), and `stg/no-comments` / `stg/no-error-message-sniffing` rules are enforced by [`tests/unit/architecture.test.ts`](../../tests/unit/architecture.test.ts) and ESLint.

---

## Verification

Ensure Playwright Chromium is installed (`bun run --cwd apps/front-admin test:browser:install`), then run:

```sh
bun run --cwd apps/front-client typecheck
bun run --cwd apps/front-client lint
bun run --cwd apps/front-client format:check
bun run --cwd apps/front-client test
bun run --cwd apps/front-client build
```

When adding or modifying client API endpoints, also verify full route coverage from the repo root:

```sh
bun test tests/unit/client-api-coverage.test.ts
```
