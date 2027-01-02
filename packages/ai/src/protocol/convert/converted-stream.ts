import type { Protocol, Usage } from "../../values/vocabulary.ts";
import { isIncomplete, settleFinish, type Finish } from "../ir/finish.ts";
import type {
  DecodedStreamEvent,
  StreamDelta,
  StreamSink,
  StreamTool,
  StreamWriter,
  StreamWriterContext,
} from "../ir/stream.ts";
import { citationBytes, type UrlCitation } from "../shared/citations.ts";
import type { StreamOutput } from "../shared/stream-output.ts";
import { streamCodecs } from "./codecs.ts";

type ConvertedStreamOptions = Pick<
  StreamWriterContext,
  | "id"
  | "created"
  | "candidate"
  | "output"
  | "includeChatUsage"
  | "estimatedInputTokens"
  | "eagerInputTools"
  | "toolBindings"
>;

export class ConvertedStream implements StreamSink {
  private readonly output: StreamOutput;
  private readonly writer: StreamWriter;
  private finish: Finish = "stop";
  private started = false;
  private called = false;

  constructor(source: Protocol, target: Protocol, model: string, options: ConvertedStreamOptions) {
    const { delivery, signsReasoning } = streamCodecs[source];
    this.output = options.output;
    this.writer = streamCodecs[target].createWriter({
      ...options,
      model,
      delivery,
      signsReasoning,
    });
  }

  tool(sourceIndex: number): StreamTool | undefined {
    return this.writer.tool(sourceIndex);
  }

  retainCitation(citation: UrlCitation): void {
    this.output.retain(citationBytes(citation));
  }

  render(
    deltas: readonly StreamDelta[] | undefined,
    { finish, truncatedTools, closedBlock }: DecodedStreamEvent,
    usage: Usage | undefined,
  ): { chunks: Uint8Array[]; hasText: boolean } {
    if (finish !== undefined && !isIncomplete(this.finish)) this.finish = finish;
    const chunks = this.start(usage);
    if (deltas)
      for (const delta of deltas) {
        this.called ||= delta.type === "tool";
        const written = this.writer.write(delta);
        if (written.length) this.output.markSent();
        for (const chunk of written) chunks.push(chunk);
      }
    if (truncatedTools) for (const index of truncatedTools) this.writer.truncateTool?.(index);
    if (closedBlock !== undefined) chunks.push(...(this.writer.closeTool?.(closedBlock) ?? []));
    return { chunks, hasText: this.output.takeWroteText() };
  }

  complete(
    readUsage: () => Usage | undefined,
    citations: readonly UrlCitation[],
    startUsage: Usage | undefined,
    endsStream: boolean,
  ): Uint8Array[] {
    return [
      ...this.start(startUsage),
      ...this.writer.complete(
        settleFinish(this.finish, this.called),
        readUsage,
        citations,
        endsStream,
      ),
    ];
  }

  private start(usage: Usage | undefined): Uint8Array[] {
    if (this.started) return [];
    this.started = true;
    return this.writer.start(usage);
  }
}
