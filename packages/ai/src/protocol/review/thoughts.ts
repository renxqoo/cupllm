import type { AuditEntry, TextReviewDecision, TextReviewSession } from "./lane-buffer.ts";

type Render = (text: string) => Uint8Array;
type Thought<D extends TextReviewDecision> = {
  session: TextReviewSession<D>;
  render: Render;
  source: string;
  approved: string;
};

export function createThoughtReview<D extends TextReviewDecision>(
  openSession: () => TextReviewSession<D>,
) {
  const open = new Map<string, Thought<D>>();
  const sources = new Map<string, string>();
  let runEdited = false;
  let anyEdited = false;

  return {
    async push(
      key: string,
      text: string,
      render: Render,
    ): Promise<{ blocked: boolean; chunk?: Uint8Array }> {
      if (!open.size) runEdited = false;
      const thought = open.get(key) ?? { session: openSession(), render, source: "", approved: "" };
      open.set(key, thought);
      thought.render = render;
      thought.source += text;
      sources.set(key, (sources.get(key) ?? "") + text);
      const { blocked, emit } = await thought.session.push(text);
      if (blocked || !emit) return { blocked };
      thought.approved += emit;
      return { blocked, chunk: render(emit) };
    },
    async close(): Promise<{ chunks: Uint8Array[]; audit: AuditEntry<D>[]; blocked?: D }> {
      const chunks: Uint8Array[] = [];
      const audit: AuditEntry<D>[] = [];
      for (const [key, { session, render, source, approved }] of open) {
        const result = await session.finalize();
        open.delete(key);
        audit.push(...result.audit);
        if (result.blocked) return { chunks: [], audit, blocked: result };
        if (approved + result.emit !== source) runEdited = anyEdited = true;
        if (result.emit) chunks.push(render(result.emit));
      }
      return { chunks, audit };
    },
    startRun(): void {
      runEdited = false;
    },
    keepsSignature: () => !runEdited,
    approves: (texts: readonly string[]) =>
      !anyEdited &&
      texts.every((text) => [...sources.values()].some((source) => source.includes(text))),
    sessions: () => [...open.values()].map(({ session }) => session),
  };
}
