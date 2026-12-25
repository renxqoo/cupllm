# Changelog

All notable changes to **CupLLM** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Open-source repository documentation suite: MIT `LICENSE`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `SUPPORT.md`, `CHANGELOG.md`, and GitHub issue/PR templates.
- Consolidated v6 documentation in `docs/`: central index (`docs/README.md`), architecture, configuration, deployment, client integration, providers & routing, API reference, billing & database, operations runbook, and local development guide.
- Developer portal README (`apps/front-client/README.md`) and updated admin console & mock provider documentation.

### Changed

- Standardized project documentation branding on **CupLLM** across `README.md`, `README.zh-CN.md`, and `docs/`.
- Removed legacy pre-v6 root design documents in favor of consolidated v6 guides in `docs/`.

## [0.6.0] - 2026-12-25

### Added

- **Single-Database Architecture**: Consolidated PostgreSQL 17 schema (`packages/db/src/migrations/0001_v6_baseline.sql` through `0011_v6_integrity_and_pricing_hardening.sql`) and shared Redis 7/8 state across `apps/gateway`, `apps/console-api`, and `apps/worker`.
- **3-Minute Docker Quickstart & 3-Subdomain Topology**: Single multi-stage `Dockerfile` (`stg-server` binary + Caddy proxy with bundled React SPAs) and `docker-compose.yml` enforcing strict origin isolation across `api.<domain>`, `app.<domain>`, and `admin.<domain>`.
- **Multi-Protocol Inference & Coding Agent Compatibility**: Verified protocol translation and native fidelity across OpenAI Chat (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), Google Gemini (`/v1beta/models/*`), Embeddings, Images, Audio, Rerank, Files, Batches, and Async Videos (`56/56` compatibility matrix covering Claude Code, Codex, Cursor, Cline, and Gemini).
- **28 Built-In Pure-TS Provider Presets & Smart Routing**: Declarative provider engine (`packages/ai` + `packages/providers`), multi-key pools with per-key 429 cooldowns, 4 routing strategies (`priority`, `cost`, `latency`, `throughput`), OpenRouter-compatible routing extensions (`models[]`, `:floor`, `:nitro`, `:thinking`, `provider.*`), pre-first-byte lossless failover, PII guard, moderation webhook, and community pricing catalog sync (`openrouter` / `litellm`).
- **Provable Billing Conservation (I1–I6 === 0)**: Atomic Redis Lua ZSET+HASH `QuotaGuard` with renewable leases, monotonic `balance_version` fencing, adaptive synchronous PostgreSQL micro-batch settlement, dynamic multi-currency FX and multimodal/peak-offpeak pricing (`packages/kernel`), upstream `max_tokens` budget clamping, anti-free-riding on stream disconnect, and O(1) verified cold-month partition archival & drop.
- **Commercial Control Plane & Dual Frontends**: Dual-port `console-api` (`:8092` client / `:8093` admin), `apps/front-client` developer portal, `apps/front-admin` admin console, GitHub & Google OAuth 2.0 (PKCE + anti-hijack), unified Payment SPI (Stripe, Alipay RSA2, WeChat Pay v3, EPay), subscriptions, tiered deduction, refunds/chargebacks, invoices, redeem codes, referral rewards, enterprise member quotas, and Prometheus/Alertmanager observability.
