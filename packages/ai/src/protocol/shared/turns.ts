import type { RequestEncodeContext } from "../ir/request-codec.ts";
import { isInstruction } from "../ir/request-codec.ts";
import type { CacheControl, Message, NormalRequest } from "../ir/request.ts";

export type SystemText = { text: string; cacheControl?: CacheControl | undefined };

type Turn = { role: string; parts: unknown[] };

export interface TurnEncoder {
  readonly assistantRole: string;
  text(text: string): unknown;
  message(message: Message, position: number): unknown[];
}

export function encodeTurns(
  request: NormalRequest,
  encoder: TurnEncoder,
  ctx: RequestEncodeContext,
): { system: SystemText[]; turns: Turn[] } {
  const system: SystemText[] = [];
  const turns: Turn[] = [];
  const openCalls = new Set<string>();
  let lateSystem: string[] = [];
  const append = (role: string, parts: unknown[]) => {
    if (!parts.length) return;
    const previous = turns.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else turns.push({ role, parts });
  };
  const flushLateSystem = () => {
    append(
      "user",
      lateSystem.map((text) => encoder.text(`[System message]\n${text}`)),
    );
    lateSystem = [];
  };
  let sawConversation = false;
  for (const [position, message] of request.messages.entries()) {
    if (isInstruction(message)) {
      const texts = message.parts.flatMap((part) => (part.type === "text" ? [part] : []));
      if (texts.length < message.parts.length) ctx.unsupported("non-prefix system message");
      if (!sawConversation) {
        for (const { text, cacheControl } of texts) system.push({ text, cacheControl });
        continue;
      }
      ctx.lossy("message.system_position", "non-prefix system message");
      lateSystem.push(...texts.map(({ text }) => text));
    } else {
      sawConversation = true;
      const parts = encoder.message(message, position);
      for (const part of message.parts) {
        if (part.type === "call") openCalls.add(part.id);
        else if (part.type === "result") openCalls.delete(part.id);
      }
      append(message.role === "assistant" ? encoder.assistantRole : "user", parts);
    }
    if (!openCalls.size) flushLateSystem();
  }
  flushLateSystem();
  return { system, turns };
}
