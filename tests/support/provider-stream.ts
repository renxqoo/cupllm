import type { MergedProviderOverrides } from "../../packages/ai/src/provider/request-config.ts";
import type { SSEEvent } from "../../packages/ai/src/index.ts";

export const emptyOverrides: MergedProviderOverrides = {
  extra_headers: {},
  query_params: {},
  request_transforms: [],
  response_transforms: [],
  usage_aliases: [],
  error_rules: [],
};

export const sse = (data: string, event = "message"): SSEEvent => ({
  event,
  data,
  id: "",
  wire: event === "message" ? `data: ${data}\n\n` : `event: ${event}\ndata: ${data}\n\n`,
});

export const frame = (body: Record<string, unknown>, event = "message") =>
  sse(JSON.stringify(body), event);
