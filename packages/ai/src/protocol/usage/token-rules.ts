import { imageSize } from "../shared/image-size.ts";

export type InputAttachment = {
  readonly kind: "image" | "audio" | "video" | "file";
  readonly estimate: number;
  readonly mime?: string;
  readonly data?: string;
  readonly text?: string;
  readonly sized?: boolean;
};

export type TokenRules = {
  text(text: string): number;
  attachment(attachment: InputAttachment): number;
};

export type ReservedTokenOptions = {
  readonly maxTokensPerImage?: number | undefined;
  readonly unknownSizeTokens?: number | undefined;
  readonly estimatedInputTokens?: number | undefined;
};

export const DEFAULT_MAX_TOKENS_PER_IMAGE = 12_000;
const IMAGE_PATCH_PIXELS = 28;
const UNKNOWN_FILE_TOKENS = 4_096;
const MEDIA_TOKENS = 2_048;
const DOCUMENT_TOKENS = 256;
const MEDIA_BYTES_PER_TOKEN = 512;
const PDF_BYTES_PER_TOKEN = 32;
const BYTES_PER_TOKEN = 4;

const VIDEO_TOKENS_PER_SECOND = 290;
const VIDEO_BYTES_PER_SECOND = 125_000;
const REMOTE_VIDEO_SECONDS = 60;

const QUARTERS_PER_TOKEN = 4;
const LETTER_RUN_LIMIT = 8;
const ALPHABETIC =
  /[\p{Script=Arabic}\p{Script=Thai}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Latin}]/u;
let quartersByUnit: Uint8Array | undefined;

export function estimateFileTokens(bytes: number | undefined, mime: string | undefined): number {
  if (bytes === undefined) return UNKNOWN_FILE_TOKENS;
  if (/^(?:image|audio|video)\//.test(mime ?? ""))
    return Math.max(MEDIA_TOKENS, Math.ceil(bytes / MEDIA_BYTES_PER_TOKEN));
  const bytesPerToken = mime === "application/pdf" ? PDF_BYTES_PER_TOKEN : BYTES_PER_TOKEN;
  return Math.max(DOCUMENT_TOKENS, Math.ceil(bytes / bytesPerToken));
}

export function videoTokenEstimate(data: unknown): number {
  const seconds =
    typeof data === "string" ? (data.length * 0.75) / VIDEO_BYTES_PER_SECOND : REMOTE_VIDEO_SECONDS;
  return Math.max(VIDEO_TOKENS_PER_SECOND, Math.ceil(seconds * VIDEO_TOKENS_PER_SECOND));
}

function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x3040) {
      other++;
    } else if (
      c <= 0x30ff ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af)
    ) {
      cjk++;
    } else {
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
      other++;
    }
  }
  return Math.ceil(cjk * 1.5 + other / 4);
}

function unitQuarters(code: number): number {
  if (code === 0x20) return 1;
  if (code < 0x80) return 4;
  if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff)) return 8;
  if (code >= 0xac00 && code <= 0xd7a3) return 10;
  if (ALPHABETIC.test(String.fromCharCode(code))) return 6;
  return QUARTERS_PER_TOKEN * (code < 0x800 ? 2 : 3);
}

function reservedTextTokens(text: string): number {
  quartersByUnit ??= Uint8Array.from({ length: 0x10000 }, (_, code) => unitQuarters(code));
  const table = quartersByUnit;
  let quarters = 0;
  let letters = 0;
  const len = text.length;
  for (let index = 0; index < len; index++) {
    const code = text.charCodeAt(index);
    const lower = code | 0x20;
    if (lower >= 0x61 && lower <= 0x7a) {
      letters++;
      continue;
    }
    if (letters > 0) {
      quarters += letters <= LETTER_RUN_LIMIT ? (letters < 3 ? 6 : letters * 2) : letters * 3;
      letters = 0;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < len) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        quarters += QUARTERS_PER_TOKEN * 4;
        index++;
        continue;
      }
    }
    quarters += table[code]!;
  }
  if (letters > 0) {
    quarters += letters <= LETTER_RUN_LIMIT ? (letters < 3 ? 6 : letters * 2) : letters * 3;
  }
  return quarters / QUARTERS_PER_TOKEN;
}

