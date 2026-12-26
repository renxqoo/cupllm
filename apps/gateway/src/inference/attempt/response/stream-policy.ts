import {
  createStreamTextReview,
  type ReviewedOperation,
  type TextReviewDecision,
  type TextReviewSession,
} from "@gateway/ai";
import { GatewayError } from "@gateway/contracts";
import type {
  ModerationWebhookClient,
  PiiGuard,
  PiiGuardMode,
  PiiGuardResult,
} from "@gateway/providers";

const DEFAULT_MAX_MODERATION_BUFFER_BYTES = 8 * 1024 * 1024;
export class PolicyBlockError extends GatewayError {
  constructor(status: number, code: string, message: string) {
    super(status, code, message);
    this.name = "PolicyBlockError";
  }
}

export type StreamPolicyConfig = {
  readonly protocol: ReviewedOperation;
  readonly piiGuard: PiiGuard;
  readonly piiMode: PiiGuardMode;
  readonly moderationWebhook: ModerationWebhookClient | null;
  readonly requestId: string;
  readonly organizationId: string;
  readonly modelPublicId: string;
  readonly candidates?: number | undefined;
  readonly chatReasoningPath?: readonly string[] | undefined;
  readonly maxBufferBytes?: number | undefined;
};

type PolicyReviewDecision = TextReviewDecision & {
  readonly blockError?: PolicyBlockError | undefined;
};

export type StreamResponsePolicy = {
  readonly active: boolean;
  readonly hasPending: boolean;
  consumeChunk(chunk: Uint8Array, terminal: boolean): Promise<Uint8Array[]>;
  finalize(signal?: AbortSignal): Promise<Uint8Array[]>;
  cancelPending(): Promise<void>;
};

export function createStreamResponsePolicy(config: StreamPolicyConfig): StreamResponsePolicy {
  const piiEnabled = config.piiMode !== "off";
  const moderationEnabled = config.moderationWebhook !== null;
  const active = piiEnabled || moderationEnabled;
  if (!active) {
    return {
      active: false,
      hasPending: false,
      consumeChunk: async (chunk) => [chunk],
      finalize: async () => [],
      cancelPending: async () => undefined,
    };
  }

  const maxBufferBytes = config.maxBufferBytes ?? DEFAULT_MAX_MODERATION_BUFFER_BYTES;
  let activeSignal: AbortSignal | undefined;
  let lastBlockError: PolicyBlockError | null = null;
  const pendingSessions = new Set<object>();
  let totalPendingBytes = 0;
  const bufferedOutputChunks: Uint8Array[] = [];
  let bufferedOutputBytes = 0;

  const assertBufferBudget = (): void => {
    if (totalPendingBytes + bufferedOutputBytes > maxBufferBytes) {
      throw new GatewayError(
        502,
        "stream_interrupted",
        "Moderated stream exceeds configured size limit",
      );
    }
  };

  const openSession = (): TextReviewSession<PolicyReviewDecision> => {
    const session = {};
    const piiStream = config.piiGuard.openStream();
    let moderatedText = "";
    let sessionPendingBytes = 0;
    let sessionBlock: PolicyBlockError | null = null;

    const block = (error: PolicyBlockError) => {
      sessionBlock = error;
      lastBlockError = error;
      return { blocked: true, emit: "", audit: [], blockError: error };
    };

    const applyGuard = (checked: PiiGuardResult): PolicyReviewDecision =>
      checked.action === "blocked"
        ? block(
            new PolicyBlockError(
              400,
              "content_blocked",
              `Response blocked by PII guard policy (${checked.findings[0]?.rule ?? "pii_detected"})`,
            ),
          )
        : { blocked: false, emit: checked.text, audit: [] };

    const release = () => {
      pendingSessions.delete(session);
      totalPendingBytes -= sessionPendingBytes;
      sessionPendingBytes = 0;
      const text = moderatedText;
      moderatedText = "";
      return text;
    };

    return {
      async push(text: string) {
        if (sessionBlock) return { emit: "", blocked: true };
        if (!moderationEnabled) {
          const decision = applyGuard(piiStream.push(text));
          if (piiStream.pendingLength > 0) pendingSessions.add(session);
          else pendingSessions.delete(session);
          return decision;
        }
        const addedBytes = Buffer.byteLength(text);
        moderatedText += text;
        sessionPendingBytes += addedBytes;
        totalPendingBytes += addedBytes;
        if (moderatedText) pendingSessions.add(session);
        assertBufferBudget();
        return { emit: "", blocked: false };
      },

      async finalize(): Promise<PolicyReviewDecision> {
        if (sessionBlock) return block(sessionBlock);
        const text = release();
        const checked = applyGuard(
          moderationEnabled ? config.piiGuard.inspect(text) : piiStream.end(),
        );
        if (checked.blocked || !config.moderationWebhook || !checked.emit) return checked;
        const decision = await config.moderationWebhook.check(
          {
            request_id: config.requestId,
            stage: "response",
            model: config.modelPublicId,
            operation: config.protocol,
            organization_id: config.organizationId,
            text: checked.emit,
          },
          activeSignal,
        );
        if (decision.action === "block")
          return block(
            new PolicyBlockError(decision.http_status, decision.rule_code, decision.message),
          );
        return decision.action === "redact" ? { ...checked, emit: decision.text } : checked;
      },

      isBlocked() {
        return sessionBlock !== null;
      },

      async cancelPending() {
        release();
        piiStream.end();
      },

      preservesTextPositions: () => false,
    };
  };

  const review = createStreamTextReview(config.protocol, openSession, {
    requestId: config.requestId,
    model: config.modelPublicId,
    reasoningPath: config.chatReasoningPath,
    candidates: config.candidates,
  });

  const requireBlockError = (): PolicyBlockError =>
    lastBlockError ??
    new PolicyBlockError(400, "content_blocked", "Response blocked by content policy");

  return {
    active: true,
    get hasPending() {
      return pendingSessions.size > 0 || bufferedOutputChunks.length > 0;
    },

    async consumeChunk(chunk: Uint8Array, terminal: boolean): Promise<Uint8Array[]> {
      const res = await review.consume(chunk, terminal);
      if (res.blocked) throw requireBlockError();
      if (moderationEnabled) {
        for (const frame of res.output) {
          bufferedOutputBytes += frame.chunk.byteLength;
          assertBufferBudget();
          bufferedOutputChunks.push(frame.chunk);
        }
        return [];
      }
      return res.output.map((frame) => frame.chunk);
    },

    async finalize(signal?: AbortSignal): Promise<Uint8Array[]> {
      activeSignal = signal;
      const decision = await review.finalize();
      if (decision.blocked) {
        bufferedOutputChunks.length = 0;
        bufferedOutputBytes = 0;
        throw decision.blockError ?? requireBlockError();
      }
      const flushed = [...bufferedOutputChunks, ...review.prepareTerminal()];
      bufferedOutputChunks.length = 0;
      bufferedOutputBytes = 0;
      return flushed;
    },

    async cancelPending(): Promise<void> {
      bufferedOutputChunks.length = 0;
      bufferedOutputBytes = 0;
      await review.cancelPending();
    },
  };
}
