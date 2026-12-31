# Protocol Compatibility

CupLLM accepts OpenAI Chat, OpenAI Responses, Anthropic Messages, and Google Gemini requests, and can serve each of them from an upstream that speaks any of the four. When both sides speak the same protocol, the request and response pass through without conversion.

## Conversion Modes

| Mode               | Behavior                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `compat` (default) | Adapts what the target cannot express, and lists every lossy change in the `x-gateway-dropped-fields` response header         |
| `strict`           | Returns `422 conversion_loss` for any lossy change. Set `conversion_mode: "strict"` in the route's `request_policy` to use it |

A request that one route cannot serve moves to the next route without contacting the upstream. On same-protocol `compat` routes (including token counting), if no statically compatible route serves the request, the gateway falls back to sending the request to the same-protocol route with static model-profile parameter checks relaxed so newly introduced upstream parameters are decided by the upstream itself (`strict` mode, cross-protocol routes, explicit route policies, token budget bounds, and metering/pricing checks remain enforced locally). If no route can serve it, the client receives the first error.

## Requests

### Conversation and tools

- **Tool names and call IDs**: names the target does not accept are sent under a stable alias and restored in the response, streaming included. Call IDs the target does not accept are replaced consistently across the history. Aliases cannot take an ID already used by another call.
- **Tool results**: every call is followed by its results before the conversation is sent, because upstreams refuse anything else. Misplaced results, including results after text within one user turn, move next to their call (`tool_calls.result_order`), a missing result (including at the end of the history) is filled with a short note (`tool_calls.missing_result`), and a result without a call becomes text (`tool_result.without_call`).
- **Null fields** count as absent, so assistant messages dumped by an SDK can be sent back unchanged.
- **Tool loading hints** (`defer_loading`, `allowed_callers` that includes `direct`, `input_examples`) are dropped. A tool callable only from code execution is refused.
- **Malformed tool arguments** in the history are wrapped as `{"raw_arguments": "..."}` when the target needs an object (`tool_calls.arguments`).
- **System messages in the middle of a conversation** become labelled user text at the same position for Claude and Gemini (`message.system_position`). They then carry user-level authority only.
- **Tool history on Gemini 3 and later**: calls made by another provider have no thought signature, so the gateway sends the bypass value Google documents. Google warns that this can lower answer quality.

### Images, documents, and audio

