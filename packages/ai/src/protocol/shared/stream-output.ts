import { ModelError } from "../../values/errors.ts";
import {
  assertReadableAnswer,
  type Adaptations,
  type OutputAdaptation,
} from "../ir/adaptations.ts";
import type { ToolNames } from "../ir/request.ts";
import type { StreamDelta, StreamTool } from "../ir/stream.ts";
import {
  createToolFields,
  observeToolPlaintext,
  createTextField,
  emptyPlaintextStats,
  observePlaintext,
  type PlaintextStats,
} from "../usage/plaintext.ts";

const maxDetailBytes = 32 * 1024 * 1024;

export class StreamOutput {
  readonly stats: PlaintextStats = emptyPlaintextStats();
  private readonly fields = new WeakMap<object, ReturnType<typeof createTextField>>();
  private readonly toolFields = new WeakMap<StreamTool, ReturnType<typeof createToolFields>>();
  private retained = 0;
  private wroteText = false;
  private details = 0;

  private omitted: string | undefined;
  private sent = false;

  private readonly longestAlias: number = 0;

  constructor(
    readonly limit: number,
    readonly adaptations: Adaptations,
    private readonly toolNames?: ToolNames,
  ) {
    if (toolNames)
      for (const alias of toolNames.keys())
        this.longestAlias = Math.max(this.longestAlias, alias.length);
  }

  restoreToolName(name: string): string {
    return name.length <= this.longestAlias ? (this.toolNames?.get(name) ?? name) : name;
  }

  omit(detail: OutputAdaptation): [] {
    this.omitted ??= detail;
    this.adaptations.add(detail);
    return [];
  }

  markSent(): void {
    this.sent = true;
  }

  assertAnswered(): void {
    if (this.sent || this.stats.chunks) return;
    if (this.omitted)
      throw new ModelError(
        502,
        "conversion_loss",
        `The client protocol cannot carry the ${this.omitted}`,
      );
    assertReadableAnswer(this.adaptations);
  }

  retain(bytes: number): void {
    this.assertWithinLimit((this.retained += bytes));
  }

  release(bytes: number): void {
    this.retained -= bytes;
  }

  retainDetail(bytes: number): boolean {
    if (this.details + bytes > maxDetailBytes) return false;
    this.details += bytes;
    return true;
  }

  content({ text, type, textField }: StreamDelta): void {
    this.wroteText ||= type !== "reasoning" && text.length > 0;
    let continuation = textField && this.fields.get(textField);
    if (textField && !continuation) {
      continuation = createTextField();
      this.fields.set(textField, continuation);
    }
    observePlaintext(this.stats, text, continuation);
  }

  toolDelta(tool: StreamTool, name: string | undefined, args: string): void {
    if (!tool.name.trim()) return;
    let fields = this.toolFields.get(tool);
    if (!fields) {
      fields = createToolFields();
      this.toolFields.set(tool, fields);
    }
    observeToolPlaintext(this.stats, fields, name, args);
  }

  tool(tool: StreamTool): void {
    this.toolDelta(tool, tool.name, tool.args);
  }

  takeWroteText(): boolean {
    const wrote = this.wroteText;
    this.wroteText = false;
    return wrote;
  }

  private assertWithinLimit(bytes: number): void {
    if (bytes > this.limit)
      throw new ModelError(502, "conversion_limit", "Converted response aggregate exceeds limit");
  }
}
