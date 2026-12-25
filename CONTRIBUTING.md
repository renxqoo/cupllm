# Contributing to CupLLM

Thank you for your interest in contributing to **CupLLM**! This guide explains how to set up a local development environment, follow the repository's engineering rules, run verification gates, and submit pull requests.

Please read our [Code of Conduct](./CODE_OF_CONDUCT.md) before participating.

---

## Ways to Contribute

- **Bug reports**: Open an issue using the [Bug Report template](./.github/ISSUE_TEMPLATE/bug_report.yml) with reproducible steps and relevant logs.
- **Feature requests**: Open an issue using the [Feature Request template](./.github/ISSUE_TEMPLATE/feature_request.yml) explaining the use case and expected behavior.
- **Provider presets & protocol fidelity**: Improve upstream provider definitions in `packages/providers/src/presets/` or protocol translation in `packages/ai/src/protocol/`.
- **Documentation & examples**: Improve guides in [docs/](./docs/README.md) or client integration snippets.
- **Code & tests**: Pick an open issue or discuss a larger change before opening a pull request.

---

## Prerequisites

- **Bun**: Exact version pinned in [`.bun-version`](./.bun-version) (`1.5.0`)
- **PostgreSQL 17**: Used directly for local development and real-DB integration tests
- **Redis 7 or 8**: Used for quota holds, rate limiting, and pub/sub invalidation
- **Git**

---

## Local Development Setup

```sh
git clone https://github.com/renxqoo/cupllm.git
cd cupllm
bun install
bun run setup:local
bun run infra:up
bun run db:migrate
bun run dev
```

Verify the stack is ready:

```sh
curl -fsS http://127.0.0.1:8080/readyz
```

To work on the React frontends alongside the local APIs:

```sh
# Developer portal (http://localhost:5174 -> proxies /api/ to :8092 and /v1/ to :8080)
bun run --cwd apps/front-client dev

# Admin console (http://localhost:5173 -> proxies /admin to :8093)
bun run --cwd apps/front-admin dev
```

For detailed workflows, scripts, and build flavors, see [docs/development.md](./docs/development.md).

---

## Architecture & Coding Standards

CupLLM enforces strict architectural boundaries automatically via [`tests/unit/architecture.test.ts`](./tests/unit/architecture.test.ts) and the custom lint plugin [`scripts/lint-stg-plugin.mjs`](./scripts/lint-stg-plugin.mjs) (wired into both `.oxlintrc.json` and frontend ESLint configs):

1. **No code comments (`stg/no-comments`)**: Both backend (oxlint) and frontend (ESLint) disallow code comments. Write clear, self-explanatory names and modular functions instead.
2. **File length limit (`max-lines: 800`)**: Source files must stay at or below 800 lines.
3. **Strict acyclic workspace DAG**:
   - `packages/ai` must have **zero** `@gateway/*` dependencies and must never hardcode vendor names, model IDs, or upstream hostnames. All provider specifics belong in `packages/providers/src/presets/`.
   - `packages/kernel` must remain pure and zero-I/O (no `node:`, `bun`, `fetch`, timers, or `process`).
   - Protocol event names and wire fields belong strictly inside `packages/ai/src/protocol/`.
   - Public inference route paths are defined once in `packages/contracts/src/public-inference.ts`.
4. **Data vs. presentation separation**: Backend APIs and database tables store and return pure domain entities, enums, and structured `error.code` + `details`. Never put localized UI copy or CJK literals in backend source (`stg/no-backend-cjk-literal`, `stg/no-cjk-locale-regex`), and never sniff `error.message` substrings in frontend code (`stg/no-error-message-sniffing`).
5. **Fail-closed security headers**: Always apply response security headers through `applyApiSecurityHeaders` in `@gateway/runtime` (`stg/no-direct-security-headers`).
6. **Single-owner SQL migrations**: All schema changes go into `packages/db/src/migrations/` with updated checksums in `manifest.json` and `embedded.ts` (verified by `tests/unit/architecture.test.ts`).
7. **OpenAPI contract sync**: If you change any public or console route contract, regenerate `docs/openapi.json` with `bun run openapi` and confirm `bun run openapi:check` passes.

See [AGENTS.md](./AGENTS.md) and [docs/architecture.md](./docs/architecture.md) for the complete module boundary rules.

---

## Testing & Verification

Every bug fix should include a regression test that fails before the fix and passes after it. Tests should assert observable behavior and contracts rather than internal implementation details.

### Backend & Full Verification Suite

```sh
# Fast static checks
bun run check
bun run lint
bun run fmt:check
bun run openapi:check

# Unit & compatibility tests (no DB required)
bun run test
bun run test:compatibility

# Real PostgreSQL 17 + Redis integration tests
bun run test:integration

# Full CI gate (check, lint, fmt:check, openapi:check, test, compatibility, integration, build, artifact, durability)
bun run verify
```

### Frontend Verification Suites

Before running frontend browser tests for the first time, install Playwright Chromium:

```sh
bun run --cwd apps/front-admin test:browser:install
```

Then run checks for any touched frontend workspace:

```sh
# Shared UI library
bun run --cwd packages/console-ui typecheck
bun run --cwd packages/console-ui lint
bun run --cwd packages/console-ui format:check

# Developer portal
bun run --cwd apps/front-client typecheck
bun run --cwd apps/front-client lint
bun run --cwd apps/front-client format:check
bun run --cwd apps/front-client test
bun run --cwd apps/front-client build

# Admin console
bun run --cwd apps/front-admin typecheck
bun run --cwd apps/front-admin lint
bun run --cwd apps/front-admin format:check
bun run --cwd apps/front-admin test
bun run --cwd apps/front-admin build
```

---

## Pull Request Process

1. Fork the repository and create a feature or fix branch from `main` (for example, `feat/provider-preset-xyz` or `fix/stream-usage-accounting`).
2. Keep pull requests focused on a single logical change.
3. Format your changes with `bun run fmt` (and frontend `format` scripts when modifying `apps/front-*` or `packages/console-ui`).
4. Run all applicable verification gates locally before pushing.
5. Update relevant documentation in `docs/`, `README.md`, `README.zh-CN.md`, and `CHANGELOG.md` (`[Unreleased]`) when changing behavior, configuration, or public contracts.
6. Fill out the [Pull Request Template](./.github/PULL_REQUEST_TEMPLATE.md) clearly, describing what changed, why, and how it was verified.

### Commit Message Style

We recommend [Conventional Commits](https://www.conventionalcommits.org/):

- `feat(gateway): add support for ...`
- `fix(billing): prevent ...`
- `docs: update deployment guide for ...`
- `test(compatibility): add regression coverage for ...`
- `chore(ci): ...`

---

## License

By contributing to CupLLM, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
