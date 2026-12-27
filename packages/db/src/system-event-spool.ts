import { RedisClient } from "bun";

const MAX_ENTRIES = 10_000;

export type SystemEventSpool = {
  push(entries: readonly string[]): Promise<void>;
  peek(limit: number): Promise<string[]>;
  acknowledge(entries: readonly string[]): Promise<void>;
  close(): void;
};

export function createSystemEventSpool(redisUrl: string, keyPrefix: string): SystemEventSpool {
  const key = `${keyPrefix}:system_events:pending`;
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
      if (entries.length === 0) return;
      await send("EVAL", [
        `
        redis.call('RPUSH', KEYS[1], unpack(ARGV, 2))
        return redis.call('LTRIM', KEYS[1], -tonumber(ARGV[1]), -1)
      `,
        "1",
        key,
        String(MAX_ENTRIES),
        ...entries,
      ]);
    },
    async peek(limit) {
      const reply = await send("LRANGE", [key, "0", String(limit - 1)]);
      if (!Array.isArray(reply)) throw new Error("Invalid system event spool response");
      return reply.map(String);
    },
    async acknowledge(entries) {
      if (entries.length === 0) return;
      await send("EVAL", [
        "for i = 1, #ARGV do redis.call('LREM', KEYS[1], 1, ARGV[i]) end return 1",
        "1",
        key,
        ...entries,
      ]);
    },
    close: () => client.close(),
  };
}
