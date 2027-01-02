import {
  conversationHistory,
  requestedCacheWrites,
  reserveTurnTokens,
  type ConversationHistory,
} from "@gateway/ai";
import type { AuthenticatedApiKey } from "../auth.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { PlatformSettings } from "../snapshot.ts";
import { cacheEvidence, expectedCacheTokens } from "./cache-expectation.ts";
import { reservationImageLimit } from "./reservation.ts";
import type {
  DecodedInferenceRequest,
  GatewayDeps,
  RequestContext,
  SessionInput,
  SettleSuccessInput,
} from "./types.ts";
import { recordedQuantity, totalInput } from "./usage-bounds.ts";

const LOOKUP_TURNS = 32;
const BPS = 10_000;
const OTHER_CHANNEL_BPS = 11_000;
const MAX_CONTEXT_HASH_CACHE = 1_024;
const contextHashCache = new Map<string, string>();

function cachedContextHash(organizationId: string, context: string, secret: string): string {
  if (context.length > 256) {
    return new Bun.CryptoHasher("sha256", secret)
      .update(`${organizationId}\n${context}`)
      .digest("hex");
  }
  const cacheKey = `${secret}\0${organizationId}\0${context}`;
  const hit = contextHashCache.get(cacheKey);
  if (hit !== undefined) return hit;
  const hash = new Bun.CryptoHasher("sha256", secret)
    .update(`${organizationId}\n${context}`)
    .digest("hex");
  if (contextHashCache.size >= MAX_CONTEXT_HASH_CACHE) {
    const oldest = contextHashCache.keys().next().value;
    if (oldest !== undefined) contextHashCache.delete(oldest);
  }
  contextHashCache.set(cacheKey, hash);
  return hash;
}

function digestChain(
  { context, turns }: ConversationHistory,
  organizationId: string,
  secret: string,
): string[] {
  let previous = cachedContextHash(organizationId, context, secret);
  const out: string[] = [];
  for (let i = 0; i < turns.length; i++) {
    previous = new Bun.CryptoHasher("sha256")
      .update(`${previous}\n${turns[i]!.text}`)
      .digest("hex");
    out.push(previous);
  }
  return out;
}

export async function readSessionInput(input: {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly decoded: DecodedInferenceRequest;
  readonly candidates: readonly DispatchCandidate[];
  readonly primary: DispatchCandidate | undefined;
  readonly settings: PlatformSettings;
}): Promise<SessionInput | null> {
  const { deps, apiKey, decoded, candidates, primary, settings } = input;
  const { operation, clientBody, reservationMeasurement } = decoded;
  if (
    (settings.reservationSessionEvidenceMode === "off" &&
      settings.reservationCacheMode === "off") ||
    !primary ||
    decoded.candidates !== 1 ||
    decoded.filePin ||
    reservationMeasurement.authorizedHostedTools?.size
  )
    return null;
  const history = conversationHistory(operation, clientBody);
  if (!history) return null;
  const digests = digestChain(history, apiKey.organizationId, deps.config.keyPepper);
  const digestFor = (modelId: string) => `${modelId}:${digests.at(-1)!}`;
  const session = {
    enforced: settings.reservationSessionEvidenceMode === "on",
    expectedInputTokens: null,
    expectedCacheTokens: 0,
    cacheEnforced: false,
    cacheMarked: requestedCacheWrites(clientBody) !== "none",
    digestFor,
  };
  const start = Math.max(0, digests.length - 1 - LOOKUP_TURNS);
  const found = await deps.sessionEvidence.findLatest(
    apiKey.organizationId,
    digests.slice(start, -1).map((digest) => `${primary.model.id}:${digest}`),
  );
  if (!found) return session;
  const { evidence } = found;
  const added = history.turns.slice(start + found.index + 1);
  const firstNew = added.findIndex(({ fromModel }) => !fromModel);
  const replies = firstNew === -1 ? added : added.slice(0, firstNew);
  const options = {
    maxTokensPerImage: reservationImageLimit(decoded, candidates),
    unknownSizeTokens: Number.POSITIVE_INFINITY,
  };
  const tokens = (turns: typeof added) =>
    reserveTurnTokens(
      operation,
      turns.map(({ value }) => value),
      options,
    );
  const measured =
    evidence.channelId === primary.route.channelId
      ? evidence.input
      : Math.ceil((evidence.input * OTHER_CHANNEL_BPS) / BPS);
  const reserved = Math.max(evidence.output, tokens(replies)) + tokens(added.slice(replies.length));
  const expected =
    measured +
    evidence.output +
    Math.ceil(((reserved - evidence.output) * settings.reservationInputSafetyBps) / BPS);
  return {
    ...session,
    expectedInputTokens: Number.isFinite(expected) ? expected : null,
    expectedCacheTokens:
      settings.reservationCacheMode === "off"
        ? 0
        : expectedCacheTokens(evidence, {
            channelKeyId: primary.channelKey.id,
            cacheMarked: session.cacheMarked,
            nowMs: deps.nowMs(),
          }),
    cacheEnforced: settings.reservationCacheMode === "on" && found.cacheTrusted,
  };
}

export function learnFromTurn(
  deps: GatewayDeps,
  { apiKey, snapshot }: Pick<RequestContext, "apiKey" | "snapshot">,
  turn: Pick<SettleSuccessInput, "candidate" | "usage" | "measuredInput" | "errorCode"> & {
    readonly session: SessionInput;
  },
): void {
  const { session, candidate, usage, measuredInput, errorCode } = turn;
  const input = Number(totalInput(usage));
  if (!measuredInput || input <= 0) return;
  if (session.expectedCacheTokens > 0) {
    const hit = recordedQuantity(usage.cached_input_tokens) >= BigInt(session.expectedCacheTokens);
    deps.metrics.recordCacheExpectation(hit ? "hit" : "missed");
    void deps.sessionEvidence
      .recordCacheOutcome(apiKey.organizationId, hit, snapshot.settings.reservationCacheRecoverHits)
      .catch(() => undefined);
  }
  if (errorCode !== undefined) return;
  if (session.expectedInputTokens !== null)
    deps.metrics.recordSessionInput(input > session.expectedInputTokens ? "exceeded" : "covered");
  void deps.sessionEvidence
    .record(session.digestFor(candidate.model.id), {
      input,
      output: Number(recordedQuantity(usage.output_tokens)),
      channelId: candidate.route.channelId,
      channelKeyId: candidate.channelKey.id,
      ...cacheEvidence(usage, session.cacheMarked),
      endedAtMs: deps.nowMs(),
    })
    .catch(() => undefined);
}
