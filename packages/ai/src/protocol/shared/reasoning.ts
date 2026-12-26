import type { ReasoningProfile } from "../../provider/config.ts";
import type { Loss } from "../ir/loss.ts";
import type { RequestEncodeContext } from "../ir/request-codec.ts";
import type { GeminiThinkingConfig, NormalRequest, ThinkingDisplay } from "../ir/request.ts";

export const geminiThinkingPath = "generationConfig.thinkingConfig";

const effortOrder = ["minimal", "low", "medium", "high", "xhigh", "max"];

export const standardEfforts: readonly string[] = effortOrder.slice(1);

export interface ReasoningDialect {
  readonly profileKinds: readonly ReasoningProfile["kind"][];
  readonly unprofiledEfforts?: readonly string[];
  readonly reportsThoughts: boolean;
}

export interface ReasoningPlan {
  readonly profile: ReasoningProfile | undefined;
  readonly field: string;
  readonly display: ThinkingDisplay | undefined;
  readonly effort: string | undefined;
  reject(): never;
  lossy(): void;
}

export function effortFromBudget(budget: number): string {
  return budget <= 2048 ? "low" : budget <= 8192 ? "medium" : "high";
}

function supportedEfforts(
  profile: ReasoningProfile | undefined,
  { profileKinds, unprofiledEfforts }: ReasoningDialect,
): readonly string[] | undefined {
  if (!profile) return unprofiledEfforts;
  if (!profileKinds.includes(profile.kind)) return [];
  switch (profile.kind) {
    case "level":
      return profile.values;
    case "budget":
      return ["minimal", ...Object.keys(profile.budgets ?? {})];
    case "effort":
      return profile.values ?? unprofiledEfforts;
    case "unsupported":
      return [];
  }
}

function nearestEffort(
  effort: string,
  profile: ReasoningProfile | undefined,
  dialect: ReasoningDialect,
): string | undefined {
  if (effort === "none" && profile?.kind === "unsupported") return undefined;
  const supported = supportedEfforts(profile, dialect);
  const rank = effortOrder.indexOf(effort);
  if (!supported || rank === -1 || supported.includes(effort)) return effort;
  const known = effortOrder.filter((value) => supported.includes(value));
  return known.findLast((value) => effortOrder.indexOf(value) < rank) ?? known[0];
}

function effortFromGemini(
  thinking: GeminiThinkingConfig,
  reportsThoughts: boolean,
  loss: Loss,
): string | undefined {
  if (thinking.includeThoughts !== undefined && !reportsThoughts)
    loss.lossy(`${geminiThinkingPath}.includeThoughts`);
  if (thinking.thinkingLevel) return thinking.thinkingLevel.toLowerCase();
  const budget = thinking.thinkingBudget;
  if (budget === undefined) return undefined;
  if (budget === 0) return "none";
  loss.lossy(`${geminiThinkingPath}.thinkingBudget`);
  return budget > 0 ? effortFromBudget(budget) : undefined;
}

export function hasReasoningRequest(request: NormalRequest): boolean {
  return (
    request.reasoningEffort !== undefined ||
    request.geminiThinking !== undefined ||
    request.thinkingDisplay !== undefined ||
    request.adaptiveThinking === true
  );
}

export function dropAdaptiveThinking(request: NormalRequest, ctx: RequestEncodeContext): void {
  if (!request.adaptiveThinking || request.reasoningEffort !== undefined) return;
  const profile = ctx.options.reasoningProfile;
  if (profile?.kind === "unsupported" || profile?.adaptive_by_default !== true)
    ctx.lossy("thinking.type");
}

export function planReasoning(
  request: NormalRequest,
  dialect: ReasoningDialect,
  ctx: RequestEncodeContext,
): ReasoningPlan {
  const { mode, options, recordDrop, unsupported } = ctx;
  const profile = options.reasoningProfile;
  const display = request.thinkingDisplay;
  const field =
    request.reasoningEffortField ??
    (request.geminiThinking ? geminiThinkingPath : undefined) ??
    (display === "summarized" ? "thinking.display" : "reasoning_effort");
  let effort = request.geminiThinking
    ? effortFromGemini(request.geminiThinking, dialect.reportsThoughts, ctx)
    : request.reasoningEffort;
  if (effort !== undefined && mode === "compat") {
    const nearest = nearestEffort(effort, profile, dialect);
    if (nearest !== effort) recordDrop(field);
    effort = nearest;
  }
  return {
    profile,
    field,
    display,
    effort,
    reject: () => unsupported(field),
    lossy: () => ctx.lossy(field),
  };
}

export function requireEffort(
  { effort, profile, reject }: ReasoningPlan,
  { profileKinds }: ReasoningDialect,
): void {
  if (!profile) return;
  if (profile.kind === "unsupported") reject();
  if (effort === undefined) return;
  if (!profileKinds.includes(profile.kind)) reject();
  if (profile.kind !== "effort") return;
  if (effort === "none" && profile.can_disable === false) reject();
  if (profile.values && !profile.values.includes(effort)) reject();
}

export function thinkingBudget(
  profile: Extract<ReasoningProfile, { kind: "budget" }>,
  effort: string,
  outputLimit: number,
  reject: () => never,
): number | undefined {
  if (effort === "none") return profile.can_disable ? 0 : reject();
  const requested =
    profile.budgets && Object.hasOwn(profile.budgets, effort)
      ? profile.budgets[effort]
      : effort === "minimal"
        ? profile.minimum
        : undefined;
  if (requested === undefined) return reject();
  const budget = Math.min(requested, outputLimit - 1);
  return budget < profile.minimum ? undefined : budget;
}
