import { expect, jest, test } from "bun:test";
import type { RedisClient } from "bun";
import { forEachSeed } from "../../../../tests/support/random.ts";
import { BILLING_LUA_SCRIPTS, createRedisQuotaGuard } from "../index.ts";
import { makeOrgSnap } from "./redis-fixture.ts";

const accepted = ["OK", "", "1700000000000", "1", "1", "", "0"] as const;
const rejected = ["REJECT", "INSUFFICIENT_BALANCE", "1700000000000", "1", "1"] as const;

test.each(["checkpoint", "journal", "hold", "forget", "sync"])(
  "property: %s and admission batches reach Redis with and without a pending reply in arrival order",
  async (mode) => {
    await forEachSeed(mode === "sync" ? 12 : 16, async (random, seed) => {
      const busy = seed > 8;
      const syncFirst = seed > 12;
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const size = busy ? [1, 2, 32, 255][(seed - 9) % 4]! : seed === 1 ? 1 : random.int(2, 255);
      const groups = busy || seed % 2 ? 1 : random.int(2, size);
      const sent: string[] = [];
      const client = {
        connected: true,
        async send(command: string, [script]: string[]) {
          if (command === "HDEL") {
            sent.push("settlement");
            return 1;
          }
          if (command !== "EVALSHA" && command !== "EVAL") throw new Error(command);
          const sha = command === "EVAL" ? Bun.SHA1.hash(script!, "hex") : script;
          if (
            sha === BILLING_LUA_SCRIPTS.RESERVE_MULTI.sha1 ||
            sha === BILLING_LUA_SCRIPTS.RESERVE_BATCH.sha1
          ) {
            sent.push("admission");
            if (busy && sent.length === 1) {
              entered.resolve();
              await release.promise;
              return [accepted];
            }
            return Array.from({ length: size }, () => accepted);
          }
          sent.push(
            syncFirst && sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE.sha1 ? "sync" : "settlement",
          );
          if (sha === BILLING_LUA_SCRIPTS.CHECKPOINT_BATCH.sha1) return [1];
          if (sha === BILLING_LUA_SCRIPTS.RECORD_FINAL_BATCH.sha1) return 1;
          if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE.sha1) return [1, 1, 0];
          throw new Error("Unexpected settlement command");
        },
      } as unknown as RedisClient;
      const guard = createRedisQuotaGuard(client);
      try {
        const admit = () =>
          Promise.all(
            Array.from({ length: size }, (_, i) =>
              guard.reserve({
                organizationId: "org" + (i % groups),
                requestId: "reserve" + i,
                maxEstAtoms: 1n,
              }),
            ),
          );
        const item = {
          requestId: "unrelated",
          organizationId: "background",
          modelId: "model",
          operation: "chat",
          status: "SETTLED",
          customerCurrency: "USD",
          customerCostAtoms: 1n,
        } as const;
        const journal = guard.settlementJournal!;
        const sync = () =>
          guard.syncSettleBatch([
            { ...item, requestId: "sync", orgBalance: makeOrgSnap(item.organizationId, 50n, 2n) },
          ]);
        const settle = () => {
          if (mode === "forget") return journal.forget([item.requestId]);
          if (mode === "hold") return journal.finalizeHolds!([item], Date.now() + 30000);
          if (mode === "journal") return journal.record([item], Date.now() + 30000);
          if (mode === "sync") return sync();
          return journal.writeStreams([{ item, final: false }], Date.now() + 30000);
        };
        if (busy) {
          jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
          const first = guard.reserve({
            organizationId: "org0",
            requestId: "first",
            maxEstAtoms: 1n,
          });
          await entered.promise;
          const earlier = syncFirst ? sync() : undefined;
          const queued = admit();
          await Promise.all([earlier, settle()]);
          release.resolve();
          const [head, results] = await Promise.all([first, queued]);
          expect(head.status).toBe("OK");
          expect(results.filter((r) => r.status === "OK")).toHaveLength(size);
          expect(sent).toEqual(
            syncFirst
              ? ["admission", "sync", "admission", "settlement"]
              : ["admission", "admission", "settlement"],
          );
          return;
        }
        const admissionFirst = seed <= 5;
        const results = admissionFirst
          ? (await Promise.all([admit(), settle()]))[0]
          : (await Promise.all([settle(), admit()]))[1];
        expect(results.filter((r) => r.status === "OK")).toHaveLength(size);
        expect(sent).toEqual(
          admissionFirst ? ["admission", "settlement"] : ["settlement", "admission"],
        );
      } finally {
        release.resolve();
        if (busy) jest.useRealTimers();
        await guard.close();
      }
    });
  },
);

