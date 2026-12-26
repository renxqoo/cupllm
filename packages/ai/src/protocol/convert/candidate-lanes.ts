import { optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import type { StreamDecoder } from "../ir/stream.ts";
import { assertSingleCandidate, splitCandidates } from "../wire/candidates.ts";
import type { ConvertedStream } from "./converted-stream.ts";

export interface CandidateLane {
  readonly decoder: StreamDecoder;
  readonly converted: ConvertedStream | undefined;
  seen: boolean;
  finishMarker: string | undefined;
}

export interface CandidateFrame {
  readonly lane: CandidateLane;
  readonly body: Record<string, unknown>;
}

export class CandidateLanes {
  private readonly lanes = new Map<number, CandidateLane>();
  private readonly first: CandidateLane;

  constructor(
    private readonly source: Protocol,
    readonly count: number,
    private readonly open: (index: number) => Omit<CandidateLane, "seen" | "finishMarker">,
  ) {
    this.first = this.lane(0);
  }

  split(body: Record<string, unknown>): CandidateFrame[] {
    if (this.count === 1) {
      assertSingleCandidate(body, this.source);
      this.first.seen = true;
      return [{ lane: this.first, body }];
    }
    const parts = splitCandidates(body, this.source, this.count);
    if (!parts.length) return [{ lane: this.first, body }];
    return parts.map(({ index, body: part }) => {
      const lane = this.lane(index);
      lane.seen = true;
      return { lane, body: part };
    });
  }

  get complete(): boolean {
    return this.finished === this.count;
  }

  get settled(): boolean {
    const { finished } = this;
    return finished > 0 && finished === this.delivered().length;
  }

  delivered(): CandidateLane[] {
    const seen = [...this.lanes].filter(([, lane]) => lane.seen).sort(([a], [b]) => a - b);
    return seen.length ? seen.map(([, lane]) => lane) : [this.first];
  }

  private get finished(): number {
    let finished = 0;
    for (const lane of this.lanes.values()) if (lane.finishMarker !== undefined) finished++;
    return finished;
  }

  private lane(index: number): CandidateLane {
    const existing = this.lanes.get(index);
    if (existing) return existing;
    const lane = { ...this.open(index), seen: false, finishMarker: undefined };
    this.lanes.set(index, lane);
    return lane;
  }
}

export function isUsageOnlyChatFrame(body: Record<string, unknown>): boolean {
  return (
    Array.isArray(body.choices) &&
    body.choices.length === 0 &&
    Object.keys(optionalObject(body.usage)).length > 0
  );
}
