# CupLLM Mock Providers (`apps/mock-providers`)

Standalone multi-protocol mock upstream server built with **Hono** only (zero `@gateway/*` imports, no PostgreSQL/Redis, no real vendor credentials). Used by local development (`bun run dev`), the 56-test compatibility matrix (`bun run test:compatibility`), and real-DB integration suites (`bun run test:integration`).

---

## Running Locally

From the repository root:

```sh
bun run mock
```

Or via the compiled single binary:

```sh
MOCK_HOST=127.0.0.1 MOCK_PORT=9088 MOCK_CONTROL_TOKEN=<random-token> \
  dist/bin/stg-server mock-providers
```

In Docker Compose, `mock-providers` is available under the `test` profile (`docker compose --profile test up -d mock-providers`).

---

## Supported Provider Route Prefixes

Native protocol prefixes include `/openai/v1`, `/anthropic/v1`, `/gemini/v1beta`, plus `/v1` OpenAI alias and provider-specific endpoints for Azure, Bedrock, Vertex, DeepSeek, Ollama, Qwen, Volcengine, Zhipu, Moonshot, MiniMax, and OpenRouter. Media, files, batches, background Responses, and async video tasks are implemented in standalone fixtures.

| Provider          | Local Path Prefix                                           |
| ----------------- | ----------------------------------------------------------- |
| OpenAI            | `/openai`                                                   |
| OpenAI Compatible | `/openai-compatible`                                        |
| Anthropic         | `/anthropic`                                                |
| Gemini            | `/gemini`                                                   |
| Azure OpenAI      | `/azure`                                                    |
| AWS Bedrock       | `/bedrock`                                                  |
| Google Vertex AI  | `/vertex/v1/projects/test/locations/test/publishers/google` |
| DeepSeek          | `/deepseek`                                                 |
| Ollama            | `/ollama`                                                   |
| Qwen (DashScope)  | `/qwen`                                                     |
| Volcengine Ark    | `/volcengine`                                               |
| Zhipu AI          | `/zhipu`                                                    |
| Moonshot (Kimi)   | `/moonshot`                                                 |
| MiniMax           | `/minimax`                                                  |
| OpenRouter        | `/openrouter`                                               |

---

## Control Endpoints

All `/__control/*` endpoints require `Authorization: Bearer <MOCK_CONTROL_TOKEN>`:

- `POST /__control/scenarios` — Inject composable fault/behavior scenarios per model alias (e.g. `{"model":"alias","scenario":{"status":503,"failFirst":1}}`)
- `POST /__control/reset` — Clear configured scenarios, mock resources, and accumulated counters
- `GET /__control/stats` — Inspect request, in-flight, cancellation, byte counts, and per-model attempt counts
- `GET /healthz` — Unauthenticated liveness probe

Supported composable scenario fields include `status`, `failFirst`, `headerDelayMs`, `firstEventDelayMs`, `chunkDelayMs`, `chunkBytes`, `truncate`, `streamError`, `malformed`, `tools`, `weatherAgent`, `output`, `repeat`, `omitUsage`, `pollUsage`, `whitespace`, `thoughtSignature`, `binaryBytes`, `finishReason`, and `promptBlocked`.
