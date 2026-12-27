import { RedisClient } from "bun";
import type { InferenceRequestLogEntry } from "./request-log-writer.ts";

const MAX_ENTRIES = 10_000;

export type RequestLogSpool = {
  push(entries: readonly InferenceRequestLogEntry[]): Promise<number>;
  peek(limit: number): Promise<InferenceRequestLogEntry[]>;
  acknowledge(entries: readonly InferenceRequestLogEntry[]): Promise<void>;
  close(): void;
};

export function createRequestLogSpool(redisUrl: string, keyPrefix: string): RequestLogSpool {
  const key = `${keyPrefix}:request_logs:pending`;
  const client = new RedisClient(redisUrl, {
    connectionTimeout: 2_000,
    enableOfflineQueue: false,
    maxRetries: 2,
  });
  const send = async (command: string, args: string[]): Promise<unknown> => {
    if (!client.connected) await client.connect();
    return client.send(command, args);
  };
  return {
    async push(entries) {
      if (!entries.length) return 0;
      return Number(
        await send("EVAL", [
          `
        for i = 2, #ARGV, 512 do
          redis.call('RPUSH', KEYS[1], unpack(ARGV, i, math.min(i + 511, #ARGV)))
        end
        local excess = redis.call('LLEN', KEYS[1]) - tonumber(ARGV[1])
        if excess <= 0 then return 0 end
        redis.call('LTRIM', KEYS[1], excess, -1)
        return excess
      `,
          "1",
          key,
          String(MAX_ENTRIES),
          ...entries.map((entry) => JSON.stringify(entry)),
        ]),
      );
    },
    async peek(limit) {
      if (limit <= 0) return [];
      const reply = await send("LRANGE", [key, "0", String(limit - 1)]);
      if (!Array.isArray(reply)) throw new Error("Invalid request log spool response");
      return reply.map((entry) => JSON.parse(String(entry)) as InferenceRequestLogEntry);
    },
    async acknowledge(entries) {
      if (!entries.length) return;
      await send("EVAL", [
        `
        local head = redis.call('LINDEX', KEYS[1], 0)
        for i = 1, #ARGV do
          if head == ARGV[i] then
            redis.call('LPOP', KEYS[1])
            head = redis.call('LINDEX', KEYS[1], 0)
          end
        end
        return 1
      `,
        "1",
        key,
        ...entries.map((entry) => JSON.stringify(entry)),
      ]);
    },
    close: () => client.close(),
  };
}
