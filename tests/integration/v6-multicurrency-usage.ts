export type MockBehavior = {
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly cacheWrite12h?: number;
  readonly completionTokens?: number;
  readonly reasoningTokens?: number;
  readonly onMidStream?: () => void;
};

export function buildOpenAiUsagePayload(b: MockBehavior) {
  const [uncached, cached, w5m, w1h] = [
    b.promptTokens ?? 100,
    b.cachedTokens ?? 0,
    b.cacheWrite5m ?? 0,
    b.cacheWrite1h ?? 0,
  ];
  const writeTotal = w5m + w1h + (b.cacheWrite12h ?? 0);
  const promptTotal = uncached + cached + writeTotal;
  const comp = b.completionTokens ?? 50;
  const details: Record<string, unknown> = {};
  if (cached > 0) details.cached_tokens = cached;
  if (b.cacheWrite12h !== undefined) {
    details.cache_write_tokens = writeTotal;
    details.cache_write_tokens_details = { ttl_12h_tokens: b.cacheWrite12h };
  } else if (writeTotal > 0) {
    details.cache_creation_input_tokens = writeTotal;
    details.cache_creation = { ephemeral_5m_input_tokens: w5m, ephemeral_1h_input_tokens: w1h };
  }
  const compDetails: Record<string, unknown> = {};
  if (b.reasoningTokens !== undefined) compDetails.reasoning_tokens = b.reasoningTokens;
  return {
    prompt_tokens: promptTotal,
    completion_tokens: comp,
    total_tokens: promptTotal + comp,
    ...(Object.keys(details).length > 0 ? { prompt_tokens_details: details } : {}),
    ...(Object.keys(compDetails).length > 0 ? { completion_tokens_details: compDetails } : {}),
  };
}
