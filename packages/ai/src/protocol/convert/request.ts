import type { Protocol } from "../../values/vocabulary.ts";
import { createLoss } from "../ir/loss.ts";
import type { DecodeRequestOptions, EncodeRequestOptions, NormalRequest } from "../ir/request.ts";
import { requestCodecs } from "./codecs.ts";
import { createDecodeContext } from "./decode-context.ts";
import { adaptRequest } from "./portable.ts";

export function decodeRequest(
  body: Record<string, unknown>,
  source: Protocol,
  options: DecodeRequestOptions = {},
): NormalRequest {
  const result: NormalRequest = { messages: [], tools: [], stream: body.stream === true };
  const dropped = new Set<string>();
  requestCodecs[source].decode(body, createDecodeContext(options, result, dropped));
  if (dropped.size) result.droppedFields = [...dropped];
  return result;
}

export function encodeRequest(
  source: NormalRequest,
  target: Protocol,
  model: string,
  options: EncodeRequestOptions = {},
): Record<string, unknown> {
  const dropped = new Set(source.droppedFields);
  const sink = options.droppedFields;
  if (sink) for (const field of dropped) if (!sink.includes(field)) sink.push(field);
  const loss = createLoss(options, dropped, sink);
  const codec = requestCodecs[target];
  const { request, toolNames } = adaptRequest(source, codec.limits, loss);
  if (toolNames) options.onToolNames?.(toolNames);
  return codec.encode(request, { ...loss, model, options });
}
