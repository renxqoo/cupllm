import { optionalObject, text } from "../../values/errors.ts";
import {
  isConversationalOperation,
  type Operation,
  type PlaygroundOperation,
} from "../../values/vocabulary.ts";
import { readChatContent, readMessagesText } from "../wire/conversation-text.ts";

export type PlaygroundTurn = { role: "user" | "assistant"; content: string };

export type PlaygroundText = { text: string; reasoning: string };

export function playgroundRecords(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(optionalObject) : [];
}

function joinText(texts: string[], thoughts: string[]): PlaygroundText {
  return { text: texts.join(""), reasoning: thoughts.join("\n") };
}

export function readGeminiPlaygroundText(body: Record<string, unknown>): PlaygroundText {
  const texts: string[] = [];
  const thoughts: string[] = [];
  for (const part of playgroundRecords(
    optionalObject(playgroundRecords(body.candidates)[0]?.content).parts,
  )) {
    if (typeof part.text !== "string") continue;
    if (part.thought === true) thoughts.push(part.text);
    else texts.push(part.text);
  }
  return joinText(texts, thoughts);
}

export function buildPlaygroundRequest(params: {
  operation: PlaygroundOperation;
  model: string;
  systemPrompt: string;
  history?: readonly PlaygroundTurn[];
  userPrompt: string;
  maxTokens: number;
  temperature: number;
  stream: boolean;
}): Record<string, unknown> {
  const { operation, model, systemPrompt, userPrompt, maxTokens, temperature, stream } = params;
  if (operation === "images") return { model, prompt: userPrompt, n: 1 };
  if (operation === "videos") return { model, prompt: userPrompt, ratio: "16:9" };
  if (operation === "speech") return { model, input: userPrompt, response_format: "mp3" };
  if (operation === "music") return { model, prompt: userPrompt };
  if (operation === "embeddings") return { model, input: userPrompt };
  if (operation === "rerank") {
    return {
      model,
      query: userPrompt,
      documents: systemPrompt
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    };
  }
  const turns = [
    ...(params.history ?? []).map(({ role, content }) => ({ role, content })),
    { role: "user" as const, content: userPrompt },
  ];
  if (operation === "responses") {
    return {
      model,
      ...(systemPrompt ? { instructions: systemPrompt } : {}),
      input: turns,
      max_output_tokens: maxTokens,
      temperature,
      stream,
    };
  }
  if (operation === "messages") {
    return {
      model,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: turns,
      max_tokens: maxTokens,
      temperature,
      stream,
    };
  }
  if (operation === "gemini") {
    return {
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: turns.map((turn) => ({
        role: turn.role === "assistant" ? "model" : "user",
        parts: [{ text: turn.content }],
      })),
      generationConfig: { maxOutputTokens: maxTokens, temperature },
    };
  }
  return {
    model,
    messages: [...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []), ...turns],
    max_tokens: maxTokens,
    temperature,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

export function readPlaygroundResponse(
  operation: PlaygroundOperation,
  body: Record<string, unknown>,
): PlaygroundText {
  if (operation === "chat") {
    const message = optionalObject(playgroundRecords(body.choices)[0]?.message);
    return {
      text: readChatContent(message.content).join(""),
      reasoning: text(message.reasoning_content),
    };
  }
  if (operation === "responses") {
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const item of playgroundRecords(body.output)) {
      if (item.type === "reasoning") {
        for (const summary of playgroundRecords(item.summary)) {
          if (typeof summary.text === "string") thoughts.push(summary.text);
        }
      }
      if (item.type === "message") {
        for (const part of playgroundRecords(item.content)) {
          if (typeof part.text === "string") texts.push(part.text);
        }
      }
    }
    return joinText(texts, thoughts);
  }
  if (operation === "messages") {
    const texts: string[] = [];
    const thoughts: string[] = [];
    for (const block of playgroundRecords(body.content)) {
      const content = readMessagesText(block);
      if (content?.value) (content.type === "text" ? texts : thoughts).push(content.value);
    }
    return joinText(texts, thoughts);
  }
  if (operation === "gemini") return readGeminiPlaygroundText(body);
  if (operation === "images") {
    const summary = JSON.stringify(
      body,
      (key, value: unknown) =>
        typeof value === "string" && (key === "b64_json" || /^data:image\//i.test(value))
          ? "[image data omitted]"
          : value,
      2,
    );
    return { text: summary, reasoning: "" };
  }
  return { text: JSON.stringify(body, null, 2), reasoning: "" };
}

const SAFE_PLAYGROUND_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;

function isSafePlaygroundImageUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (SAFE_PLAYGROUND_DATA_IMAGE_RE.test(trimmed)) return true;
  if (!URL.canParse(trimmed)) return false;
  const parsed = new URL(trimmed);
  return parsed.protocol === "https:" || parsed.protocol === "http:";
}

