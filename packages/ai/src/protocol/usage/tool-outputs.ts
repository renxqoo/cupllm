import { ModelError, optionalObject } from "../../values/errors.ts";
import type { HostedToolDimension } from "../../values/vocabulary.ts";
import { hostedItemDimension } from "./hosted-tools.ts";

export function countHostedToolOutputs(
  output: unknown,
): Partial<Record<HostedToolDimension, string>> {
  const calls = new Map<HostedToolDimension, number>();
  const containers = new Set<string>();
  let unknownContainer = false;
  for (const value of Array.isArray(output) ? output : []) {
    const tool = identity(value);
    if (!tool) continue;
    const { dimension, container_id } = tool;
    if (dimension !== "code_interpreter_sessions")
      calls.set(dimension, (calls.get(dimension) ?? 0) + 1);
    else if (container_id) containers.add(container_id);
    else unknownContainer = true;
  }
  if (containers.size && !unknownContainer) calls.set("code_interpreter_sessions", containers.size);
  return Object.fromEntries([...calls].map(([dimension, count]) => [dimension, String(count)]));
}

type ToolIdentity = {
  type: string;
  dimension: HostedToolDimension;
  id?: string;
  container_id?: string;
};

function identity(value: unknown): ToolIdentity | undefined {
  const { type, id, container_id, status } = optionalObject(value);
  const dimension = hostedItemDimension(type);
  if (!dimension) return;
  return {
    type: String(type),
    dimension,
    ...(typeof id === "string" && id.trim() && { id }),
    ...(dimension === "code_interpreter_sessions" &&
      (status === undefined || status === "completed") &&
      typeof container_id === "string" &&
      container_id.trim() && { container_id }),
  };
}

export function createHostedToolHistory() {
  const completed = new Map<string, ToolIdentity>();
  const slots = new Map<number, string>();
  function remember(value: unknown, index: unknown) {
    const item = identity(value);
    if (!item) return;
    const slot =
      typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
    const previousKey = slot === undefined ? undefined : slots.get(slot);
    const prior = previousKey === undefined ? undefined : completed.get(previousKey);
    const key = item.id
      ? `id:${item.id}`
      : (previousKey ?? (slot === undefined ? undefined : `index:${slot}`));
    if (key === undefined) return;
    if (prior && !prior.id && item.id && previousKey) completed.delete(previousKey);
    const previous = completed.get(key) ?? (prior && !prior.id ? prior : undefined);
    if (
      previous &&
      (previous.type !== item.type ||
        (previous.container_id && item.container_id && previous.container_id !== item.container_id))
    )
      throw new ModelError(
        502,
        "usage_alias_conflict",
        "Provider changed a completed tool identity",
      );
    completed.set(key, { ...previous, ...item });
    if (slot !== undefined) slots.set(slot, key);
  }
  return (body: Record<string, unknown>, type: string, terminal: boolean) => {
    const done = type === "response.output_item.done";
    if (done) {
      const { status, type: itemType } = optionalObject(body.item);
      if (status === undefined || status === "completed" || itemType === "mcp_call")
        remember(body.item, body.output_index);
    }
    const response = optionalObject(body.response ?? body);
    const output = response.output;
    if (Array.isArray(output))
      output.forEach((entry, index) => {
        if (terminal || optionalObject(entry).status === "completed") remember(entry, index);
      });
    if ((!terminal && !done) || !completed.size) return body;
    const merged = { ...response, output: [...completed.values()] };
    return body.response ? { ...body, response: merged } : merged;
  };
}
