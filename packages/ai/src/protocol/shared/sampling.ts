import type { Loss } from "../ir/loss.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { NormalRequest } from "../ir/request.ts";
import { numberLiteral, setExactProperty } from "../wire/json.ts";

type JsonObject = Record<string, unknown>;
type Decimal = "temperature" | "topP";
export type SamplingKeys = Readonly<
  Record<Decimal | "topK" | "stop", readonly [string, ...string[]]>
>;

function presentKey(config: JsonObject, keys: readonly string[]): string | undefined {
  return keys.find((key) => config[key] !== undefined && config[key] !== null);
}

export function decodeSampling(
  config: JsonObject,
  keys: SamplingKeys,
  { result, unsupported, list }: RequestDecodeContext,
): void {
  for (const normal of ["temperature", "topP"] as const) {
    const key = presentKey(config, keys[normal]);
    if (key === undefined) continue;
    const value = config[key];
    if (typeof value !== "number" || !Number.isFinite(value))
      return unsupported(normal === "topP" ? "top_p" : normal);
    result[normal] = value;
    const literal = numberLiteral(config, key);
    if (literal !== undefined) setExactProperty(result, normal, literal);
  }
  const { seed } = config;
  if (typeof seed === "number" && Number.isInteger(seed) && Math.abs(seed) < 2 ** 31)
    result.seed = seed;
  const topKKey = presentKey(config, keys.topK);
  if (topKKey !== undefined) {
    const topK = config[topKKey];
    if (
      typeof topK !== "number" ||
      !Number.isSafeInteger(topK) ||
      topK <= 0 ||
      numberLiteral(config, topKKey) !== undefined
    )
      return unsupported("top_k");
    result.topK = topK;
  }
  const stopKey = presentKey(config, keys.stop);
  if (stopKey === undefined) return;
  const stop = config[stopKey];
  result.stop =
    typeof stop === "string"
      ? [stop]
      : list(stop).map((value) => (typeof value === "string" ? value : unsupported("stop")));
}

export function encodeDecimals(
  request: NormalRequest,
  config: JsonObject,
  keys: Readonly<Record<Decimal, string>>,
): void {
  for (const normal of ["temperature", "topP"] as const) {
    const value = request[normal];
    if (value === undefined) continue;
    config[keys[normal]] = value;
    const literal = numberLiteral(request, normal);
    if (literal !== undefined) setExactProperty(config, keys[normal], literal);
  }
}

export function limitStops(
  stops: readonly string[],
  limit: number,
  loss: Loss,
  accepts: (value: string) => boolean = Boolean,
): string[] | undefined {
  const accepted = stops.filter(accepts).slice(0, limit);
  if (accepted.length === stops.length) return accepted;
  loss.lossy("stop");
  return accepted.length ? accepted : undefined;
}

export function readOutputLimit(
  value: unknown,
  { result, unsupported }: RequestDecodeContext,
  literal?: string,
) {
  if (value === undefined || value === null) return;
  if (literal !== undefined || !Number.isSafeInteger(value) || Number(value) <= 0)
    unsupported("output token limit");
  result.maxTokens = Number(value);
}
