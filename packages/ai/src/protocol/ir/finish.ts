import { ModelError } from "../../values/errors.ts";

export type Finish = "stop" | "length" | "tool_calls" | "content_filter";

export interface FinishVocabulary {
  readonly finishes: ReadonlyMap<string, Finish>;
  readonly failures: ReadonlySet<string>;
}

export function finishVocabulary(
  names: Readonly<Partial<Record<Finish, readonly string[]>>>,
  failures: readonly string[] = [],
): FinishVocabulary {
  const finishes = new Map<string, Finish>();
  for (const finish of ["stop", "length", "tool_calls", "content_filter"] as const)
    for (const name of names[finish] ?? []) finishes.set(name, finish);
  return { finishes, failures: new Set(failures) };
}

export function readFinish(
  reason: unknown,
  { finishes, failures }: FinishVocabulary,
  answered: boolean,
): Finish | undefined {
  if (reason === null || reason === undefined || reason === "") return undefined;
  const name = String(reason);
  if (failures.has(name) && answered) return "length";
  if (failures.has(name))
    throw new ModelError(502, "provider_failed", "Provider ended the response with a failure");
  return finishes.get(name) ?? "stop";
}

export function isIncomplete(finish: Finish): boolean {
  return finish === "length" || finish === "content_filter";
}

export function settleFinish(finish: Finish, called: boolean): Finish {
  if (isIncomplete(finish)) return finish;
  return called ? "tool_calls" : "stop";
}
