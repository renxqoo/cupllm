import { optionalObject, text } from "../../values/errors.ts";
import {
  isAudioResponse,
  isConversationalOperation,
  type Operation,
  type PlaygroundOperation,
  type Usage,
  type UsageDialect,
} from "../../values/vocabulary.ts";
import { promptCacheWrites, publicPromptTokens } from "../usage/public.ts";
import { extractStreamUsage, openAIStreamUsageTotal, providerUsageTotal } from "../usage/usage.ts";
import { hasConversationCompletion, isNamedStreamFailure } from "../wire/finish.ts";
import { SSEParser } from "../wire/sse.ts";
import {
  buildPlaygroundRequest,
  playgroundImageUrls,
  readPlaygroundResponse,
  type PlaygroundText,
  type PlaygroundTurn,
} from "./request.ts";

export type PlaygroundRequest = {
  protocol: PlaygroundOperation;
  model: string;
  api_key?: string;
  stream: boolean;
  body: Record<string, unknown>;
};

export type PlaygroundResponseInfo = {
  status: number;
  latencyMs: number;
  requestId?: string;
  routedModel?: string;
  cost?: string;
};

export type PlaygroundProgress = PlaygroundText & { ttftMs?: number };

export type PlaygroundRun = PlaygroundProgress & {
  meta: PlaygroundResponseInfo;
  elapsedMs: number;
  raw?: unknown;
  audio?: Blob;
  imageUrls?: string[];
};

export type PlaygroundRunOptions = {
  operation: PlaygroundOperation;
  model: string;
  apiKey?: string;
  systemPrompt: string;
  history?: readonly PlaygroundTurn[];
  userPrompt: string;
  maxTokens: string;
  temperature: string;
  stream: boolean;
  send(request: PlaygroundRequest, signal: AbortSignal): Promise<Response>;
  signal: AbortSignal;
  captureFrames?: boolean;
  onResponse?: (info: PlaygroundResponseInfo) => void;
  onProgress?: (progress: PlaygroundProgress) => void;
};

export type PlaygroundUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  cacheWrite12hTokens?: number;
};

const MAX_ERROR_BODY_BYTES = 65_536;
const MAX_ERROR_FALLBACK_CHARS = 400;

