import type { Protocol } from "../../values/vocabulary.ts";
import { chatRequestCodec } from "../chat/request-codec.ts";
import { chatResponseCodec } from "../chat/response.ts";
import { chatStreamCodec } from "../chat/stream-codec.ts";
import { geminiRequestCodec } from "../gemini/request-codec.ts";
import { geminiResponseCodec } from "../gemini/response.ts";
import { geminiStreamCodec } from "../gemini/stream-codec.ts";
import type { RequestCodec } from "../ir/request-codec.ts";
import type { ResponseCodec } from "../ir/response.ts";
import type { StreamCodec } from "../ir/stream.ts";
import { messagesRequestCodec } from "../messages/request-codec.ts";
import { messagesResponseCodec } from "../messages/response.ts";
import { messagesStreamCodec } from "../messages/stream-codec.ts";
import { responsesRequestCodec } from "../responses/request-codec.ts";
import { responsesResponseCodec } from "../responses/response.ts";
import { responsesStreamCodec } from "../responses/stream-codec.ts";

export const requestCodecs: Readonly<Record<Protocol, RequestCodec>> = {
  chat: chatRequestCodec,
  responses: responsesRequestCodec,
  messages: messagesRequestCodec,
  gemini: geminiRequestCodec,
};

export const responseCodecs: Readonly<Record<Protocol, ResponseCodec>> = {
  chat: chatResponseCodec,
  responses: responsesResponseCodec,
  messages: messagesResponseCodec,
  gemini: geminiResponseCodec,
};

export const streamCodecs: Readonly<Record<Protocol, StreamCodec>> = {
  chat: chatStreamCodec,
  responses: responsesStreamCodec,
  messages: messagesStreamCodec,
  gemini: geminiStreamCodec,
};
