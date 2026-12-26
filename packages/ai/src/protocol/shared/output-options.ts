import type { RequestDecodeContext } from "../ir/request-codec.ts";
import { maxTopLogprobs } from "./logprobs.ts";

export const logprobsInclude = "message.output_text.logprobs";
export const codeOutputsInclude = "code_interpreter_call.outputs";

export function readLogprobsRequest(
  enabled: unknown,
  top: unknown,
  { result, unsupported }: RequestDecodeContext,
): void {
  const unset = top === undefined || top === null;
  if (enabled !== undefined && enabled !== null && typeof enabled !== "boolean")
    return unsupported("logprobs");
  if (!unset && !(Number.isInteger(top) && Number(top) >= 0 && Number(top) <= maxTopLogprobs))
    return unsupported("top_logprobs");
  if (enabled === true) result.logprobs = { top: unset ? 0 : Number(top) };
  else if (!unset && top !== 0) unsupported("top_logprobs");
}

export function readCandidates(
  value: unknown,
  field: string,
  { result, unsupported }: RequestDecodeContext,
): void {
  if (value === undefined || value === null || value === 1) return;
  if (!Number.isSafeInteger(value) || Number(value) < 1) return unsupported(field);
  result.candidates = Number(value);
}

export function readVerbosity(value: unknown, field: string, ctx: RequestDecodeContext): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") return ctx.unsupported(field);
  ctx.result.verbosity = { level: value, field };
}