export async function readPlaygroundStream(
  body: ReadableStream<Uint8Array>,
  protocol: Operation,
  onFrame: (body: Record<string, unknown>) => void,
): Promise<void> {
  const parser = new SSEParser();
  const reader = body.getReader();
  let reachedEof = false;
  let complete = false;
  try {
    while (!reachedEof) {
      const { done, value } = await reader.read();
      reachedEof = done;
      const { events, error: framingError } = parser.read(value ?? new Uint8Array(), done);
      for (const event of events) {
        const namedError = isNamedStreamFailure(event.event);
        if (!event.data) {
          if (namedError) throw new Error("Stream failed");
          continue;
        }
        if (event.data === "[DONE]" && protocol === "chat") {
          if (namedError) throw new Error("Stream failed");
          complete = true;
          continue;
        }
        const parsed = optionalObject(JSON.parse(event.data));
        const kind = text(parsed.type, event.event);
        const error = parsed.error ?? optionalObject(parsed.response).error;
        if (error || namedError || isNamedStreamFailure(kind)) {
          throw new Error(
            text(optionalObject(error).message, text(parsed.message, "Stream failed")),
          );
        }
        const typed =
          (protocol === "responses" || protocol === "messages") &&
          typeof parsed.type !== "string" &&
          event.event !== "message"
            ? { ...parsed, type: kind }
            : parsed;
        if (protocol === "messages") complete ||= kind === "message_stop";
        else if (protocol === "responses") {
          complete ||= hasConversationCompletion("responses", typed);
        } else if (protocol === "gemini") {
          complete ||= hasConversationCompletion("gemini", typed);
        }
        onFrame(typed);
      }
      if (framingError) throw framingError;
    }
    if (!complete || parser.incomplete) throw new Error("Stream ended before completion");
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readBoundedErrorText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reachedEof = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function responseInfo(response: Response, started: number): PlaygroundResponseInfo {
  const latency = response.headers.get("x-playground-latency-ms");
  const requestId = response.headers.get("x-request-id");
  const routedModel = response.headers.get("x-gateway-routed-model");
  const costDecimal = response.headers.get("x-gateway-cost-decimal");
  const costCurrency = response.headers.get("x-gateway-cost-currency");
  return {
    status: response.status,
    latencyMs:
      latency !== null && Number.isFinite(Number(latency))
        ? Number(latency)
        : Math.round(performance.now() - started),
    ...(requestId && { requestId }),
    ...(routedModel && { routedModel }),
    ...(costDecimal && { cost: [costDecimal, costCurrency].filter(Boolean).join(" ") }),
  };
}

export async function executePlaygroundRun(
  options: PlaygroundRunOptions,
  readDelta: (operation: PlaygroundOperation, body: Record<string, unknown>) => PlaygroundText,
): Promise<PlaygroundRun> {
  const { operation, model, signal } = options;
  const apiKey = options.apiKey?.trim();
  const stream = options.stream && isConversationalOperation(operation);
  const parsedTemperature = Number(options.temperature);
  const body = buildPlaygroundRequest({
    ...options,
    stream,
    systemPrompt: options.systemPrompt.trim(),
    maxTokens: Math.max(1, Number(options.maxTokens) || 512),
    temperature: Number.isFinite(parsedTemperature) ? parsedTemperature : 0.7,
  });
  const started = performance.now();
  const requestSignal =
    stream || operation === "speech"
      ? signal
      : AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  const response = await options.send(
    {
      protocol: operation,
      model,
      stream,
      ...(apiKey && { api_key: apiKey }),
      body,
    },
    requestSignal,
  );
  if (requestSignal.aborted) {
    await response.body?.cancel().catch(() => undefined);
    requestSignal.throwIfAborted();
  }
  const meta = responseInfo(response, started);
  options.onResponse?.(meta);
  const elapsed = () => Math.round(performance.now() - started);
  if (!response.ok) {
    const raw = await readBoundedErrorText(response, MAX_ERROR_BODY_BYTES);
    const fallback = raw.trim().slice(0, MAX_ERROR_FALLBACK_CHARS) || "Request failed";
    let message = fallback;
    let code: string | undefined;
    try {
      const parsed = optionalObject(JSON.parse(raw));
      const errObj = optionalObject(parsed.error);
      const extractedMessage = text(errObj.message, text(parsed.message));
      if (extractedMessage) message = extractedMessage;
      const extractedCode = text(errObj.code, text(parsed.code));
      if (extractedCode) code = extractedCode;
    } catch {}
    const error = new Error(
      code && !message.includes(code)
        ? `HTTP ${response.status} (${code}): ${message}`
        : `HTTP ${response.status}: ${message}`,
    ) as Error & { code?: string };
    if (code) error.code = code;
    throw error;
  }
  if (isAudioResponse(operation, response.headers.get("content-type") ?? "")) {
    const audio = await response.blob();
    requestSignal.throwIfAborted();
    return {
      meta,
      elapsedMs: elapsed(),
      audio,
      text: `Audio generated (${audio.size} bytes, ${audio.type || "audio/mpeg"})`,
      reasoning: "",
    };
  }
  if (!stream) {
    const raw: unknown = await response.json();
    requestSignal.throwIfAborted();
    const parsed = optionalObject(raw);
    const elapsedMs = elapsed();
    return {
      meta: { ...meta, latencyMs: elapsedMs },
      elapsedMs,
      raw,
      ...readPlaygroundResponse(operation, parsed),
      ...(operation === "images" && { imageUrls: playgroundImageUrls(parsed) }),
    };
  }
  if (!response.body) throw new Error("Empty response stream");
  if (!/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body.cancel().catch(() => undefined);
    throw new Error("Gateway did not return an SSE response");
  }
  let output = "";
  let reasoning = "";
  let ttftMs: number | undefined;
  const frames: Record<string, unknown>[] | undefined = options.captureFrames ? [] : undefined;
  await readPlaygroundStream(response.body, operation, (frame) => {
    signal.throwIfAborted();
    frames?.push(frame);
    const delta = readDelta(operation, frame);
    if (!delta.text && !delta.reasoning) return;
    ttftMs ??= Math.round(performance.now() - started);
    output += delta.text;
    reasoning += delta.reasoning;
    options.onProgress?.({ text: output, reasoning, ttftMs });
  });
  signal.throwIfAborted();
  const elapsedMs = elapsed();
  return {
    meta: { ...meta, latencyMs: elapsedMs },
    elapsedMs,
    text: output,
    reasoning,
    ...(ttftMs !== undefined && { ttftMs }),
    raw: frames,
  };
}

function playgroundUsageDialect(protocol: PlaygroundOperation): UsageDialect {
  if (protocol === "gemini") return "gemini";
  if (protocol === "messages") return "anthropic";
  return "openai";
}

function toSafeUsageCount(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

export function extractPlaygroundUsage(
  protocol: PlaygroundOperation,
  payload: unknown,
): PlaygroundUsage | undefined {
  const dialect = playgroundUsageDialect(protocol);
  const items = Array.isArray(payload) ? payload : [payload];
  let acc: Usage | undefined;
  let reportedTotal: number | undefined;
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    try {
      const extracted = extractStreamUsage(record, protocol, dialect, acc);
      if (extracted.usage) acc = extracted.usage;
    } catch {}
    try {
      const totalStr =
        dialect === "openai"
          ? openAIStreamUsageTotal(record, protocol)
          : providerUsageTotal(record, dialect);
      const parsedTotal = toSafeUsageCount(totalStr);
      if (parsedTotal !== undefined) reportedTotal = parsedTotal;
    } catch {}
  }
  const inputTokens = toSafeUsageCount(acc?.input_tokens);
  const outputTokens = toSafeUsageCount(acc?.output_tokens);
  const reasoningTokens = toSafeUsageCount(acc?.reasoning_tokens);
  const cacheReadTokens = toSafeUsageCount(acc?.cached_input_tokens);
  const cacheWriteTokens = toSafeUsageCount(acc && promptCacheWrites(acc)?.toString());
  const cacheWrite5mTokens = toSafeUsageCount(acc?.cache_write_5m_tokens);
  const cacheWrite1hTokens = toSafeUsageCount(acc?.cache_write_1h_tokens);
  const cacheWrite12hTokens = toSafeUsageCount(acc?.cache_write_12h_tokens);
  if (inputTokens === undefined && outputTokens === undefined && reportedTotal === undefined) {
    return undefined;
  }
  const totalTokens =
    reportedTotal ??
    (acc && inputTokens !== undefined && outputTokens !== undefined
      ? toSafeUsageCount((publicPromptTokens(acc) + BigInt(outputTokens)).toString())
      : undefined);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens } : {}),
    ...(cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens } : {}),
    ...(cacheWrite12hTokens !== undefined ? { cacheWrite12hTokens } : {}),
  };
}
