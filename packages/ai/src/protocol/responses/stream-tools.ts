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

export type ResponsesToolFrame = {
  kind: "start" | "delta" | "snapshot" | "close";
  arguments: string;
  id?: string;
  name?: string;
  incomplete?: true;
};

export function readResponsesToolFrame(
  type: string,
  body: Record<string, unknown>,
): ResponsesToolFrame | undefined {
  if (type === "response.function_call_arguments.delta")
    return { kind: "delta", arguments: text(body.delta) };
  if (type === "response.function_call_arguments.done")
    return { kind: "snapshot", arguments: text(body.arguments) };
  if (type !== "response.output_item.added" && type !== "response.output_item.done") return;
  const item = optionalObject(body.item);
  if (item.type !== "function_call") return;
  return {
    kind: type === "response.output_item.added" ? "start" : "close",
    arguments: text(item.arguments),
    ...(typeof item.call_id === "string" ? { id: item.call_id } : {}),
    ...(typeof item.name === "string" ? { name: item.name } : {}),
    ...(item.status === "incomplete" ? { incomplete: true } : {}),
  };
}

const firstRedirect = 1_000_000_000;

export class ResponsesToolArguments {
  private readonly byIndex = new Map<number, { text: string; started: boolean } | null>();
  private readonly owners = new Map<number, string>();
  private readonly placed = new Map<string, number>();
  private readonly redirects = new Map<number, number>();
  private redirected = 0;
  private retainedCharacters = 0;

  constructor(
    private readonly maxCharacters: number,
    private readonly adaptations: Adaptations,
  ) {}

  place(reported: number, frame: ResponsesToolFrame, final: boolean): number {
    const current = this.redirects.get(reported) ?? reported;
    const owner = this.owners.get(current);
    if (final && frame.id && frame.id !== owner) return this.placed.get(frame.id) ?? current;
    if (owner === undefined || (frame.kind === "start" && owner !== frame.id)) {
      const index = owner === undefined ? current : firstRedirect + this.redirected++;
      if (index !== current) {
        this.redirects.set(reported, index);
        this.adaptations.add("tool_index");
      }
      if (frame.id) {
        this.owners.set(index, frame.id);
        if (!this.placed.has(frame.id)) this.placed.set(frame.id, index);
      }
      return index;
    }
    return current;
  }

  hasToolWithoutIdentity(): boolean {
    for (const tool of this.byIndex.values()) if (tool?.text && !tool.started) return true;
    return false;
  }

  close(index: number): void {
    const previous = this.byIndex.get(index);
    this.byIndex.set(index, null);
    this.retainedCharacters -= previous?.text.length ?? 0;
  }

  observe(index: number, frame: ResponsesToolFrame, converting: boolean) {
    const current = this.byIndex.get(index);
    if (current === null) return { addition: "", full: "", startsTool: false, alreadyClosed: true };
    const previous = current?.text ?? "";
    let addition = frame.arguments;
    if (addition && frame.kind !== "delta") {
      if (!addition.startsWith(previous)) this.adaptations.add("tool_arguments");
      addition = addition.startsWith(previous) ? addition.slice(previous.length) : "";
    }
    const full = previous + addition;
    const unnamed = converting && !frame.name;
    const startsTool =
      !unnamed &&
      (frame.kind === "start" ||
        (frame.kind === "close" && !current?.started && (full.length > 0 || Boolean(frame.name))));
    if (frame.kind === "close") {
      this.close(index);
    } else if (addition || frame.kind === "start") {
      this.byIndex.set(index, {
        text: full,
        started: startsTool || Boolean(current?.started),
      });
      this.retainedCharacters += addition.length;
    }
    if (this.retainedCharacters + this.byIndex.size * 32 > this.maxCharacters)
      throw new ModelError(
        502,
        "conversion_limit",
        "Responses tool argument observations exceed limit",
      );
    return { addition, full, startsTool, alreadyClosed: false };
  }
}