export function observeReservedPlaintext(
  stats: { asciiChars: number; nonAsciiChars: number; chunks: number; reservedTokens: number },
  text: string,
): void {
  quartersByUnit ??= Uint8Array.from({ length: 0x10000 }, (_, code) => unitQuarters(code));
  const table = quartersByUnit;
  let quarters = 0;
  let letters = 0;
  let ascii = 0;
  let nonAscii = 0;
  const len = text.length;
  for (let index = 0; index < len; index++) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) ascii++;
    else nonAscii++;
    const lower = code | 0x20;
    if (lower >= 0x61 && lower <= 0x7a) {
      letters++;
      continue;
    }
    if (letters > 0) {
      quarters += letters <= LETTER_RUN_LIMIT ? (letters < 3 ? 6 : letters * 2) : letters * 3;
      letters = 0;
    }
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < len) {
      const low = text.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        nonAscii++;
        quarters += QUARTERS_PER_TOKEN * 4;
        index++;
        continue;
      }
    }
    quarters += table[code]!;
  }
  if (letters > 0) {
    quarters += letters <= LETTER_RUN_LIMIT ? (letters < 3 ? 6 : letters * 2) : letters * 3;
  }
  stats.chunks++;
  stats.asciiChars += ascii;
  stats.nonAsciiChars += nonAscii;
  stats.reservedTokens += quarters / QUARTERS_PER_TOKEN;
}

function reserveTextTokens(text: string): number {
  return Math.ceil(reservedTextTokens(text));
}

function readDataUrl(data: string): { mime: string | undefined; base64: string } {
  if (data.slice(0, 5).toLowerCase() !== "data:") return { mime: undefined, base64: data };
  const comma = data.indexOf(",");
  return { mime: data.slice(5, comma).split(";", 1)[0], base64: data.slice(comma + 1) };
}

function reserveAttachmentTokens(
  { kind, mime, data, text, sized }: InputAttachment,
  {
    maxTokensPerImage,
    unknownSizeTokens,
  }: { readonly maxTokensPerImage: number; readonly unknownSizeTokens: number },
): number {
  if (text !== undefined) return reserveTextTokens(text);
  if (sized) return 0;
  if (data === undefined)
    return kind === "image" ? Math.min(unknownSizeTokens, maxTokensPerImage) : unknownSizeTokens;
  const { mime: declared, base64 } = readDataUrl(data);
  const bytes = Math.ceil((base64.length * 3) / 4);
  if (kind !== "image")
    return estimateFileTokens(bytes, kind === "file" ? (mime ?? declared) : `${kind}/*`);
  const size = imageSize(base64);
  const tokens = size
    ? Math.ceil(size.width / IMAGE_PATCH_PIXELS) * Math.ceil(size.height / IMAGE_PATCH_PIXELS)
    : estimateFileTokens(bytes, "image/*");
  return Math.min(tokens, maxTokensPerImage);
}

export const estimateRules: TokenRules = {
  text: estimateTextTokens,
  attachment: ({ estimate }) => estimate,
};

export function reservationRules({
  maxTokensPerImage = DEFAULT_MAX_TOKENS_PER_IMAGE,
  unknownSizeTokens = UNKNOWN_FILE_TOKENS,
}: ReservedTokenOptions = {}): TokenRules {
  return {
    text: reserveTextTokens,
    attachment: (attachment) =>
      Math.max(
        attachment.estimate,
        reserveAttachmentTokens(attachment, { maxTokensPerImage, unknownSizeTokens }),
      ),
  };
}
