import { ModelError } from "../../values/errors.ts";
import { type Protocol, type Usage } from "../../values/vocabulary.ts";
import { hostedTools } from "./hosted-tools.ts";

export function promptCacheWrites(usage: Usage): bigint | undefined {
  if (
    usage.cache_write_tokens === undefined &&
    usage.cache_write_5m_tokens === undefined &&
    usage.cache_write_1h_tokens === undefined
  )
    return undefined;
  return usage.cache_write_tokens === undefined
    ? BigInt(usage.cache_write_5m_tokens ?? "0") + BigInt(usage.cache_write_1h_tokens ?? "0")
    : BigInt(usage.cache_write_tokens);
}

export function publicPromptTokens(usage: Usage): bigint {
  return (
    BigInt(usage.input_tokens ?? "0") +
    BigInt(usage.cached_input_tokens ?? "0") +
    (promptCacheWrites(usage) ?? 0n)
  );
}

export function publicUsage(usage: Usage | undefined, target: Protocol): Record<string, unknown> {
  if (!usage) return {};
  const value = (key: keyof Usage) => BigInt(usage[key] ?? "0");
  const number = (quantity: bigint): unknown => {
    if (quantity < 0n)
      throw new ModelError(502, "invalid_upstream_usage", "Usage subtraction is negative");
    return quantity <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(quantity)
      : (JSON as JSON & { rawJSON: (source: string) => unknown }).rawJSON(quantity.toString());
  };
  const input = value("input_tokens"),
    cached = value("cached_input_tokens"),
    reasoning = value("reasoning_tokens"),
    output = usage.output_tokens === undefined ? reasoning : value("output_tokens"),
    write = promptCacheWrites(usage),
    totalInput = publicPromptTokens(usage);
  if (target === "messages") {
    const has5m = usage.cache_write_5m_tokens !== undefined;
    const has1h = usage.cache_write_1h_tokens !== undefined;
    const serverTools = hostedTools.flatMap(({ dimension, messagesUsage }) =>
      messagesUsage && usage[dimension] !== undefined
        ? [[messagesUsage, number(value(dimension))] as const]
        : [],
    );
    return {
      input_tokens: number(input),
      output_tokens: number(output),
      cache_read_input_tokens: number(cached),
      cache_creation_input_tokens: number(write ?? 0n),
      ...(serverTools.length ? { server_tool_use: Object.fromEntries(serverTools) } : {}),
      ...(has5m || has1h
        ? {
            cache_creation: {
              ...(has5m
                ? { ephemeral_5m_input_tokens: number(value("cache_write_5m_tokens")) }
                : {}),
              ...(has1h
                ? { ephemeral_1h_input_tokens: number(value("cache_write_1h_tokens")) }
                : {}),
            },
          }
        : {}),
    };
  }
  if (target === "gemini") {
    const promptTokensDetails = (
      [
        ["AUDIO", "audio_input_tokens"],
        ["IMAGE", "image_input_tokens"],
        ["VIDEO", "video_input_tokens"],
      ] as const
    )
      .filter(([, dimension]) => usage[dimension] !== undefined)
      .map(([modality, dimension]) => ({ modality, tokenCount: number(value(dimension)) }));
    const candidatesTokensDetails = (
      [
        ["AUDIO", "audio_output_tokens"],
        ["IMAGE", "image_output_tokens"],
      ] as const
    )
      .filter(([, dimension]) => usage[dimension] !== undefined)
      .map(([modality, dimension]) => ({ modality, tokenCount: number(value(dimension)) }));
    return {
      promptTokenCount: number(totalInput),
      candidatesTokenCount: number(output - reasoning),
      thoughtsTokenCount: number(reasoning),
      cachedContentTokenCount: number(cached),
      totalTokenCount: number(totalInput + output),
      ...(promptTokensDetails.length && { promptTokensDetails }),
      ...(candidatesTokensDetails.length && { candidatesTokensDetails }),
    };
  }
  const inputDetails = {
    cached_tokens: number(cached),
    ...(write === undefined ? {} : { cache_write_tokens: number(write) }),
    ...(usage.cache_write_12h_tokens === undefined
      ? {}
      : {
          cache_write_tokens_details: { ttl_12h_tokens: number(value("cache_write_12h_tokens")) },
        }),
    ...(usage.audio_input_tokens === undefined
      ? {}
      : { audio_tokens: number(value("audio_input_tokens")) }),
    ...(usage.image_input_tokens === undefined
      ? {}
      : { image_tokens: number(value("image_input_tokens")) }),
  };
  const outputDetails = {
    reasoning_tokens: number(reasoning),
    ...(usage.audio_output_tokens === undefined
      ? {}
      : { audio_tokens: number(value("audio_output_tokens")) }),
    ...(usage.image_output_tokens === undefined
      ? {}
      : { image_tokens: number(value("image_output_tokens")) }),
  };
  if (target === "responses")
    return {
      input_tokens: number(totalInput),
      output_tokens: number(output),
      total_tokens: number(totalInput + output),
      input_tokens_details: inputDetails,
      output_tokens_details: outputDetails,
    };
  return {
    prompt_tokens: number(totalInput),
    completion_tokens: number(output),
    total_tokens: number(totalInput + output),
    prompt_tokens_details: inputDetails,
    completion_tokens_details: outputDetails,
  };
}