test("property: each reserve observes queue and reply time once, including script retries and errors", async () => {
  await forEachSeed(6, async (random, seed) => {
    const failure = seed % 3 === 0;
    const size = random.int(2, 64);
    const samples: [number, number][] = [];
    const started = Promise.withResolvers<number>();
    const response = Promise.withResolvers<unknown>();
    const client = {
      connected: true,
      async send(command: string) {
        if (seed % 2 === 0 && command === "EVALSHA") throw new Error("NOSCRIPT");
        started.resolve(performance.now());
        return response.promise;
      },
    } as unknown as RedisClient;
    const guard = createRedisQuotaGuard(client, {
      onReserveTiming(queueMs, roundTripMs) {
        samples.push([queueMs, roundTripMs]);
        throw new Error("observer offline");
      },
    });
    try {
      const start = performance.now();
      const pending = Array.from({ length: size }, (_, i) =>
        guard.reserve({ organizationId: "org", requestId: "reserve" + i, maxEstAtoms: 1n }),
      );
      const queued = performance.now();
      const sent = await started.promise;
      expect(samples).toHaveLength(0);
      const replies = pending.map((_, i) => (i % 2 ? rejected : accepted));
      const replied = performance.now();
      if (failure) response.reject(new Error("connection closed"));
      else response.resolve(replies);
      const results = await Promise.all(
        pending.map((work) =>
          work.then(
            (reply) => reply.status,
            (error) => error.code,
          ),
        ),
      );
      const end = performance.now();
      expect(results).toEqual(replies.map((r) => (failure ? "QUOTA_UNAVAILABLE" : r[0])));
      expect(samples).toHaveLength(size);
      for (const [queue, redis] of samples) {
        expect(queue).toBeGreaterThanOrEqual(0);
        expect(queue).toBeLessThanOrEqual(sent - start);
        expect(redis).toBeGreaterThanOrEqual(replied - sent);
        expect(queue + redis).toBeGreaterThanOrEqual(replied - queued);
        expect(queue + redis).toBeLessThanOrEqual(end - start);
      }
    } finally {
      await guard.close();
    }
  });
});

test.each([8, 16, 32])(
  "property: after a burst of %i admissions an idle connection dispatches smaller unrelated groups without waiting for a timer",
  async (size) => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
    const unblock = Promise.withResolvers<void>();
    const first = Promise.withResolvers<void>();
    let started = 0;
    const guard = createRedisQuotaGuard({
      connected: true,
      async send(_: string, args: (string | number)[]) {
        if (started === 0) {
          started++;
          first.resolve();
          await unblock.promise;
          return [accepted];
        }
        const count = Number(args[5]);
        started += count;
        return Array.from({ length: count }, () => accepted);
      },
    } as unknown as RedisClient);
    const reserve = (i: number) =>
      guard.reserve({ organizationId: "org-" + i, requestId: "req-" + i, maxEstAtoms: 1n });
    try {
      const head = reserve(0);
      await new Promise<void>((r) => setImmediate(() => setImmediate(r)));
      await first.promise;
      const burst = Array.from({ length: size - 1 }, (_, i) => reserve(i + 1));
      unblock.resolve();
      await new Promise<void>((r) => setImmediate(() => setImmediate(r)));
      expect((await Promise.all([head, ...burst])).every((r) => r.status === "OK")).toBe(true);
      const tail = [reserve(size), reserve(size + 1)];
      await new Promise<void>((r) => setImmediate(() => setImmediate(r)));
      const beforeWait = started;
      await jest.advanceTimersByTimeAsync(5);
      expect((await Promise.all(tail)).every((r) => r.status === "OK")).toBe(true);
      expect(beforeWait).toBe(size + 2);
    } finally {
      unblock.resolve();
      await guard.close();
      jest.useRealTimers();
    }
  },
);

