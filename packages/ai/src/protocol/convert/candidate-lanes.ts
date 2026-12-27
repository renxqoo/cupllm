import { optionalObject } from "../../values/errors.ts";
import type { Protocol } from "../../values/vocabulary.ts";
import type { StreamDecoder } from "../ir/stream.ts";
import { CandidateSlots, placeCandidates } from "../wire/candidates.ts";
import type { ConvertedStream } from "./converted-stream.ts";

export interface CandidateLane {
  readonly decoder: StreamDecoder;
  readonly converted: ConvertedStream | undefined;
  seen: boolean;
  finishMarker: string | undefined;
  called: boolean;
}

export interface CandidateFrames {
  readonly frames: readonly CandidateFrame[];
  readonly body: Record<string, unknown>;
  readonly changed: boolean;
}

export interface CandidateFrame {
  readonly lane: CandidateLane;
  readonly body: Record<string, unknown>;
}

export class CandidateLanes {
  private readonly lanes = new Map<number, CandidateLane>();
  private readonly first: CandidateLane;
  private readonly slots: CandidateSlots;

  constructor(
    private readonly source: Protocol,
    readonly count: number,
    private readonly open: (index: number) => Pick<CandidateLane, "decoder" | "converted">,
  ) {
    this.slots = new CandidateSlots(count);
    this.first = this.lane(0);
  }

  split(source: Record<string, unknown>): CandidateFrames {
    const { body, parts, changed } = placeCandidates(source, this.source, this.slots, false);
    if (!parts.length) {
      if (this.count === 1 && !changed) this.first.seen = true;
      return { frames: [{ lane: this.first, body }], body, changed };
    }
    const frames = parts.map(({ index, body: part }) => {
      const lane = this.lane(index);
      lane.seen = true;
      return { lane, body: part };
    });
    return { frames, body, changed };
  }

  unfinished(): { index: number; called: boolean }[] {
    return [...this.lanes]
      .filter(([, lane]) => lane.seen && lane.finishMarker === undefined)
      .map(([index, { called }]) => ({ index, called }));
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
    const lane = { ...this.open(index), seen: false, finishMarker: undefined, called: false };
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
