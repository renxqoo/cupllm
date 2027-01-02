import { FragmentSize } from "../shared/stream-blocks.ts";
import { textPrefix, type TextHashState, updateTextHash, continues } from "./text-prefix.ts";
import { ModelError, optionalObject, text } from "../../values/errors.ts";
import type { Adaptations } from "../ir/adaptations.ts";
import { reportsError } from "../wire/finish.ts";

const RESPONSES_STREAM_FAILURE_STATUSES = new Set(["failed", "cancelled", "expired"]);

export function responsesStreamError(body: Record<string, unknown>): ModelError | undefined {
  const { status, error } = optionalObject(body.response);
  const normalizedStatus = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (!reportsError(error) && !RESPONSES_STREAM_FAILURE_STATUSES.has(normalizedStatus))
    return undefined;
  return new ModelError(502, "provider_stream_error", "Provider reported a stream error");
}

type ToolIdentity = { id: string; itemId: string };

export type ResponsesToolFrame = ToolIdentity & {
  kind: "start" | "delta" | "snapshot" | "close";
  arguments: string;
  name?: string;
  incomplete?: true;
};

function identity(call: unknown, item: unknown): ToolIdentity {
  const id = text(call);
  const itemId = text(item);
  return { id: id.trim() ? id : "", itemId: itemId.trim() ? itemId : "" };
}

function conflicts(left: ToolIdentity, right: ToolIdentity): boolean {
  return Boolean(
    (left.id && right.id && left.id !== right.id) ||
    (left.itemId && right.itemId && left.itemId !== right.itemId),
  );
}

export function readResponsesToolFrame(
  type: string,
  body: Record<string, unknown>,
): ResponsesToolFrame | undefined {
  if (type === "response.function_call_arguments.delta")
    return { ...identity(body.call_id, body.item_id), kind: "delta", arguments: text(body.delta) };
  if (type === "response.function_call_arguments.done")
    return {
      ...identity(body.call_id, body.item_id),
      kind: "snapshot",
      name: text(body.name),
      arguments: text(body.arguments),
    };
  if (type !== "response.output_item.added" && type !== "response.output_item.done") return;
  const item = optionalObject(body.item);
  if (item.type !== "function_call") return;
  return {
    ...identity(item.call_id ?? body.call_id, item.id ?? body.item_id),
    kind: type === "response.output_item.added" ? "start" : "close",
    arguments: text(item.arguments),
    ...(typeof item.name === "string" ? { name: item.name } : {}),
    ...(item.status === "incomplete" ? { incomplete: true } : {}),
  };
}

type ToolSlot = ToolIdentity & {
  index: number;
  prefix: TextHashState;
  pending?: { value: string; size: FragmentSize } | undefined;
  closed: boolean;
  name: string;
  finalIndex?: number;
};

export class ResponsesToolArguments {
  private readonly slots: ToolSlot[] = [];
  private readonly byIndex = new Map<number, ToolSlot>();
  private readonly byCall = new Map<string, ToolSlot>();
  private readonly byItem = new Map<string, ToolSlot>();
  private identityBytes = 0;
  private pendingBytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly adaptations: Adaptations,
    private readonly converting: boolean,
  ) {}

  private known(key: ToolIdentity) {
    const call = this.byCall.get(key.id);
    if (call) return call;
    const item = this.byItem.get(key.itemId);
    return item && !conflicts(item, key) ? item : undefined;
  }

  private checkCapacity(): void {
    const identities = Math.max(this.slots.length * 32, this.identityBytes);
    if (identities + this.pendingBytes > this.maxBytes)
      throw new ModelError(
        502,
        "conversion_limit",
        "Responses tool argument observations exceed limit",
      );
  }

  reserveFinal(items: readonly unknown[]): void {
    const anonymous = new Map<string, ToolSlot[]>();
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const slot = this.slots[i]!;
      if (slot.id || slot.itemId) continue;
      const group = anonymous.get(slot.name);
      if (group) group.push(slot);
      else anonymous.set(slot.name, [slot]);
    }
    for (const [index, value] of items.entries()) {
      const item = optionalObject(value);
      if (item.type !== "function_call") continue;
      const slot =
        this.known(identity(item.call_id, item.id)) ?? anonymous.get(text(item.name))?.pop();
      if (!slot) continue;
      slot.finalIndex = index;
      this.byIndex.set(index, slot);
    }
  }

  private place(reported: number, frame: ResponsesToolFrame, final: boolean): ToolSlot {
    const current = this.byIndex.get(reported);
    let slot = this.known(frame);
    if (!slot && current) {
      const separate = final
        ? current.finalIndex !== undefined && current.finalIndex !== reported
        : conflicts(frame, current) || (frame.kind === "start" && current.closed);
      if (!separate) slot = current;
    }
    if (!slot) {
      slot = {
        index: this.slots.length,
        id: "",
        itemId: "",
        prefix: textPrefix(),
        closed: false,
        name: "",
      };
      this.slots.push(slot);
      this.byIndex.set(reported, slot);
      if (current) this.adaptations.add("tool_index");
    }
    if (frame.id && !slot.id) {
      slot.id = frame.id;
      this.byCall.set(slot.id, slot);
      this.identityBytes += Buffer.byteLength(slot.id);
    }
    if (frame.itemId && !slot.itemId) {
      slot.itemId = frame.itemId;
      this.byItem.set(slot.itemId, slot);
      this.identityBytes += Buffer.byteLength(slot.itemId);
    }
    return slot;
  }

  hasToolWithoutIdentity(): boolean {
    return this.slots.some((slot) => !slot.closed && slot.prefix.length > 0 && !slot.name);
  }

  closeMarker(index: number, body: Record<string, unknown>): number | undefined {
    const marker = identity(body.call_id, body.item_id);
    const slot = this.known(marker) ?? this.byIndex.get(index);
    if (!slot?.name || conflicts(slot, marker)) return;
    slot.closed = true;
    return slot.index;
  }

  observe(reported: number, frame: ResponsesToolFrame, final: boolean) {
    const slot = this.place(reported, frame, final);
    const { index, id, prefix } = slot;
    const snapshot = frame.kind !== "delta";
    const matches = !prefix.length || (snapshot && continues(frame.arguments, prefix));
    if (slot.closed) {
      this.checkCapacity();
      const conflict = !matches || frame.arguments.length !== prefix.length;
      return { index, id, addition: "", initial: "", startsTool: false, conflict };
    }
    let addition = frame.arguments;
    if (snapshot && addition) {
      if (!matches) this.adaptations.add("tool_arguments");
      addition = matches ? addition.slice(prefix.length) : "";
    }
    if (addition) updateTextHash(prefix, addition);
    const startsTool = !slot.name && Boolean(frame.name?.trim());
    let initial = "";
    if (startsTool) {
      slot.name = frame.name!;
      this.identityBytes += Buffer.byteLength(slot.name);
      initial = (slot.pending?.value ?? "") + addition;
      this.pendingBytes -= slot.pending?.size.bytes ?? 0;
      slot.pending = undefined;
    } else if (!slot.name && this.converting && addition) {
      const pending = (slot.pending ??= { value: "", size: new FragmentSize() });
      pending.value += addition;
      this.pendingBytes += pending.size.append(addition);
    }
    if (frame.kind === "close" && slot.name) slot.closed = true;
    this.checkCapacity();
    return { index, id, addition, initial, startsTool, conflict: final && !matches };
  }
}
