# Security Policy

Security is a core design goal of **CupLLM** — covering multi-tenant inference isolation, cryptographic credential storage, session and CSRF protection, SSRF defense, and financial ledger integrity.

## Supported Versions

Security updates are applied to the latest release on the `main` branch.

| Version | Supported          |
| ------- | ------------------ |
| 0.6.x   | :white_check_mark: |
| < 0.6.0 | :x:                |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, report vulnerabilities privately via GitHub Private Vulnerability Reporting:

- **Preferred**: Open a private advisory at [https://github.com/renxqoo/cupllm/security/advisories/new](https://github.com/renxqoo/cupllm/security/advisories/new)

Please include as much of the following information as possible to help us reproduce and triage the issue quickly:

- Affected component (`gateway`, `console-api`, `worker`, `front-client`, `front-admin`, `packages/*`, or `infra/*`)
- Exact commit hash or release tag
- Step-by-step reproduction instructions, HTTP requests, or proof-of-concept test case
- Observed security impact and any suggested mitigation

### Response Timeline

- **Acknowledgment**: Within 48 hours of receipt
- **Triage & Severity Assessment**: Within 5 business days
- **Remediation & Coordinated Disclosure**: Confirmed vulnerabilities are patched on a private branch and released with a security advisory once a fix is verified.

## Security Architecture Highlights

CupLLM enforces defense-in-depth controls by default (fail-closed):

- **3-Subdomain Isolation**: Public inference (`api.<domain>`), developer portal (`app.<domain>`), and platform admin console (`admin.<domain>`) run on separate origins and ports (`:8080`, `:8092`, `:8093`), enforced by [infra/Caddyfile](./infra/Caddyfile).
- **Session & CSRF Protection**: Console sessions use `HttpOnly`, `SameSite=Lax`, host-only cookies (`__Host-stg_client_session` and `__Host-stg_admin_session` with `Secure` when `INSECURE_LOCAL_DEV=0`), Argon2id password hashing, and strict `Origin` + `Sec-Fetch-Site` CSRF validation on all non-safe HTTP methods.
- **OAuth 2.0 Hardening**: GitHub and Google OAuth flows enforce PKCE, single-use Redis `GETDEL` state validation with an `HttpOnly` nonce cookie (`__Host-stg_oauth_nonce`), strict relative `return_to` checks, and pre-registration account-hijack remediation.
- **Secrets & Cryptography**: Upstream provider keys are encrypted at rest with a versioned AES-256-GCM keyring (`ENCRYPTION_KEYS`), while API keys and session tokens are stored only as HMAC-SHA256 digests keyed with `KEY_PEPPER`.
- **SSRF Protection**: Outbound provider calls, probes, price-catalog fetches, and webhooks block private/link-local/loopback destinations unless explicitly enabled (`ALLOW_PRIVATE_UPSTREAM`, `PRIVATE_UPSTREAM_CIDRS`, `ALLOW_PRIVATE_WEBHOOKS`).
- **Fail-Closed Security Headers**: Every API response applies strict security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, strict CSP on Console) via `@gateway/runtime`.
- **Least-Privilege Deployment**: Container services run as non-root with read-only root filesystems and `no-new-privileges:true`; systemd units enforce `NoNewPrivileges=true` and `ProtectSystem=strict`; PostgreSQL ships with least-privilege database roles in [infra/postgres/roles.sql](./infra/postgres/roles.sql).

For production hardening steps, see the [Deployment Guide](./docs/deployment.md) and [Configuration Reference](./docs/configuration.md).
