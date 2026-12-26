# Client & Agent Integration

CupLLM exposes native protocol endpoints on `api.<domain>` with verified compatibility across **Claude Code**, **OpenAI Codex**, **Cursor**, **Cline**, and official **OpenAI**, **Anthropic**, and **Google Gemini** SDKs — including automatic cross-protocol translation when an upstream provider speaks a different wire format.

In the examples below, replace `http://api.localhost:8088` with your production inference origin (e.g. `https://api.example.com`) and `sk_live_...` with an API key created in the Developer Portal (`app.<domain>`).

---

## Claude Code (Anthropic Messages)

CupLLM natively supports `/v1/messages`, `/v1/messages/count_tokens`, `x-api-key` authentication, 5-minute & 1-hour prompt caching, extended thinking with `signature` preservation, streaming tool use, and `anthropic-beta` header passthrough/filtering.

```sh
export ANTHROPIC_BASE_URL="http://api.localhost:8088"
export ANTHROPIC_API_KEY="sk_live_your_key"
claude
```

Direct `curl` check:

```sh
curl -fsS http://api.localhost:8088/v1/messages \
  -H "x-api-key: sk_live_your_key" \
  -H "anthropic-version: 2023-06-01" \
  -H "content-type: application/json" \
  -d '{
    "model": "claude-sonnet-4-5",
    "max_tokens": 256,
    "messages": [{ "role": "user", "content": "Hello from Claude Code" }]
  }'
```

---

## OpenAI Codex (OpenAI Responses)

CupLLM implements `/v1/responses` generation with its SSE events ([stored conversations](./protocol-compatibility.md#stored-conversations) through `previous_response_id` and background mode work with every upstream), `/v1/responses/input_tokens`, reasoning items (`encrypted_content`, preserved on native Responses channels), streaming `function_call` + multi-turn `function_call_output`, and strict JSON Schema structured outputs.

```sh
export OPENAI_BASE_URL="http://api.localhost:8088/v1"
export OPENAI_API_KEY="sk_live_your_key"
codex
```

Direct `curl` check:

```sh
curl -fsS http://api.localhost:8088/v1/responses \
  -H "Authorization: Bearer sk_live_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-5",
    "input": "Summarize the benefits of stateless LLM gateways."
  }'
```

---

## Cursor, Cline & OpenAI-Compatible Clients

Point any OpenAI-compatible IDE plugin or client to `http://api.localhost:8088/v1` with your `sk_live_...` API key:

- **Base URL**: `http://api.localhost:8088/v1` (or `https://api.example.com/v1`)
- **API Key**: `sk_live_your_key`

### OpenAI TypeScript / Node.js SDK

```ts
import OpenAI from "openai";

const client = new OpenAI({
  apiKey: process.env.CUPLLM_API_KEY,
  baseURL: "http://api.localhost:8088/v1",
});

const completion = await client.chat.completions.create({
  model: "gpt-4o",
  messages: [{ role: "user", content: "Write a hello world in Rust." }],
});
console.log(completion.choices[0]?.message.content);
```

### OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(
    api_key="sk_live_your_key",
    base_url="http://api.localhost:8088/v1",
)

resp = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Explain PostgreSQL BRIN indexes."}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in resp:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

---

## Anthropic SDK

```ts
import Anthropic from "@anthropic-ai/sdk";

const anthropic = new Anthropic({
  apiKey: process.env.CUPLLM_API_KEY,
  baseURL: "http://api.localhost:8088",
});

const message = await anthropic.messages.create({
  model: "claude-sonnet-4-5",
  max_tokens: 512,
  messages: [{ role: "user", content: "Compare Redis Lua scripts and MULTI/EXEC." }],
});
console.log(message.content);
```

---

## Google Gemini API & SDK

CupLLM serves Gemini routes at `/v1beta/models/{model}:generateContent`, `/v1beta/models/{model}:streamGenerateContent?alt=sse`, and `/v1beta/models/{model}:countTokens` (and accepts `/v1/models/...` aliases). Authenticate via the `x-goog-api-key` header (preferred) or `Authorization: Bearer`.

```sh
curl -fsS "http://api.localhost:8088/v1beta/models/gemini-2.5-flash:generateContent" \
  -H "x-goog-api-key: sk_live_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{ "role": "user", "parts": [{ "text": "Hello Gemini" }] }]
  }'
```

Streaming SSE:

```sh
curl -N "http://api.localhost:8088/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse" \
  -H "x-goog-api-key: sk_live_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "contents": [{ "role": "user", "parts": [{ "text": "Stream a haiku about latency." }] }]
  }'
```

---

## Cross-Protocol Translation

You do not need to change client SDKs when switching upstream providers. CupLLM's `@gateway/ai` engine translates text, images, function tools, reasoning effort, streaming SSE chunks, and usage metadata between:

- OpenAI Chat (`/v1/chat/completions`) ↔ Anthropic Messages ↔ OpenAI Responses ↔ Google Gemini
- Cloud enterprise auth adapters (Azure OpenAI, AWS Bedrock SigV4, Google Vertex AI OAuth)

See [Protocol Compatibility](./protocol-compatibility.md) for what is converted, what is adapted and reported in `x-gateway-dropped-fields`, and what is refused.

Upstream HTTP `400` and `422` validation errors are preserved verbatim so coding agents can inspect and recover from tool/schema mistakes without masking.

---

## OpenRouter-Compatible Ecosystem Queries

Every API key can also inspect its own quota, active catalog, model routing endpoints, wallet credits, and exact per-request cost:

```sh
# List models permitted for this API key (with real-time currency pricing)
curl -fsS http://api.localhost:8088/v1/models \
  -H "Authorization: Bearer sk_live_your_key"

# Inspect live latency, throughput, ZDR flags, and per-route pricing for a model
curl -fsS "http://api.localhost:8088/v1/models/gpt-4o/endpoints" \
  -H "Authorization: Bearer sk_live_your_key"

# Inspect API key limits, spend bucket, and member sub-quota
curl -fsS http://api.localhost:8088/v1/key \
  -H "Authorization: Bearer sk_live_your_key"

# Inspect organization wallet credits (restricted to org owners/admins)
curl -fsS http://api.localhost:8088/v1/credits \
  -H "Authorization: Bearer sk_live_your_key"

# Look up exact billed tokens, latency, TTFT, and cost by request_id or response_id
curl -fsS "http://api.localhost:8088/v1/generation?id=<x-request-id>" \
  -H "Authorization: Bearer sk_live_your_key"
```

---

## Smart Routing Extensions in Requests

Use OpenRouter-compatible model suffixes and `provider` routing hints directly in chat/responses requests (CupLLM strips these extension fields before forwarding upstream):

```json
{
  "model": "claude-sonnet-4-5:floor",
  "models": ["gpt-5", "gemini-2.5-pro"],
  "provider": {
    "order": ["anthropic", "bedrock"],
    "zdr": true,
    "allow_fallbacks": true
  },
  "messages": [{ "role": "user", "content": "Analyze this stack trace." }]
}
```

See [Providers & Smart Routing](./providers-and-routing.md) for all supported suffixes and `provider.*` fields.
