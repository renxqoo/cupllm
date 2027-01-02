import { ModelError, optionalObject } from "../../values/errors.ts";
import type { HostedToolDimension, UsageDialect } from "../../values/vocabulary.ts";
import { hostedItemDimension } from "./hosted-tools.ts";

export function recordHostedCall(
  calls: Map<HostedToolDimension, number>,
  seenIds: Set<string>,
  dimension: HostedToolDimension,
  id: unknown,
): void {
  if (typeof id === "string" && id.trim()) {
    const key = `${dimension}:${id}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
  }
  calls.set(dimension, (calls.get(dimension) ?? 0) + 1);
}

function hostedCounts(output: unknown) {
  if (!Array.isArray(output) || !output.length) return;
  const calls = new Map<HostedToolDimension, number>();
  const containers = new Set<string>();
  const seenIds = new Set<string>();
  let unknownContainer = false;
  for (const value of output) {
    const tool = identity(value);
    if (!tool) continue;
    const { dimension, container_id } = tool;
    if (dimension !== "code_interpreter_sessions")
      recordHostedCall(calls, seenIds, dimension, tool.id);
    else if (container_id) containers.add(container_id);
    else unknownContainer = true;
  }
  if (containers.size && !unknownContainer) calls.set("code_interpreter_sessions", containers.size);
  return calls;
}

type ToolCounts = Map<HostedToolDimension, number>;
const streamCounts = Symbol();

export function countHostedToolOutputs(
  value: Record<string, unknown> & { [streamCounts]?: ToolCounts },
  kind: UsageDialect,
): Partial<Record<HostedToolDimension, string>> {
  const counts =
    value[streamCounts] ?? hostedCounts(kind === "openai" ? value.output : value.content);
  if (!counts?.size) return {};
  return Object.fromEntries([...counts].map(([dimension, count]) => [dimension, String(count)]));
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

function raiseCounts(counts: ToolCounts, minimum: ToolCounts | undefined) {
  if (!minimum) return;
  for (const [dimension, count] of minimum)
    if (count > (counts.get(dimension) ?? 0)) counts.set(dimension, count);
}

export function createHostedToolHistory() {
  const completed = new Map<string, ToolIdentity>();
  const slots = new Map<string, string>();
  const active: ToolCounts = new Map();
  const identified: ToolCounts = new Map();
  const minimum: ToolCounts = new Map();
  const mcpNames = new Map<string, boolean>();
  let extraMcpIds = 0;
  const containers = new Set<string>();
  const unknownContainers = new Set<string>();

  function remember(value: unknown, index: unknown, itemId?: unknown) {
    const item = identity(value);
    if (!item) return;
    if (!item.id && typeof itemId === "string" && itemId.trim()) item.id = itemId;
    const { dimension } = item;
    const slot =
      typeof index === "number" && Number.isSafeInteger(index) && index >= 0
        ? `${dimension}:${index}`
        : undefined;
    const previousKey = slot === undefined ? undefined : slots.get(slot);
    const prior = previousKey === undefined ? undefined : completed.get(previousKey);
    const key = item.id
      ? `id:${dimension}:${item.id}`
      : (previousKey ?? (slot === undefined ? undefined : `index:${slot}`));
    const current = key === undefined ? undefined : completed.get(key);
    const previous = current ?? (prior && !prior.id ? prior : undefined);
    if (dimension === "mcp_calls" && (!item.id || !current)) {
      const name = optionalObject(value).name;
      if (typeof name === "string" && name.length <= 64 && name.trim()) {
        const identifiedName = mcpNames.get(name);
        if (identifiedName && item.id) extraMcpIds++;
        if (identifiedName !== undefined || mcpNames.size < 4096)
          mcpNames.set(name, identifiedName || Boolean(item.id));
      }
      minimum.set(dimension, Math.max(1, mcpNames.size + extraMcpIds));
    }
    if (key === undefined) {
      if (dimension === "code_interpreter_sessions") {
        if (item.container_id) containers.add(item.container_id);
      } else if (!minimum.has(dimension)) minimum.set(dimension, 1);
      return;
    }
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
    if (prior && !prior.id && item.id && previousKey) {
      completed.delete(previousKey);
      unknownContainers.delete(previousKey);
      if (dimension !== "code_interpreter_sessions")
        active.set(dimension, active.get(dimension)! - 1);
    }
    const merged = { ...previous, ...item };
    if (dimension === "code_interpreter_sessions") {
      if (merged.container_id) {
        containers.add(merged.container_id);
        unknownContainers.delete(key);
      } else unknownContainers.add(key);
    } else if (!current) {
      active.set(dimension, (active.get(dimension) ?? 0) + 1);
      if (item.id) identified.set(dimension, (identified.get(dimension) ?? 0) + 1);
    }
    completed.set(key, merged);
    if (slot !== undefined) slots.set(slot, key);
  }
  return (body: Record<string, unknown>, type: string, terminal: boolean) => {
    const done = type === "response.output_item.done";
    if (done) {
      const { status, type: itemType } = optionalObject(body.item);
      if (status === undefined || status === "completed" || itemType === "mcp_call")
        remember(body.item, body.output_index, body.item_id);
    }
    const response = optionalObject(body.response ?? body);
    const output = response.output;
    const history =
      terminal && Array.isArray(output) && output.length ? new Map(active) : undefined;
    if (Array.isArray(output))
      output.forEach((entry, index) => {
        if (terminal || optionalObject(entry).status === "completed") remember(entry, index);
      });
    if ((!terminal && !done) || (!completed.size && !minimum.size && !containers.size)) return body;
    const counts = history ?? new Map(active);
    if (history) {
      raiseCounts(counts, identified);
      raiseCounts(counts, hostedCounts(output));
    }
    raiseCounts(counts, minimum);
    if (containers.size && !unknownContainers.size)
      counts.set("code_interpreter_sessions", containers.size);
    else counts.delete("code_interpreter_sessions");
    const merged = {
      ...response,
      [streamCounts]: counts,
      usage: optionalObject(response.usage ?? body.usage),
    };
    return body.response ? { ...body, response: merged } : merged;
  };
}
