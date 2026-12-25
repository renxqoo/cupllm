## Summary

<!-- Explain what this PR changes and why. Link related issues below. -->

Closes #

## Type of Change

- [ ] Bug fix (non-breaking change fixing an issue)
- [ ] New feature (non-breaking change adding functionality)
- [ ] Breaking change (changes an existing API, schema, or configuration contract)
- [ ] Performance or reliability improvement
- [ ] Documentation update
- [ ] Refactoring / chore

## Verification

<!-- List the exact commands you ran and their results. -->

- [ ] `bun run check`
- [ ] `bun run lint`
- [ ] `bun run fmt:check`
- [ ] `bun run openapi:check`
- [ ] `bun run test`
- [ ] `bun run test:compatibility`
- [ ] `bun run test:integration` (when touching DB, billing, auth, or service flows)
- [ ] Frontend checks (`typecheck`, `lint`, `format:check`, `test`, `build`) for touched workspaces (`packages/console-ui`, `apps/front-client`, `apps/front-admin`)

## Checklist

- [ ] Changes follow the architecture boundaries in `AGENTS.md` and `tests/unit/architecture.test.ts`
- [ ] No code comments were added (`stg/no-comments`)
- [ ] Regression tests added for bug fixes or new behavior
- [ ] Updated `docs/openapi.json` (`bun run openapi`) if HTTP contracts changed
- [ ] Updated documentation (`docs/`, `README.md`, `README.zh-CN.md`, `CHANGELOG.md`) if user-facing behavior or configuration changed