test.each(["journal", "reserve reply", "sync reply", "timer", "alternating"])(
  "property: in-flight replies cannot reverse a reservation and a balance release on %s",
  async (trigger) => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "clearImmediate"] });
    try {
      for (const syncFirst of [true, false]) {
        const reserveGate = Promise.withResolvers<void>();
        const syncGate = Promise.withResolvers<void>();
        let firstReserve = true;
        let firstSync = true;
        let available = false;
        const guard = createRedisQuotaGuard({
          connected: true,
          async send(command: string, args: string[]) {
            if (command === "HDEL") return 1;
            const sha = command === "EVAL" ? Bun.SHA1.hash(args[0]!, "hex") : args[0];
            if (sha === BILLING_LUA_SCRIPTS.RESERVE_BATCH.sha1) {
              if (firstReserve) {
                firstReserve = false;
                await reserveGate.promise;
                return [accepted];
              }
              return Array.from({ length: Number(args[9]) }, () => {
                if (!available) return rejected;
                available = false;
                return accepted;
              });
            }
            if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE.sha1) {
              if (firstSync) {
                firstSync = false;
                await syncGate.promise;
              } else available = true;
              return [1, 1, 0];
            }
            if (sha === BILLING_LUA_SCRIPTS.SYNC_SETTLE_BATCH.sha1) {
              available = true;
              return ["0", "0", [1, 1], [], [], []];
            }
            throw new Error("Unexpected quota command");
          },
        } as unknown as RedisClient);
        const reserve = (requestId: string) =>
          guard.reserve({ organizationId: "org", requestId, maxEstAtoms: 1n });
        const sync = (requestId: string) =>
          guard.syncSettleBatch([
            { organizationId: "org", requestId, orgBalance: makeOrgSnap("org", 1n, 2n) },
          ]);
        const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
        try {
          const head = reserve("old");
          const initial = sync("head");
          await turn();
          expect(firstReserve || firstSync).toBe(false);
          const earlier = syncFirst ? sync("release") : undefined;
          const admission = reserve("new");
          const release = earlier ?? sync("release");
          const extra =
            trigger !== "alternating" ? undefined : syncFirst ? sync("later") : reserve("later");
          if (trigger === "reserve reply") reserveGate.resolve();
          if (trigger === "sync reply") syncGate.resolve();
          if (trigger === "timer") await jest.advanceTimersByTimeAsync(1);
          await turn();
          if (trigger === "journal" || trigger === "alternating") {
            await guard.settlementJournal!.forget(["unrelated"]);
          } else {
            const complete = Promise.all([admission, release]).then(() => true);
            expect(await Promise.race([complete, turn().then(() => false)])).toBe(true);
          }
          reserveGate.resolve();
          syncGate.resolve();
          const [result] = await Promise.all([admission, release, head, initial, extra]);
          expect(result.status, "release first=" + syncFirst).toBe(syncFirst ? "OK" : "REJECT");
          if (trigger === "alternating") {
            if (!syncFirst) expect(await extra).toMatchObject({ status: "OK" });
            expect((await reserve("probe")).status).toBe(syncFirst ? "OK" : "REJECT");
          }
        } finally {
          reserveGate.resolve();
          syncGate.resolve();
          await guard.close();
        }
      }
    } finally {
      jest.useRealTimers();
    }
  },
);
