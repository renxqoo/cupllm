import type { Operation } from "./values/vocabulary.ts";
import { ModelError } from "./values/errors.ts";

export type RequestPricingMetrics = {
  readonly n: string;
  readonly width: string;
  readonly height: string;
  readonly megapixels: string;
  readonly steps: string;
  readonly documents: string;
  readonly fps: string;
  readonly seconds: string;
};

const NON_NEG_DECIMAL_RE = /^(0|[1-9][0-9]{0,20})(\.[0-9]{1,18})?$/;
const SIZE_PAIR_RE = /^([1-9][0-9]{0,5})[xX*]([1-9][0-9]{0,5})$/;
const MEGAPIXEL_FRAC_DIGITS = 12;
const MEGAPIXEL_SCALE = 10n ** BigInt(MEGAPIXEL_FRAC_DIGITS);
const MEGAPIXEL_DIVISOR = 1n << 20n;

function toNonNegDecimalString(raw: unknown): string | undefined {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    const fixed = Number.isInteger(raw) ? String(raw) : raw.toFixed(12).replace(/\.?0+$/, "");
    return NON_NEG_DECIMAL_RE.test(fixed) ? fixed : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (NON_NEG_DECIMAL_RE.test(trimmed)) return trimmed;
  }
  return undefined;
}

export function positiveSeconds(raw: unknown): string | undefined {
  const seconds = toNonNegDecimalString(raw);
  return seconds !== undefined && Number(seconds) > 0 ? seconds : undefined;
}

function parseRequestedDurationField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const seconds = positiveSeconds(raw);
  if (seconds === undefined)
    throw new ModelError(400, "invalid_request", "Duration must be a positive decimal in seconds");
  return seconds;
}

export function requestedSeconds(body: Record<string, unknown>): string | undefined {
  const seconds = parseRequestedDurationField(body.seconds);
  const duration = parseRequestedDurationField(body.duration);
  if (seconds !== undefined && duration !== undefined && seconds !== duration)
    throw new ModelError(400, "invalid_request", "Conflicting seconds and duration fields");
  return seconds ?? duration;
}

function toPosIntBigInt(raw: unknown, max: bigint): bigint | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) {
    const b = BigInt(raw);
    return b <= max ? b : null;
  }
  if (typeof raw === "string" && /^[1-9][0-9]{0,9}$/.test(raw.trim())) {
    const b = BigInt(raw.trim());
    return b <= max ? b : null;
  }
  return null;
}

function computeExactMegapixels(width: bigint, height: bigint): string {
  const pixels = width * height;
  if (pixels <= 0n) return "0";
  const scaled = (pixels * MEGAPIXEL_SCALE + MEGAPIXEL_DIVISOR - 1n) >> 20n;
  const intPart = scaled / MEGAPIXEL_SCALE;
  const fracPart = (scaled % MEGAPIXEL_SCALE)
    .toString()
    .padStart(MEGAPIXEL_FRAC_DIGITS, "0")
    .replace(/0+$/, "");
  return fracPart.length > 0 ? `${intPart.toString()}.${fracPart}` : intPart.toString();
}

export function extractRequestPricingMetrics(
  operation: Operation,
  body: Record<string, unknown>,
): RequestPricingMetrics {
  const rawN = toPosIntBigInt(body.n, 1000n) ?? 1n;
  let width = toPosIntBigInt(body.width, 65_536n) ?? 0n;
  let height = toPosIntBigInt(body.height, 65_536n) ?? 0n;

  if ((width === 0n || height === 0n) && typeof body.size === "string") {
    const match = SIZE_PAIR_RE.exec(body.size.trim());
    if (match) {
      width = BigInt(match[1]!);
      height = BigInt(match[2]!);
    }
  }
  const megapixels = width > 0n && height > 0n ? computeExactMegapixels(width, height) : "0";

  const steps = toPosIntBigInt(body.steps ?? body.num_inference_steps, 10_000n)?.toString() ?? "0";
  const documents =
    operation === "rerank" && Array.isArray(body.documents) ? String(body.documents.length) : "0";
  const fps = toPosIntBigInt(body.fps, 240n)?.toString() ?? "0";
  const seconds =
    (operation === "videos"
      ? requestedSeconds(body)
      : (positiveSeconds(body.seconds) ?? positiveSeconds(body.duration))) ?? "0";

  return {
    n: rawN.toString(),
    width: width.toString(),
    height: height.toString(),
    megapixels,
    steps,
    documents,
    fps,
    seconds,
  };
}
