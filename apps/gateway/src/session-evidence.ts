import { RedisClient } from "bun";
import { z } from "zod";

const TTL_SECONDS = 86_400;
const LOOKUP_TIMEOUT_MS = 50;
const DISTRUST_TTL_SECONDS = 30 * 86_400;
const CREDIT_CACHE_HIT = `
if redis.call('EXISTS', KEYS[1]) == 1 and redis.call('DECR', KEYS[1]) <= 0 then
  redis.call('DEL', KEYS[1])
end
return 1`;

const evidenceSchema = z.object({
  input: z.number().int().positive(),
  output: z.number().int().nonnegative(),
  channelId: z.string(),
  channelKeyId: z.string(),
  cacheRead: z.number().int().nonnegative(),
  cacheWritten: z.number().int().nonnegative(),
  cacheMarked: z.boolean(),
  hourlyCache: z.boolean(),
  endedAtMs: z.number().int().positive(),
});

export type SessionEvidence = z.infer<typeof evidenceSchema>;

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

function parseEvidence(raw: unknown): SessionEvidence | null {
  if (typeof raw !== "string") return null;
  try {
    return evidenceSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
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
      if (hit) await send("EVAL", [CREDIT_CACHE_HIT, "1", key]);
      else await send("SET", [key, String(recoverHits), "EX", String(DISTRUST_TTL_SECONDS)]);
    },
    close: () => client.close(),
  };
}
