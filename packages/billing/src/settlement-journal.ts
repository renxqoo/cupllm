import { decodeSettlement, encodeSettlement } from "./settlement-codec.ts";
import type { LuaRunner } from "./quota-redis-batch.ts";
import * as B from "./types.ts";

type RedisSend = (cmd: string, args: readonly (string | number)[]) => Promise<unknown>;

const SCAN_COUNT = 256;

const CHECKPOINT_HOLD_TTL_MS = 90_000;

function flags(reply: unknown, size: number): boolean[] {
  if (!Array.isArray(reply) || reply.length !== size)
    throw new B.QuotaUnavailableError("Bad settlement journal reply");
  return reply.map((value) => Number(value) === 1);
}

export function createRedisSettlementJournal(
  send: RedisSend,
  runLua: LuaRunner,
  keyPrefix: string,
): B.SettlementJournal {
  const key = `${keyPrefix}:settlements:pending`;
  const unreadableKey = `${keyPrefix}:settlements:unreadable`;
  const setAside = async (requestId: string, raw: string): Promise<boolean> => {
    const moved = await send("EVAL", [
      `
      if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
      redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
      return redis.call('HDEL', KEYS[1], ARGV[1])
    `,
      2,
      key,
      unreadableKey,
      requestId,
      raw,
    ]);
    return Number(moved) > 0;
  };
  return {
    async record(items, recoverAfterMs) {
      if (items.length === 0) return;
      await send("HSET", [
        key,
        ...items.flatMap((item) => [item.requestId, encodeSettlement({ item, recoverAfterMs })]),
      ]);
    },
    async forget(requestIds) {
      if (requestIds.length > 0) await send("HDEL", [key, ...requestIds]);
    },
    async writeStreams(batch, recoverAfterMs) {
      if (!batch.length) return [];
      const args: (string | number)[] = [keyPrefix, CHECKPOINT_HOLD_TTL_MS];
      for (const { item, final } of batch) {
        const stream = item.id ?? item.requestId;
        args.push(
          item.organizationId,
          item.requestId,
          stream,
          encodeSettlement(final ? { item, recoverAfterMs } : { stream, item, recoverAfterMs }),
        );
      }
      return flags(await runLua("CHECKPOINT_BATCH", [key], args), batch.length);
    },
    async *scan(options) {
      let cursor = "0";
      do {
        const reply = await send("HSCAN", [key, cursor, "COUNT", SCAN_COUNT]);
        if (!Array.isArray(reply) || !Array.isArray(reply[1]))
          throw new B.QuotaUnavailableError("Bad HSCAN reply");
        cursor = String(reply[0]);
        const fields = reply[1].map(String);
        const entries: B.PendingSettlement[] = [];
        const claims: string[] = [];
        for (let i = 0; i < fields.length; i += 2) {
          const [requestId, raw] = [fields[i]!, fields[i + 1]!];
          try {
            const entry = decodeSettlement(requestId, raw);
            if (options) {
              if (entry.recoverAfterMs > options.claimDueAt) continue;
              claims.push(requestId, raw, encodeSettlement(entry));
            }
            entries.push(entry);
          } catch (error) {
            if (await setAside(requestId, raw)) options?.onUnreadable(requestId, error);
          }
        }
        if (claims.length) {
          const claimed = flags(await runLua("CLAIM_SETTLEMENTS", [key], claims), entries.length);
          yield entries.filter((_, i) => claimed[i]);
        } else if (entries.length) yield entries;
      } while (cursor !== "0");
    },
  };
}
