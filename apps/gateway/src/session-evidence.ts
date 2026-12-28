import { RedisClient } from "bun";

const TTL_SECONDS = 86_400;
const LOOKUP_TIMEOUT_MS = 50;
const DISTRUST_TTL_SECONDS = 30 * 86_400;
const CREDIT_CACHE_HIT = `if redis.call('EXISTS', KEYS[1]) == 1 and redis.call('DECR', KEYS[1]) <= 0 then
  redis.call('DEL', KEYS[1])
end
return 1`;
const CREDIT_CACHE_HIT_SHA1 = new Bun.CryptoHasher("sha1").update(CREDIT_CACHE_HIT).digest("hex");

export type SessionEvidence = {
  input: number;
  output: number;
  channelId: string;
  channelKeyId: string;
  cacheRead: number;
  cacheWritten: number;
  cacheMarked: boolean;
  hourlyCache: boolean;
  endedAtMs: number;
};

export type FoundSessionEvidence = {
  readonly index: number;
  readonly evidence: SessionEvidence;
  readonly cacheTrusted: boolean;
};

export type SessionEvidenceStore = {
  findLatest(
    organizationId: string,
    digests: readonly string[],
  ): Promise<FoundSessionEvidence | null>;
  recordCacheOutcome(organizationId: string, hit: boolean, recoverHits: number): Promise<void>;
  record(digest: string, evidence: SessionEvidence): Promise<void>;
  close(): void;
};

function isPosInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseEvidence(raw: unknown): SessionEvidence | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (
    !isPosInt(obj.input) ||
    !isNonNegInt(obj.output) ||
    typeof obj.channelId !== "string" ||
    typeof obj.channelKeyId !== "string" ||
    !isNonNegInt(obj.cacheRead) ||
    !isNonNegInt(obj.cacheWritten) ||
    typeof obj.cacheMarked !== "boolean" ||
    typeof obj.hourlyCache !== "boolean" ||
    !isPosInt(obj.endedAtMs)
  ) {
    return null;
  }
  return {
    input: obj.input,
    output: obj.output,
    channelId: obj.channelId,
    channelKeyId: obj.channelKeyId,
    cacheRead: obj.cacheRead,
    cacheWritten: obj.cacheWritten,
    cacheMarked: obj.cacheMarked,
    hourlyCache: obj.hourlyCache,
    endedAtMs: obj.endedAtMs,
  };
}

export function createSessionEvidenceStore(
  redisUrl: string,
  keyPrefix: string,
): SessionEvidenceStore {
  const client = new RedisClient(redisUrl, {
    connectionTimeout: 2_000,
    enableOfflineQueue: false,
    maxRetries: 2,
  });
  const distrustKeyOf = (organizationId: string) =>
    `${keyPrefix}:session:cache-distrust:${organizationId}`;
  const keyOf = (digest: string) => `${keyPrefix}:session:evidence:${digest}`;
  const send = async (command: string, args: string[]): Promise<unknown> => {
    if (!client.connected) await client.connect();
    return client.send(command, args);
  };
  return {
    async findLatest(organizationId, digests) {
      if (digests.length === 0) return null;
      const { promise: expired, resolve } = Promise.withResolvers<null>();
      const timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS);
      try {
        const replies = await Promise.race([
          send("MGET", [...digests.map(keyOf), distrustKeyOf(organizationId)]).catch(() => null),
          expired,
        ]);
        if (!Array.isArray(replies)) return null;
        for (let index = digests.length - 1; index >= 0; index--) {
          const evidence = parseEvidence(replies[index]);
          if (evidence) return { index, evidence, cacheTrusted: replies[digests.length] === null };
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
    async record(digest, evidence) {
      await send("SET", [keyOf(digest), JSON.stringify(evidence), "EX", String(TTL_SECONDS)]);
    },
    async recordCacheOutcome(organizationId, hit, recoverHits) {
      const key = distrustKeyOf(organizationId);
      if (hit) {
        try {
          await send("EVALSHA", [CREDIT_CACHE_HIT_SHA1, "1", key]);
        } catch (error) {
          const msg = error instanceof Error ? error.message : "";
          if (!msg.includes("NOSCRIPT")) throw error;
          await send("EVAL", [CREDIT_CACHE_HIT, "1", key]);
        }
      } else {
        await send("SET", [key, String(recoverHits), "EX", String(DISTRUST_TTL_SECONDS)]);
      }
    },
    close: () => client.close(),
  };
}
