import { describe, expect, test } from "bun:test";
import { reserveRequestTokens } from "../index.ts";

const MESSAGE_OVERHEAD = 7;

function userMessage(content: unknown) {
  return { messages: [{ role: "user", content }] };
}

function reserveText(text: string) {
  return reserveRequestTokens("chat", userMessage(text));
}

function reserveAttachment(part: unknown, options?: { maxTokensPerImage: number }) {
  return reserveRequestTokens("messages", userMessage([part]), options) - MESSAGE_OVERHEAD;
}

function png(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  bytes.writeUInt32BE(0x89504e47, 0);
  bytes.writeUInt32BE(0x0d0a1a0a, 4);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString("base64");
}

function jpeg(width: number, height: number, metadataBytes: number) {
  const metadata = Buffer.alloc(metadataBytes + 4);
  metadata.writeUInt16BE(0xffe1, 0);
  metadata.writeUInt16BE(metadataBytes + 2, 2);
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), metadata, frame]).toString("base64");
}

const image = (data: string) => ({
  type: "image",
  source: { type: "base64", media_type: "image/png", data },
});

describe("input tokens reserved before the upstream counts them", () => {
  test.each([
    ["a two letter word", "hi", 9],
    ["symptom: 4,000 emoji were reserved as 1,007 tokens", "🧿".repeat(4_000), 16_007],
    ["4,000 Thai letters", "ก".repeat(4_000), 6_007],
    ["4,000 digits", "7".repeat(4_000), 4_007],
    ["4,000 Chinese characters", "中".repeat(4_000), 8_007],
    ["one run of 4,000 letters", "a".repeat(4_000), 3_007],
    ["100 English sentences", "The quick brown fox jumps over the lazy dog. ".repeat(100), 2_082],
  ])("%s", (_name, text, tokens) => {
    expect(reserveText(text)).toBe(tokens);
  });

  test.each([
    ["a large PNG is capped at the default limit", image(png(4_000, 3_000)), undefined, 12_000],
    ["a large PNG is capped at the model limit", image(png(4_000, 3_000)), 4_787, 4_787],
    ["a square PNG", image(png(1_024, 1_024)), undefined, 1_369],
    ["a JPEG whose size follows its metadata", image(jpeg(1_024, 1_024, 60_000)), undefined, 1_369],
    [
      "an image known only by its link",
      { type: "image", source: { type: "url", url: "https://x.test/a.png" } },
      undefined,
      4_096,
    ],
    [
      "a 10 MB PDF",
      {
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: Buffer.alloc(9_999_999).toString("base64"),
        },
      },
      undefined,
      312_500,
    ],
    [
      "symptom: a plain text document was reserved as 256 tokens whatever its length",
      {
        type: "document",
        source: { type: "text", media_type: "text/plain", data: "7".repeat(4_000) },
      },
      undefined,
      4_000,
    ],
  ])("%s", (_name, part, maxTokensPerImage, tokens) => {
    expect(
      reserveAttachment(part, maxTokensPerImage === undefined ? undefined : { maxTokensPerImage }),
    ).toBe(tokens);
  });
});
