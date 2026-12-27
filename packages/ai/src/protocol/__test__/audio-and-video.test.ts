import { describe, expect, test } from "bun:test";
import { decodeRequest, encodeRequest } from "../convert/request.ts";
import { decodeResponse, encodeResponse } from "../convert/response.ts";
import { StreamTranslator } from "../convert/stream.ts";
import { estimateRequestTokens } from "../usage/input-tokens.ts";

type Json = ReturnType<typeof JSON.parse>;

const both = { videoInput: ["data", "url"] as const };
const inline = "data:video/webm;base64,AAAA";
const remote = "https://media.example/clip.mov";
const chatVideo = (url: string) => ({
  messages: [{ role: "user", content: [{ type: "video_url", video_url: { url } }] }],
});

describe("video input", () => {
  test.each([
    [inline, { inlineData: { mimeType: "video/webm", data: "AAAA" } }],
    [remote, { fileData: { mimeType: "video/quicktime", fileUri: remote } }],
  ])("%s converts between Chat and Gemini in both directions", (url, part) => {
    const gemini: Json = encodeRequest(decodeRequest(chatVideo(url), "chat"), "gemini", "m", both);
    expect(gemini.contents[0].parts).toEqual([part]);
    const chat: Json = encodeRequest(
      decodeRequest({ contents: [{ role: "user", parts: [part] }] }, "gemini"),
      "chat",
      "m",
      both,
    );
    expect(chat.messages).toEqual(chatVideo(url).messages);
  });

  test("a route that does not declare the video source is skipped", () => {
    const convert = (videoInput: readonly ("data" | "url")[]) =>
      encodeRequest(decodeRequest(chatVideo(remote), "chat"), "gemini", "m", { videoInput });
    expect(() => convert(["data"])).toThrow("video url input");
    expect(() => convert(["url"])).not.toThrow();
    for (const target of ["responses", "messages"] as const)
      expect(() =>
        encodeRequest(decodeRequest(chatVideo(remote), "chat"), target, "m", {
          ...both,
          mode: "compat",
          defaultMaxTokens: 9,
        }),
      ).toThrow("video input");
  });

  test("clip settings that Chat cannot express are refused instead of sending the whole video", () => {
    const part = { fileData: { mimeType: "video/mp4", fileUri: remote } };
    const convert = (extra: Json) =>
      decodeRequest({ contents: [{ role: "user", parts: [{ ...part, ...extra }] }] }, "gemini", {
        mode: "compat",
      });
    expect(() => convert({ videoMetadata: { endOffset: "5s" } })).toThrow("videoMetadata");
    expect(() => convert({})).not.toThrow();
  });

  test("the input estimate follows the video size, not its base64 text", () => {
    const oneSecond = "A".repeat(166_668);
    const chat = estimateRequestTokens("chat", chatVideo(`data:video/mp4;base64,${oneSecond}`));
    const gemini = estimateRequestTokens("gemini", {
      contents: [
        { role: "user", parts: [{ inlineData: { mimeType: "video/mp4", data: oneSecond } }] },
      ],
    });
    for (const estimate of [chat, gemini]) {
      expect(estimate).toBeGreaterThan(280);
      expect(estimate).toBeLessThan(400);
    }
  });
});