- **Images**: HTTPS image links are passed to Gemini as `fileData`. Images and PDFs in tool results are moved next to the tool result for Chat and Gemini (`function_call_output.image_role`).
- **PDFs**: base64 PDFs convert between all four protocols, and PDF URLs convert to every protocol except Chat. The target must declare [PDF support](./providers-and-routing.md#pdf-input). Plain-text documents and Claude `search_result` blocks are sent as text.
- **Audio input** converts only to targets whose model profile declares the format. Messages upstreams have no audio input.
- **Video input**: Chat `video_url` parts and Gemini inline or linked videos convert to each other when the model profile declares [video support](./providers-and-routing.md#video-input). The input reservation is estimated from the file size, and a linked video counts as one minute. Responses and Claude have no video input. Gemini `videoMetadata` is refused.
- **Audio output**: Chat `modalities: ["text", "audio"]` with `audio` and Gemini `responseModalities: ["AUDIO"]` with `speechConfig` convert to each other. Voice names are passed through unchanged, so use names the upstream knows. Gemini upstreams deliver `wav` and `pcm16`, and `pcm16` only when streaming. They return no transcript, so the spoken words cannot be reviewed by content moderation. Requests for several speakers are refused, and Responses and Claude cannot carry generated audio.
- **Provider-stored files** (`file_id`, Gemini Files URIs) work only on that provider's native routes.
  - File URI validation allows up to 8192 UTF-8 bytes and four path decoding passes. Exceeding either limit returns `400 invalid_request` before file lookup and dispatch.
  - The gateway records which organization uploaded or generated each file. A request that names any other file gets `404`, so files uploaded outside the gateway, or before this record existed, must be uploaded again through `POST /v1/files`. Keys of organization members with the `MEMBER` role only reach files of that member.
  - A request always goes to the provider key that holds its files. Files held by different keys, or by a provider that does not serve the requested model, get `400`.
  - The cost reservation includes an estimate based on file size and type. Billing uses the provider's reported usage.
  - `gs://` URIs and `vector_store_ids` are not checked. They are read with the channel's credentials, so do not give those credentials access to data that customers must not see.

### Reasoning

- **Effort**: a level the target lacks becomes the nearest lower level, or the lowest one it has. Token budgets and levels are converted in both directions. If the model has no reasoning control, the hint is dropped.
- **Turning reasoning off** is never replaced with low effort. A model that cannot turn it off is skipped.
- **Budget-based Claude models**: the budget is kept below `max_tokens`. Thinking is left out for forced tool calls and for tool loops whose history has no Claude signature.
- **Claude signatures** are returned to Chat clients in `thinking_blocks`, to Responses clients in `encrypted_content`, and to Gemini clients in `thoughtSignature`. Send the assistant turn back unchanged to keep the reasoning. If its text was edited, that reasoning is dropped instead of causing an upstream error.
- **Switching upstreams mid-conversation**: search results and signatures that the gateway created for another upstream are removed before a native request is sent. Unsigned thinking is also removed for providers with `requires_signed_thinking`, which the built-in Claude presets set.

### Output format and sampling

- **Structured output on Claude**: constraints Claude does not enforce, such as `minimum` or `maxItems`, move into the field's `description`, and `oneOf` becomes `anyOf`. This is reported as `response_format.schema_constraints`, so validate the result yourself.
- **Sampling on Claude**: `temperature` is capped at `1`, `top_p` is dropped when `temperature` is also set, and values the model rejects are dropped.
- **Stop sequences** are cut to 4 for Chat and 5 for Gemini. Whitespace-only sequences are dropped for Claude.

- **Several candidates**: Chat `n` and Gemini `candidateCount` convert to each other, streaming included. Responses and Claude upstreams return one answer only, so those routes are skipped. The limit is 128 for Chat and text completions and 8 for Gemini. Whole and streamed answers keep the provider's candidate indices even when fewer answers arrive. Indices must be unique within an event and fall in the requested range, starting at zero. The output limit applies to each candidate, and the reservation covers all of them. Several candidates cannot be combined with server-side tools. Content review checks each candidate separately, and one blocked candidate blocks the whole answer.
- **Token log probabilities** convert between Chat, Responses, and Gemini, for requests and answers, streaming included. Claude has none, so the request is refused there.
- **Verbosity**: Chat `verbosity` is sent to Responses as `text.verbosity`. Other targets drop it.

### Stored conversations

`/v1/responses` supports `previous_response_id` and `conversation` on every upstream. The gateway keeps each turn itself and sends the whole conversation, so a conversation can move between providers and models.

- Responses are stored by default, as in the OpenAI API. Set `store: false` or `provider.zdr: true` to keep nothing. An organization that only allows zero-retention providers stores nothing either. The upstream always receives `store: false` when the client sends `store`.
- Content is encrypted with `ENCRYPTION_KEYS` and deleted after `RESPONSE_STORE_TTL_DAYS` (30 by default, `0` turns storage off). Continuing a conversation renews all its turns.
- Only the organization that created a response can read it. Keys of members with the `MEMBER` role see only that member's responses.
- `instructions` and `tools` are not carried over. Send them with every request.
- Earlier turns are billed as input tokens every time. A continued request whose combined history and new body exceed the UTF-8 request size limit returns `413 conversation_too_large`.
- A `conversation` is created and managed under `/v1/conversations`. Each completed turn adds its input and output, also with `store: false`. A failed or cancelled turn adds nothing. Conversations do not expire; delete them when they are no longer needed.
- Creating or changing a conversation counts toward the organization and API key RPM limits. Each organization can store `CONVERSATION_STORAGE_MB` (1024 by default, measured encrypted). When it is full, new conversations, new items, and `/v1/responses` requests with `conversation` return `403 conversation_storage_full` before any upstream call. Metadata growth is checked against the same limit. Shrinking metadata remains possible when full. A turn that was already running is still saved, so usage can pass the limit slightly.
- `previous_response_id` and `conversation` cannot be combined, and a response made inside a conversation can only be continued through that conversation.
- If storing fails, the answer is still delivered with `store: false`, and the gateway reports `response_store_failed` under **System Events** in the admin console. A background response has no other way to deliver its answer, so the gateway keeps trying to store it for 5 minutes during a database outage.

### Background responses

`background: true` works with every upstream. The request returns at once with the status `queued`, and the gateway keeps working after the client disconnects.

- Read the result with `GET /v1/responses/:id`, and stop it with `POST /v1/responses/:id/cancel`. Both work on every gateway instance. Cancelling closes the upstream request; output produced until then is billed like any other interrupted request.
- With `stream: true`, a dropped stream continues with `GET /v1/responses/:id?stream=true&starting_after=<sequence_number>`. Events are kept for one day.
- With `store: false`, the result is kept while the response is running and stays readable for 10 minutes after it finishes.
- The run lives in the gateway process that accepted it. If that process stops, the response is reported as `failed` within 30 seconds and is not retried.
- `provider.zdr: true` and completion windows other than `soonest` are refused. Background mode and conversations need response storage to be on.

### Caching, search, and priced options

Cache markers on request envelopes, messages, content blocks and tool declarations do not change a conversation's measured text. Fields with the same names inside a tool schema or argument remain part of that text and cannot request a cache write.

- **Prompt caching**: `cache_control`, or an explicit `prompt_cache_breakpoint`, is forwarded to Claude as `cache_control`. Other targets drop it, so the prompt is billed without explicit caching.
- **Web search**: Responses `web_search`, Claude `web_search_*`, Gemini `googleSearch`, and Chat `web_search_options` convert to each other. A converted search runs only when the model has a `web_search_calls` price and the upstream reports search counts. Chat and Gemini upstreams also need a `usage_aliases` rule for `web_search_calls`. Call limits and domain filters are never widened: a target that cannot express them is skipped.
- **Code execution**: Responses `code_interpreter`, Claude `code_execution_*`, and Gemini `codeExecution` convert to each other, and clients see the code and its output in their own format. The model needs a `code_interpreter_sessions` price, and Gemini upstreams need a `usage_aliases` rule for it. Existing containers, preloaded files, network policies, and forced execution on Gemini are refused. Earlier runs are left out when a conversation is converted.
- **Files written by hosted code**: files from Claude reach Responses clients as `container_file_citation` annotations at the end of the last message, and files from a Responses upstream reach Claude clients as code execution output. Chat and Gemini have no field for them. Download them from `/v1/containers/:containerId/files/:fileId/content` or `/v1/files/:fileId/content`. Only the organization that generated a file can access it, until it is deleted or the provider removes it. The gateway does not delete files at the provider by itself; use the `DELETE` route.
- **Web fetch**: Claude `web_fetch_*` and Gemini `urlContext` are billed by the `web_fetch_calls` price. Claude reports the number of fetches. Gemini lists the pages, and each distinct URL in an answer counts once.
- **MCP**: remote MCP servers in Responses (`mcp` tools) and Claude (`mcp_servers` and `mcp_toolset`) are billed by the `mcp_calls` price. Every call counts, including a failed one. Listing a server's tools and asking for approval are free. OpenAI documents `max_tool_calls` only for built-in tools, so it does not lower the amount reserved when MCP is used. Claude also needs an `mcp-client-*` value in the `anthropic-beta` header.
- **Per-call prices**: the fee is added to the token price. Both tools run at the provider, which connects to the pages and servers itself, and fetched content is billed as input tokens. The gateway reserves up to 100 calls per tool unless the request or the price's `ceilings` sets a lower number. Calls made before a delivered stream breaks off are billed.
- **Priced options**: on native and converted routes alike, options that cost extra are refused with `422` until the operator prices them. Hosted web search, web fetch, file search, code execution, and MCP need a rate for their call count; otherwise the error is `unmetered_tool`. A non-default `service_tier`, Claude `speed: "fast"`, and a non-global `inference_geo` need a matching price rule; otherwise the error is `billing_ceiling`. A rate of `0` counts as a price.

### Custom tools and legacy functions

- **Custom tools** in Chat and Responses requests reach other protocols as a function with one `input` string, and calls return to the client as custom calls with the original text. Because the input can only be checked when it is complete, a streamed custom call arrives in one piece. A `grammar` format becomes an instruction in the tool description, so the upstream does not enforce it. It is reported as `tool.format`, and `strict` mode refuses it.
- **Legacy `functions`**, `function_call`, and `role: "function"` messages in Chat requests are converted like tools. The client receives `function_call` and the `function_call` finish reason. That format holds one call per answer, so the upstream is asked not to call tools in parallel. Gemini has no such setting: this is reported as `parallel_tool_calls`, only the first call is delivered, and `strict` mode refuses the request. `functions` and `tools` cannot be combined.
- Both also work on Chat upstreams that accept only function tools, when the provider sets [`function_tools_only`](./providers-and-routing.md#tool-formats-and-reasoning-history).

## Responses

The Gateway buffers role-only frames until it sees generated content, measured input or a valid end. An upstream failure with only role metadata has no billable answer. A pre-content disconnect still allows the upstream to supply measured input within the disconnect window. Once a protocol has ended, its final usage remains authoritative even if HTTP has not closed.

The Gateway releases metered text after the cumulative checkpoint or settlement is acknowledged. If final storage fails, it withholds the unsaved tail and reports the billing failure. The following rules apply to content the client protocol can represent.

- **Refusals** reach Messages and Gemini clients as text with the `refusal` or `SAFETY` finish reason.
- **Unknown finish reasons** are treated as a normal stop. A reason that means the provider failed ends the answer with the length reason if it has content. Without content the attempt fails with `provider_failed`.
- **Unreadable or unknown parts**, such as a new content type, a malformed citation, or a stream event that is not JSON, are left out. The rest is delivered. Same-protocol answers keep fields, unknown non-error/non-pending statuses (never persisted as `completed`), non-failure finish-only choices, and unknown extension stream events the gateway does not know.
- **Stream events that are not whole JSON** are put back together when nothing is missing: events separated by a single line break, one object spread over several lines or events, unescaped line breaks and tabs inside text, and objects without the `data:` prefix. An object whose remainder never arrives is left out, because its text and counts cannot be trusted.
- **Unexpected candidate numbers** are renumbered. The first accepted source index keeps its slot across frames, including when only one candidate was requested. Candidates beyond the requested count are left out.
- **Tool arguments that are not valid JSON**: a non-streaming Messages or Gemini answer omits the call and keeps the text. Messages streams forward the arguments as sent.
- **Damaged characters** (invalid UTF-8) are replaced with `U+FFFD`.
- **Answers cut off inside tool arguments** end with the length reason. The incomplete call is omitted, except in Messages streams, where the partial JSON has already been sent.
- **Missing tool call IDs** are generated.
- **Conflicting usage numbers**: if the total an upstream reports does not match its parts, the answer is delivered and billed by its input and output counts. The request log carries the notice `usage_conflict`, and the gateway increments `stg_gateway_usage_conflicts_total`.
- **Generated images** from Gemini reach Responses clients as `image_generation_call` items and Chat clients in `message.images`, an extension also used by OpenRouter and LiteLLM. Chat clients request them with `modalities: ["text", "image"]`. Claude's protocol cannot carry them.
- **Claude server tool steps** without an equivalent, such as tool search, are left out of converted answers.
- **Chat reasoning text** is read from `reasoning_content` or `reasoning`. Set `reasoning_field` on the provider if it uses another name.
- **Interleaved parallel tool calls** are reordered into valid block sequences for Messages and Gemini clients.

When the gateway had to adjust an answer in one of these ways, it adds a notice for each kind of change to the request log and increments `stg_gateway_upstream_output_adaptations_total`. The admin console explains each notice in **Request Logs**, and channel health counts the affected requests.

An answer fails only if nothing in it can be delivered: the response is not JSON, the upstream reported an error without content, or the client's protocol cannot carry any of it.

For streams:

- Once the answer has finished, or the upstream sent `[DONE]` after content, the gateway adds any missing closing events. Errors and stray data after that point are ignored.
- A stream that breaks off earlier, or that carries an upstream error, delivers the content received so far and ends with an error event. It is never presented as complete, and the delivered content is billed.

## Unsupported

These requests return `422` when conversion is needed. A route that speaks the client's protocol can still serve them, subject to the pricing rules above:

- Function tools combined with web search or code execution on Gemini
- Web fetch and MCP, which only run on a route that speaks the client's protocol
- Hosted file search, because a vector store exists only at the provider that created it
- Code execution for Chat upstreams, which have no such tool
- Video input for Responses and Claude upstreams, and audio output for Responses and Claude

These are refused on every route because their cost cannot be bounded or metered:

- More than one prompt in a text completion
- Gemini `cachedContent` and Claude context compaction
- Responses `prompt` and `item_reference`, and Claude `container`
- Server-side tools without a billing dimension, such as `image_generation`
