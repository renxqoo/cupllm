import { isPgContention, isPgUnavailable, reportSystemEvent } from "@gateway/db";
import type { SQL } from "bun";
import type { KeyCooldownChangeEvent } from "./routing-health.ts";

const MAX_PENDING = 4_096;
const RETRY_DELAY_MS = 2_000;

export type KeyCooldownPersister = {
  enqueue(event: KeyCooldownChangeEvent): void;
  start(): void;
  close(): Promise<void>;
};

export function createKeyCooldownPersister(
  db: SQL,
  nowMs: () => number,
  retryDelayMs = RETRY_DELAY_MS,
): KeyCooldownPersister {
  const pending = new Map<string, KeyCooldownChangeEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;
  let closed = false;

  const expired = ({ cooldownUntilMs }: KeyCooldownChangeEvent) =>
    cooldownUntilMs !== null && cooldownUntilMs <= nowMs();

  const persist = async (event: KeyCooldownChangeEvent): Promise<boolean> => {
    const { channelKeyId, cooldownUntilMs, consecutiveFailures, lastErrorCode } = event;
    const until =
      cooldownUntilMs !== null && Number.isFinite(cooldownUntilMs)
        ? new Date(cooldownUntilMs).toISOString()
        : null;
    try {
      await db`
        UPDATE public.channel_keys
        SET
          cooldown_until = ${until}::timestamptz,
          consecutive_failures = ${consecutiveFailures},
          last_error_code = ${lastErrorCode}
        WHERE id = ${channelKeyId}::uuid
      `;
      return true;
    } catch (error) {
      reportSystemEvent(db, {
        service: "gateway",
        code: "channel_key_cooldown_persist_failed",
        subject: channelKeyId,
        error,
      });
      return !isPgUnavailable(error) && !isPgContention(error);
    }
  };

  const drain = async (): Promise<boolean> => {
    const failed: KeyCooldownChangeEvent[] = [];
    while (pending.size > 0) {
      const batch = Array.from(pending.values());
      pending.clear();
      for (const event of batch) if (!(await persist(event))) failed.push(event);
      if (failed.length > 0) break;
    }
    for (const event of failed)
      if (!pending.has(event.channelKeyId) && pending.size < MAX_PENDING && !expired(event))
        pending.set(event.channelKeyId, event);
    return failed.length === 0;
  };

  const schedule = (delayMs: number): void => {
    if (closed || timer || writing || pending.size === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      let written = false;
      writing = drain()
        .then((done) => {
          written = done;
        })
        .finally(() => {
          writing = undefined;
          schedule(written ? 0 : retryDelayMs);
        });
    }, delayMs);
    timer.unref();
  };

  return {
    enqueue(event) {
      if (closed) return;
      if (!pending.has(event.channelKeyId) && pending.size >= MAX_PENDING) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      pending.set(event.channelKeyId, event);
      schedule(0);
    },
    start() {
      closed = false;
      schedule(0);
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      await writing;
      await drain();
    },
  };
}
