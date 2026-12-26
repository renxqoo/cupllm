import { createLoss } from "../ir/loss.ts";
import type { RequestDecodeContext } from "../ir/request-codec.ts";
import type { DecodeRequestOptions, Message, NormalRequest } from "../ir/request.ts";
import { messageFieldValidator } from "../policy/fields.ts";
import { text } from "../../values/errors.ts";

const messageRoles: Readonly<Record<string, Message["role"]>> = {
  user: "user",
  tool: "user",
  assistant: "assistant",
  model: "assistant",
  system: "system",
  developer: "developer",
};

export function createDecodeContext(
  options: DecodeRequestOptions,
  result: NormalRequest,
  dropped: Set<string>,
): RequestDecodeContext {
  const loss = createLoss(options, dropped);
  const { mode, recordDrop, unsupported } = loss;
  const pending = new Map<string, string>();
  const answered = new Set<string>();
  const turn = new Set<string>();

  const append: RequestDecodeContext["append"] = (role, parts, merge) => {
    const name = text(role);
    const normalized = Object.hasOwn(messageRoles, name)
      ? messageRoles[name]!
      : unsupported("message role");
    const last = result.messages.at(-1);
    const joins =
      merge === "assistant"
        ? last?.role === "assistant" && normalized === "assistant"
        : merge === "tool_results" &&
          last?.role === "user" &&
          normalized === "user" &&
          last.parts.length > 0 &&
          [...last.parts, ...parts].every((part) => part.type === "result");
    if (last && joins) last.parts.push(...parts);
    else result.messages.push({ role: normalized, parts });
  };

  return {
    ...loss,
    options,
    result,
    list: (value) => (Array.isArray(value) ? value : unsupported("non-array content")),
    onlyKeys(value, allowed, path) {
      for (const key of Object.keys(value))
        if (value[key] !== null && !allowed.includes(key)) unsupported(`${path}.${key}`);
    },
    onlyMessageKeys: messageFieldValidator(mode, recordDrop, unsupported),
    append,
    add(role, parts, merge) {
      if (role !== "assistant") turn.clear();
      for (const part of parts) {
        if (part.type === "call") {
          if (!part.id.trim()) unsupported("tool call without ID");
          if (pending.has(part.id) && (mode === "strict" || turn.has(part.id)))
            unsupported("duplicate tool call ID");
          turn.add(part.id);
          pending.set(part.id, part.name);
          answered.delete(part.id);
        } else if (part.type === "result") {
          if (!part.id.trim()) unsupported("tool result without call ID");
          const name = pending.get(part.id);
          if (mode === "strict" && name === undefined && (pending.size || answered.has(part.id)))
            unsupported("tool result without matching call");
          if (name !== undefined) part.name = name;
          pending.delete(part.id);
          answered.add(part.id);
        }
      }
      append(role, parts, merge);
    },
  };
}
