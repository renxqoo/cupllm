import { ModelError, optionalObject } from "../../values/errors.ts";
import type { GeneratedAudio } from "../ir/output-details.ts";
import type { AudioOutput } from "../ir/request.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";

const chatRate = 24_000;
const bytesPerSample = 2;

export const chatPcmMime = `audio/L16;codec=pcm;rate=${chatRate}`;
export const pcmFormats: readonly string[] = ["wav", "pcm16"];

const chatFormats: readonly unknown[] = ["wav", "aac", "mp3", "flac", "opus", "pcm16"];

export function readChatAudioOutput(
  body: Record<string, unknown>,
  { unsupported, onlyKeys }: RequestDecodeContext,
): AudioOutput {
  const audio = optionalObject(body.audio);
  onlyKeys(audio, ["voice", "format"], "audio");
  const { voice, format } = audio;
  if (typeof voice !== "string" || !voice) return unsupported("audio.voice");
  if (!chatFormats.includes(format)) return unsupported("audio.format");
  if (body.stream === true && format !== "pcm16")
    return unsupported("audio.format other than pcm16 for a stream");
  return { voice, format: String(format) };
}

function conversionLoss(message: string): never {
  throw new ModelError(502, "conversion_loss", message);
}

function pcmRate(mime: string): number {
  const [type, ...parameters] = mime.split(";").map((entry) => entry.trim().toLowerCase());
  const rate = Number(parameters.find((entry) => entry.startsWith("rate="))?.slice(5) ?? chatRate);
  if (type !== "audio/l16" || !Number.isInteger(rate) || rate < 1 || rate > 384_000)
    return conversionLoss(`Generated audio in ${mime} cannot be converted`);
  return rate;
}

function waveHeader(bytes: number, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * bytesPerSample, 28);
  header.writeUInt16LE(bytesPerSample, 32);
  header.writeUInt16LE(bytesPerSample * 8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(bytes, 40);
  return header;
}

export function requireChatPcm({ mime, data }: GeneratedAudio): string {
  if (pcmRate(mime) !== chatRate)
    return conversionLoss(`Generated audio must use a ${chatRate} Hz sample rate`);
  return data;
}

export function encodeChatAudio(parts: readonly GeneratedAudio[], format: string): string {
  const [first] = parts;
  if (parts.length === 1 && format === "wav" && /^audio\/(?:x-)?wav$/i.test(first!.mime))
    return first!.data;
  if (format !== "wav") return joinPcm(parts.map(requireChatPcm)).toString("base64");
  const rates = new Set(parts.map((part) => pcmRate(part.mime)));
  if (rates.size !== 1) return conversionLoss("Generated audio mixes sample rates");
  const samples = joinPcm(parts.map((part) => part.data));
  return Buffer.concat([waveHeader(samples.length, [...rates][0]!), samples]).toString("base64");
}

function joinPcm(parts: readonly string[]): Buffer {
  return Buffer.concat(parts.map((part) => Buffer.from(part, "base64")));
}
