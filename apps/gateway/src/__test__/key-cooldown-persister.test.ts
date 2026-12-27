import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { createKeyCooldownPersister } from "../key-cooldown-persister.ts";

function setup() {
  const state = { down: true, attempts: 0 };
  const stored = new Map<unknown, unknown>();
  const db = (async (text: TemplateStringsArray, ...values: unknown[]) => {
    if (!text.join("").includes("channel_keys")) return [];
    state.attempts += 1;
    if (state.down)
      throw Object.assign(new Error("closed"), { code: "ERR_POSTGRES_CONNECTION_CLOSED" });
    stored.set(values[3], { until: values[0], failures: values[1] });
    return [];
  }) as unknown as SQL;
  Object.assign(db, { json: (value: unknown) => value });
  return { state, stored, persister: createKeyCooldownPersister(db, () => 1_000, 10) };
}

const cooldown = (cooldownUntilMs: number, consecutiveFailures: number) => ({
  channelKeyId: "key-a",
  cooldownUntilMs,
  consecutiveFailures,
  lastErrorCode: "rate_limited",
});

async function until(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(5);
  }
}

test("symptom: a key cooldown was never shared when the database was briefly down", async () => {
  const { state, stored, persister } = setup();
  persister.enqueue(cooldown(60_000, 1));
  await until(() => state.attempts >= 2);
  persister.enqueue(cooldown(90_000, 2));
  state.down = false;
  await until(() => stored.size > 0);
  await persister.close();
  expect(stored.get("key-a")).toEqual({ until: "1970-01-01T00:01:30.000Z", failures: 2 });
});

test("a cooldown that ended during the outage is not written afterwards", async () => {
  const { state, stored, persister } = setup();
  persister.enqueue(cooldown(500, 1));
  await until(() => state.attempts >= 1);
  state.down = false;
  await persister.close();
  expect(stored.size).toBe(0);
});
