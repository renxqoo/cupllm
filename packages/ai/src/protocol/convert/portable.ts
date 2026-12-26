import type { Loss } from "../ir/loss.ts";
import { isInstruction, type RequestLimits } from "../ir/request-codec.ts";
import type { Message, NormalRequest, Part, Tool, ToolNames } from "../ir/request.ts";
import { copyExact } from "../wire/json.ts";
import { answerToolCalls } from "./tool-turns.ts";

function digest(value: string, length: number): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex").slice(0, length);
}

function planAliases(
  taken: Set<string>,
  pattern: RegExp,
  makeAlias: (value: string, seed: string) => string,
): Map<string, string> | undefined {
  const invalid = [...taken].filter((name) => name && !pattern.test(name)).sort();
  if (!invalid.length) return undefined;
  const aliases = new Map<string, string>();
  for (const name of invalid) {
    let alias: string;
    let attempt = 0;
    do {
      alias = makeAlias(name, attempt ? `${name}:${attempt}` : name);
      attempt++;
    } while (taken.has(alias));
    taken.add(alias);
    aliases.set(name, alias);
  }
  return aliases;
}

function planTools(request: NormalRequest, { toolName, callId }: RequestLimits) {
  const takenNames = new Set(request.tools.map((tool) => tool.name));
  const takenIds = new Set<string>();
  for (const message of request.messages)
    for (const part of message.parts)
      if (part.type === "call" || part.type === "result") {
        takenNames.add(part.name);
        if (callId && part.id) takenIds.add(part.id);
      }
  const names = planAliases(takenNames, toolName.pattern, (name, seed) => {
    const readable = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^(?=[0-9-])/, "_");
    const suffix = `_${digest(seed, 12)}`;
    return readable.slice(0, toolName.maxLength - suffix.length) + suffix;
  });
  const ids = callId && planAliases(takenIds, callId, (_, seed) => `call_${digest(seed, 32)}`);
  return { names, ids };
}

function adaptPart(
  part: Part,
  limits: RequestLimits,
  { names, ids }: ReturnType<typeof planTools>,
  loss: Loss,
): Part | undefined {
  if (part.type === "text") return limits.acceptsText(part.text) ? part : undefined;
  if (part.type === "refusal" && !limits.keepsRefusals) {
    loss.lossy("message.refusal");
    return { type: "text", text: part.text };
  }
  if (part.type !== "call" && part.type !== "result") return part;
  const id = ids?.get(part.id) ?? part.id;
  const name = names?.get(part.name) ?? part.name;
  if (part.type === "result" && part.blocks) {
    const blocks = part.blocks.filter(
      (block) => block.type !== "text" || limits.acceptsText(block.text),
    );
    if (blocks.length < part.blocks.length) return { ...part, id, name, blocks };
  }
  return id === part.id && name === part.name ? part : { ...part, id, name };
}

function adaptMessages(
  messages: readonly Message[],
  adapt: (part: Part) => Part | undefined,
): Message[] {
  return messages.flatMap((message) => {
    let parts: Part[] | undefined;
    for (let index = 0; index < message.parts.length; index++) {
      const part = message.parts[index]!;
      const adapted = adapt(part);
      if (adapted !== part) parts ??= message.parts.slice(0, index);
      if (parts && adapted) parts.push(adapted);
    }
    if (!parts) return [message];
    return parts.length ? [{ ...message, parts }] : [];
  });
}

function portableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const typed =
    schema.type === undefined && !("$ref" in schema)
      ? copyExact(schema, { type: "object", ...schema })
      : schema;
  return typed.type === "object" && Object.keys(typed).length === 1
    ? { ...typed, properties: {} }
    : typed;
}

function trimPrefill(messages: Message[]): Message[] {
  const last = messages.at(-1);
  const part = last?.parts.at(-1);
  if (last?.role !== "assistant" || part?.type !== "text") return messages;
  const text = part.text.trimEnd();
  if (text === part.text) return messages;
  return [
    ...messages.slice(0, -1),
    { ...last, parts: [...last.parts.slice(0, -1), { ...part, text }] },
  ];
}

function historyTools(messages: readonly Message[]): Tool[] {
  const names = new Set<string>();
  for (const message of messages)
    for (const part of message.parts)
      if ((part.type === "call" || part.type === "result") && part.name) names.add(part.name);
  return [...names].map((name) => ({
    name,
    description: "Used earlier in this conversation. No longer available.",
    schema: { type: "object", properties: {} },
  }));
}

export function adaptRequest(
  source: NormalRequest,
  limits: RequestLimits,
  loss: Loss,
): { request: NormalRequest; toolNames?: ToolNames } {
  const aliases = planTools(source, limits);
  const { names } = aliases;
  const request: NormalRequest = copyExact(source, { ...source });
  request.messages = adaptMessages(answerToolCalls(source.messages, loss), (part) =>
    adaptPart(part, limits, aliases, loss),
  );
  request.tools = source.tools.map((tool) => {
    const schema = portableSchema(tool.schema);
    const name = names?.get(tool.name) ?? tool.name;
    return schema === tool.schema && name === tool.name ? tool : { ...tool, name, schema };
  });
  if (names && typeof request.toolChoice === "object") {
    const { name } = request.toolChoice;
    request.toolChoice = { name: names.get(name) ?? name };
  }
  if (limits.rejectsTrailingWhitespace) request.messages = trimPrefill(request.messages);
  if (
    !limits.keepsInstructionTurns &&
    request.messages.length &&
    request.messages.every(isInstruction)
  ) {
    loss.lossy("message.system_position");
    request.messages = request.messages.map(({ parts }) => ({ role: "user", parts }));
  }
  if (!request.tools.length && !request.webSearch && !request.codeExecution) {
    delete request.toolChoice;
    if (limits.requiresToolsForParallelCalls) delete request.parallelToolCalls;
    if (limits.requiresToolsForHistory) {
      request.tools = historyTools(request.messages);
      if (request.tools.length) request.toolChoice = "none";
    }
  }
  if (!names) return { request };
  return { request, toolNames: new Map([...names].map(([name, alias]) => [alias, name])) };
}