export function playgroundImageUrls(body: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const pushSafe = (candidate: string) => {
    const trimmed = candidate.trim();
    if (isSafePlaygroundImageUrl(trimmed)) urls.push(trimmed);
  };
  for (const item of Array.isArray(body.data) ? body.data : []) {
    if (typeof item === "string") pushSafe(item);
    else {
      const image = optionalObject(item);
      if (typeof image.url === "string") pushSafe(image.url);
      else if (typeof image.b64_json === "string") {
        pushSafe(`data:image/png;base64,${image.b64_json}`);
      }
    }
  }
  for (const url of Array.isArray(optionalObject(body.data).image_urls)
    ? (optionalObject(body.data).image_urls as unknown[])
    : []) {
    if (typeof url === "string") pushSafe(url);
  }
  return urls;
}

export function playgroundProtocolHeaders(operation: Operation): Record<string, string> {
  return operation === "messages" ? { "anthropic-version": "2023-06-01" } : {};
}

export function preparePlaygroundForwardBody(
  operation: PlaygroundOperation,
  model: string,
  body: Record<string, unknown>,
  stream?: boolean,
): Record<string, unknown> {
  if (operation === "gemini") {
    const { stream: _, model: _model, ...geminiBody } = body;
    return geminiBody;
  }
  return {
    ...body,
    ...(isConversationalOperation(operation) && stream !== undefined ? { stream } : {}),
    model,
  };
}

function shellSingleQuote(value: string): string {
  const clean = value.replace(/[\r\n\0]/g, "");
  return `'${clean.replaceAll("'", "'\\''")}'`;
}

function shellDoubleQuoteLiteral(input: string): string {
  return input.replace(/[\r\n\0]/g, "").replace(/[\\"`$]/g, "\\$&");
}

const AUTH_PLACEHOLDER_HEADERS = new Set(["authorization", "x-api-key", "x-goog-api-key"]);

function shellDoubleQuoteHeader(name: string, value: string): string {
  const cleanValue = value.replace(/[\r\n\0]/g, "");
  const formattedValue =
    AUTH_PLACEHOLDER_HEADERS.has(name.toLowerCase()) &&
    /^(?:Bearer )?\$[A-Z_][A-Z0-9_]*$/.test(cleanValue)
      ? cleanValue
      : shellDoubleQuoteLiteral(cleanValue);
  return `"${shellDoubleQuoteLiteral(name)}: ${formattedValue}"`;
}

export function buildPlaygroundCurl(options: {
  url: string;
  authHeaders: Record<string, string>;
  operation: PlaygroundOperation;
  model: string;
  systemPrompt?: string;
  history?: readonly PlaygroundTurn[];
  userPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  stream?: boolean;
  body?: Record<string, unknown>;
  outputFile?: string;
}): string {
  const payload =
    options.body ??
    buildPlaygroundRequest({
      operation: options.operation,
      model: options.model,
      systemPrompt: options.systemPrompt ?? "",
      ...(options.history ? { history: options.history } : {}),
      userPrompt: options.userPrompt ?? "",
      maxTokens: options.maxTokens ?? 512,
      temperature: options.temperature ?? 0.7,
      stream: options.stream === true && isConversationalOperation(options.operation),
    });
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.authHeaders)) {
    headers[name.toLowerCase() === "authorization" ? "Authorization" : name] = value;
  }
  for (const [name, value] of Object.entries(playgroundProtocolHeaders(options.operation))) {
    headers[name] = value;
  }
  headers["Content-Type"] = "application/json";
  const lines = [
    `curl -X POST ${shellSingleQuote(options.url)}`,
    ...Object.entries(headers).map(
      ([name, value]) => `  -H ${shellDoubleQuoteHeader(name, value)}`,
    ),
    `  -d ${shellSingleQuote(JSON.stringify(payload))}`,
    ...(options.outputFile ? [`  --output ${shellSingleQuote(options.outputFile)}`] : []),
  ];
  return lines.join(" \\\n");
}
