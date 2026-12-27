import { ModelError } from "../../values/errors.ts";
import {
  assertReadableAnswer,
  type Adaptations,
  type OutputAdaptation,
} from "../ir/adaptations.ts";
import type { StreamTool } from "../ir/stream.ts";
import { emptyPlaintextStats, observePlaintext, type PlaintextStats } from "../usage/plaintext.ts";

const maxDetailBytes = 32 * 1024 * 1024;

export class StreamOutput {
  readonly stats: PlaintextStats = emptyPlaintextStats();
  private retained = 0;
  private wroteText = false;
  private details = 0;

  private omitted: string | undefined;
  private sent = false;

  constructor(
    readonly limit: number,
    readonly adaptations: Adaptations,
  ) {}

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

  retainDetail(bytes: number): boolean {
    if (this.details + bytes > maxDetailBytes) return false;
    this.details += bytes;
    return true;
  }

  assertBuffered(bytes: number): void {
    this.assertWithinLimit(this.retained + bytes);
  }

  text(value: string): void {
    this.wroteText ||= value.length > 0;
    observePlaintext(this.stats, value);
  }

  reasoning(value: string): void {
    observePlaintext(this.stats, value);
  }

  toolDelta(tool: StreamTool, name: string | undefined, args: string): void {
    if (!tool.name.trim()) return;
    if (name) observePlaintext(this.stats, name);
    observePlaintext(this.stats, args);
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
