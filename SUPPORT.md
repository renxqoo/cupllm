# Support

Need help deploying, configuring, or integrating **CupLLM**? Here is where to find answers and report issues.

## Documentation First

Most setup and integration questions are covered in the documentation:

- [Documentation Index](./docs/README.md)
- [Deployment Guide](./docs/deployment.md) — Docker Compose quickstart, HTTPS / Caddy, systemd, PostgreSQL 17 & Redis
- [Configuration Reference](./docs/configuration.md) — Environment variables for Gateway, Console API, Worker, OAuth, and Payments
- [Client & Agent Integration](./docs/client-integration.md) — Claude Code, Codex, Cursor, Cline, and official SDKs
- [Providers & Smart Routing](./docs/providers-and-routing.md) — 29 built-in presets, routing strategies, and OpenRouter extensions
- [API Reference](./docs/api-reference.md) — Public inference routes, Console APIs, health checks, and OpenAPI spec
- [Operations & Runbook](./docs/operations.md) — Prometheus alerts, backups, cold-month partition archival, key rotation, and recovery

## Community Channels

- **Bug Reports**: Found reproducible broken behavior? Open an issue via [GitHub Issues](https://github.com/renxqoo/cupllm/issues/new/choose) using the Bug Report template.
- **Feature Requests**: Have an idea for a new provider preset, protocol capability, or operational feature? Use the Feature Request template on [GitHub Issues](https://github.com/renxqoo/cupllm/issues/new/choose).
- **Security Vulnerabilities**: Do **not** open a public issue. Follow [SECURITY.md](./SECURITY.md) to submit a private security advisory.

## Including Useful Diagnostic Context

When asking for troubleshooting help, include:

- Deployment mode (Docker Compose, systemd, or local native `bun run dev`)
- Versions of Bun, PostgreSQL, and Redis
- Relevant `x-request-id` and redacted response payload (never share API keys, `ENCRYPTION_KEYS`, `KEY_PEPPER`, or database passwords)
- Output of `GET /readyz` on the affected service (`gateway:8080`, `console-api:8092/8093`, `worker:8082`)
