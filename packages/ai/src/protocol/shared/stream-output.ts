import { ModelError } from "../../values/errors.ts";
import type { StreamTool } from "../ir/stream.ts";
import { observePlaintext, type PlaintextStats } from "../usage/plaintext.ts";

const maxDetailBytes = 32 * 1024 * 1024;

export class StreamOutput {
  readonly stats: PlaintextStats = { asciiChars: 0, nonAsciiChars: 0, chunks: 0 };
  private retained = 0;
  private wroteText = false;
  private details = 0;

  constructor(readonly limit: number) {}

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
