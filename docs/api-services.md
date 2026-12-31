# API Services

An API service makes any HTTP API available to customers through the gateway, for example a search or company data API. An operator defines it as configuration. No code or release is needed.

Customers call `/v1/services/{slug}/{path}` with their existing API key:

```bash
curl "https://api.example.com/v1/services/web-data/search?lang=en" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"q": "coffee cups"}'
```

## Set Up a Service

In the admin console:

1. Under **渠道与密钥池** (channels), create a channel with the `HTTP API` preset. Enter the upstream address, choose how the key is sent, and add the upstream key.
2. Under **API 服务** (API services), create a service and select its channels.
3. Add the endpoints with method and path, and set a price per call for each.
4. Use **试用** (try out) with an API key to send a real, billed request.

Method, path, and slug cannot be changed later, because customers and API key limits refer to them. To change them, delete the endpoint and create it again. For a price by quantity, create a formula price for the endpoint in the pricing center.

The same actions are available under `/admin/v1/services`. Prices use `/admin/v1/pricing/versions` with the endpoint's `model_id`. Prices that charge neither per call nor by formula are refused with `422` `service_price_unsupported`.

## What Customers See

The developer portal lists services under **API 服务**, with prices, a cURL example, and a try-out that sends a real, billed request with the customer's own key. The list comes from `GET /api/v1/services`. It contains only endpoints that can be called: enabled, priced, and part of an enabled service with a positive-weight binding to an enabled channel with a usable key. Temporary routing limits may still prevent a call. Upstream addresses and channels are not included. Service endpoints can also be selected in API key limits, usage, and request logs.

## Definition

| Part     | Table                   | Content                                                                     |
| -------- | ----------------------- | --------------------------------------------------------------------------- |
| Service  | `api_services`          | `slug`, name, description, enabled                                          |
| Endpoint | `api_service_endpoints` | Method, path, description, and whether a write is safe to retry             |
| Upstream | `api_service_channels`  | Channels that serve every endpoint of the service, with priority and weight |

- A path can contain parameters such as `/company/{id}`. A parameter matches exactly one path segment. Fixed segments win over parameters. Anything that is not defined returns `404` `service_endpoint_not_found`.
- Each endpoint owns a `models` row with `kind = 'service'` and the public ID `service:<slug>:<METHOD> <path>`. Prices, rate limits, API key `allowed_models`, organization routing preferences, usage, and request logs use this ID. Service endpoints are not listed in `/v1/models` and cannot be called as models.
- Channels use the `http_api` preset. The upstream address is the channel's `base_url` followed by the endpoint path. `routing_policy.auth` sets how the channel key is sent: `bearer` (default), `header` with `header_name` and an optional `prefix`, `query` with `param_name`, or `none`. `routing_policy.extra_headers` adds fixed headers.

## What Is Forwarded

- The gateway relays request bytes up to `MAX_BODY_BYTES`. Nonempty JSON requests must parse or they return `400 invalid_json`. Objects and arrays are available to pricing extractors. JSON scalars and `null` are valid payloads without extractable fields. Only absent or `identity` content encoding is accepted. Other encodings return `415 unsupported_content_encoding`.
- Only these request headers are forwarded: `Accept`, `Accept-Language`, `Content-Type`, `Content-Encoding`, `Content-Language`, `Range`, and `Idempotency-Key`. The customer's API key, cookies, and IP address are never sent upstream. A gateway key in the query is removed.
- JSON answers are returned as received. Files and streams are relayed as they arrive. An upstream redirect is not followed and returns `502` `upstream_redirect`.
- The SSRF protection for channels also applies to services.

## Price

An endpoint without a price returns `422` `service_not_priced`. Two kinds of prices count:

- a price with a `requests` rate, which charges per call
- a formula price for this endpoint. It can read a number from a JSON answer, such as `results.length` for the number of results, with a response extractor.

A price for all models counts only if it has a `requests` rate. Formula quantities are not available for files and streams. Cost-plus formulas read the baseline supplier's quantities using its own extractors. After a successful JSON response starts, the gateway finishes reading it for billing even if the client disconnects. The size and timeout limits still apply.

| Outcome                                                        | Charged |
| -------------------------------------------------------------- | ------- |
| Upstream answered with `2xx`                                   | Yes     |
| The client disconnected after the upstream answered with `2xx` | Yes     |
| Upstream error, timeout, or redirect                           | No      |
| The upstream broke off a file or stream                        | No      |

## Failover

`GET` endpoints, and endpoints marked `retry_safe`, move to the next channel after a network error, a timeout, `429`, or `5xx`. Other endpoints may already have taken effect upstream, so the gateway moves on only when the request was never sent. Each candidate must fit the reserved budget before dispatch. The gateway skips a more expensive route if it cannot increase the reservation.

## Limits

Asynchronous tasks, WebSocket, and converting parameters between different upstreams are not supported.