const messages = [{ role: "user", content: "say hi" }];
const speak = { modalities: ["text", "audio"], audio: { voice: "Kore", format: "wav" } };
const contents = [{ role: "user", parts: [{ text: "say hi" }] }];
const speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: "alloy" } } };
const samples = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
const pcm = "audio/L16;codec=pcm;rate=24000";
const geminiSound = (data: Buffer, mimeType = pcm) => ({
  inlineData: { mimeType, data: data.toString("base64") },
});
const geminiAnswer = (...parts: Json[]) => ({
  candidates: [{ index: 0, content: { role: "model", parts }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5, totalTokenCount: 8 },
});

describe("audio output", () => {
  test("voice and modality convert between Chat and Gemini", () => {
    const gemini: Json = encodeRequest(
      decodeRequest({ messages, ...speak }, "chat"),
      "gemini",
      "m",
      { mode: "compat" },
    );
    expect(gemini.generationConfig).toMatchObject({
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
    });
    const chat: Json = encodeRequest(
      decodeRequest(
        { contents, generationConfig: { responseModalities: ["AUDIO"], speechConfig } },
        "gemini",
      ),
      "chat",
      "m",
    );
    expect(chat).toMatchObject({
      modalities: ["text", "audio"],
      audio: { voice: "alloy", format: "pcm16" },
    });
  });

  test("audio requests the target cannot fulfil are refused", () => {
    const convert = (target: "gemini" | "responses" | "messages", extra: Json = {}) =>
      encodeRequest(
        decodeRequest({ messages, ...speak, ...extra }, "chat", { mode: "compat" }),
        target,
        "m",
        { mode: "compat", defaultMaxTokens: 9 },
      );
    expect(() => convert("gemini")).not.toThrow();
    expect(() => convert("gemini", { audio: { voice: "Kore", format: "mp3" } })).toThrow("mp3");
    expect(() => convert("gemini", { stream: true })).toThrow("pcm16");
    expect(() => convert("responses")).toThrow("audio output");
    expect(() => convert("messages")).toThrow("audio output");
  });

  test("Gemini speech reaches a Chat client as a playable wav file", () => {
    const completion = decodeResponse(
      geminiAnswer(geminiSound(samples.subarray(0, 4)), geminiSound(samples.subarray(4))),
      "gemini",
      "gemini",
    );
    const body: Json = encodeResponse(completion, "chat", "m", 1, undefined, "wav");
    const wav = Buffer.from(body.choices[0].message.audio.data, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect([wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt16LE(34)]).toEqual([
      1, 24_000, 16,
    ]);
    expect(wav.readUInt32LE(40)).toBe(samples.length);
    expect(wav.subarray(44)).toEqual(samples);
  });

  test("audio with an unexpected sample rate is not passed off as 24 kHz", () => {
    const encode = (rate: number) =>
      encodeResponse(
        decodeResponse(
          geminiAnswer(geminiSound(samples, `audio/L16;rate=${rate}`)),
          "gemini",
          "gemini",
        ),
        "chat",
        "m",
        1,
        undefined,
        "pcm16",
      );
    expect(() => encode(16_000)).toThrow("cannot carry the audio");
    expect(() => encode(24_000)).not.toThrow();
  });

  test("Chat speech and its transcript reach a Gemini client", () => {
    const data = samples.toString("base64");
    const completion = decodeResponse(
      {
        id: "c",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              audio: { id: "a", data, transcript: "hi" },
            },
            finish_reason: "stop",
          },
        ],
      },
      "chat",
      "openai",
    );
    const body: Json = encodeResponse(completion, "gemini", "m");
    expect(body.candidates[0].content.parts).toEqual([geminiSound(samples), { text: "hi" }]);
  });

  test.each([
    ["gemini", "chat"],
    ["chat", "gemini"],
  ] as const)("streamed speech from %s reaches %s clients in order", (source, target) => {
    const translator = new StreamTranslator(
      source,
      target,
      source === "chat" ? "openai" : "gemini",
      "m",
    );
    const halves = [samples.subarray(0, 4), samples.subarray(4)];
    const frames =
      source === "gemini"
        ? [
            { candidates: [{ content: { parts: [geminiSound(halves[0]!)] } }] },
            geminiAnswer(geminiSound(halves[1]!)),
          ]
        : [
            { choices: [{ index: 0, delta: { audio: { id: "a", transcript: "hi" } } }] },
            ...halves.map((half) => ({
              choices: [{ index: 0, delta: { audio: { data: half.toString("base64") } } }],
            })),
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            "[DONE]",
          ];
    const chunks = frames.flatMap((frame) => {
      const data = typeof frame === "string" ? frame : JSON.stringify(frame);
      return translator.consume({ event: "message", id: "", data, wire: `data: ${data}\n\n` })
        .chunks;
    });
    const bodies: Json[] = Buffer.concat([...chunks, ...translator.finalize()])
      .toString()
      .split("\n\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)));
    const parts: Json[] =
      target === "chat"
        ? bodies.flatMap((body) => body.choices.map((choice: Json) => choice.delta.audio ?? {}))
        : bodies.flatMap((body) => body.candidates[0].content.parts);
    const sound = parts.flatMap((part) => part.data ?? part.inlineData?.data ?? []);
    expect(Buffer.concat(sound.map((data) => Buffer.from(data, "base64")))).toEqual(samples);
    if (target === "gemini") expect(parts.map((part) => part.text ?? "").join("")).toBe("hi");
    else expect(new Set(parts.flatMap((part) => part.id ?? [])).size).toBe(1);
  });
});
