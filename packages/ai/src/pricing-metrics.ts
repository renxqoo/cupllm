import { isImageOperation, type Operation } from "./values/vocabulary.ts";
import { ModelError } from "./values/errors.ts";
import {
  decimalQuantity,
  normalizedNumber,
  numberLiteral,
  NumericLiteralError,
} from "./values/numbers.ts";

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

export function positiveSeconds(
  source: Record<string, unknown>,
  field: "seconds" | "duration",
): string | undefined {
  const raw = source[field];
  let literal: string;
  if (typeof raw === "string") {
    literal = raw.trim();
    if (!NON_NEG_DECIMAL_RE.test(literal)) return undefined;
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    literal = numberLiteral(source, field) ?? String(raw);
  } else return undefined;
  try {
    const value = decimalQuantity(normalizedNumber(literal), 21);
    return value === "0" ? undefined : value;
  } catch (error) {
    if (error instanceof NumericLiteralError) return undefined;
    throw error;
  }
}

function parseRequestedDurationField(
  source: Record<string, unknown>,
  field: "seconds" | "duration",
): string | undefined {
  if (source[field] === undefined || source[field] === null) return undefined;
  const seconds = positiveSeconds(source, field);
  if (seconds === undefined)
    throw new ModelError(400, "invalid_request", "Duration must be a positive decimal in seconds");
  return seconds;
}

export function requestedSeconds(body: Record<string, unknown>): string | undefined {
  const seconds = parseRequestedDurationField(body, "seconds");
  const duration = parseRequestedDurationField(body, "duration");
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

function parseOptionalPosIntBigInt(
  body: Record<string, unknown>,
  field: string,
  max: bigint,
): bigint | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null) return undefined;
  const parsed = toPosIntBigInt(raw, max);
  if (parsed === null || numberLiteral(body, field) !== undefined) {
    throw new ModelError(
      400,
      "invalid_request",
      `${field} must be a positive integer between 1 and ${max.toString()}`,
    );
  }
  return parsed;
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
  const rawN = parseOptionalPosIntBigInt(body, "n", 1000n) ?? 1n;
  const parsedWidth = parseOptionalPosIntBigInt(body, "width", 65_536n);
  const parsedHeight = parseOptionalPosIntBigInt(body, "height", 65_536n);
  let width = parsedWidth ?? 0n;
  let height = parsedHeight ?? 0n;

  if (typeof body.size === "string") {
    const trimmedSize = body.size.trim();
    const match = SIZE_PAIR_RE.exec(trimmedSize);
    if (match) {
      const sizeW = BigInt(match[1]!);
      const sizeH = BigInt(match[2]!);
      if (sizeW > 65_536n || sizeH > 65_536n) {
        throw new ModelError(
          400,
          "invalid_request",
          "size dimensions must be positive integers between 1 and 65536",
        );
      }
      if (
        (parsedWidth !== undefined && parsedWidth !== sizeW) ||
        (parsedHeight !== undefined && parsedHeight !== sizeH)
      ) {
        throw new ModelError(400, "invalid_request", "Conflicting size and width/height fields");
      }
      if (width === 0n || height === 0n) {
        width = sizeW;
        height = sizeH;
      }
    } else if (
      trimmedSize.toLowerCase() !== "auto" &&
      (isImageOperation(operation) || operation === "videos")
    ) {
      throw new ModelError(400, "invalid_request", "size must be WxH dimensions or auto");
    }
  } else if (
    body.size !== undefined &&
    body.size !== null &&
    (isImageOperation(operation) || operation === "videos")
  ) {
    throw new ModelError(400, "invalid_request", "size must be WxH dimensions or auto");
  }
  const megapixels = width > 0n && height > 0n ? computeExactMegapixels(width, height) : "0";

  const parsedSteps = parseOptionalPosIntBigInt(body, "steps", 10_000n);
  const parsedNumSteps = parseOptionalPosIntBigInt(body, "num_inference_steps", 10_000n);
  if (parsedSteps !== undefined && parsedNumSteps !== undefined && parsedSteps !== parsedNumSteps) {
    throw new ModelError(
      400,
      "invalid_request",
      "Conflicting steps and num_inference_steps fields",
    );
  }
  const steps = (parsedSteps ?? parsedNumSteps ?? 0n).toString();
  const documents =
    operation === "rerank" && Array.isArray(body.documents) ? String(body.documents.length) : "0";
  const fps = (parseOptionalPosIntBigInt(body, "fps", 240n) ?? 0n).toString();
  const seconds =
    (operation === "videos"
      ? requestedSeconds(body)
      : (positiveSeconds(body, "seconds") ?? positiveSeconds(body, "duration"))) ?? "0";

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
