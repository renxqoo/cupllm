import { flushSystemEvents } from "@gateway/db";
import { createMemoryQuotaGuard } from "@gateway/billing";
import { parseEncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { forEachSeed } from "../../../../tests/support/random.ts";
import { createSnapshotStore } from "../snapshot.ts";

function settingsDb(read: () => Promise<unknown[]>) {
  const events: { code: string; occurrences: number }[] = [];
  const db = (async (strings: TemplateStringsArray, rows: typeof events) => {
    const sql = strings.join("");
    if (sql.includes("platform_settings")) return read();
    if (sql.includes("public.system_events")) events.push(...rows);
    return [];
  }) as unknown as SQL;
  Object.assign(db, { json: (value: unknown) => value });
  return { db, events };
}

function createGatedStore() {
  const settings = { reservation_output_cap_tokens: 64 };
  const firstRead = Promise.withResolvers<void>();
  const firstReadStarted = Promise.withResolvers<void>();
  let settingsReads = 0;
  const { db, events } = settingsDb(async () => {
    settingsReads += 1;
    const rows = Object.entries(settings).map(([key, value]) => ({ key, value }));
    if (settingsReads === 1) {
      firstReadStarted.resolve();
      await firstRead.promise;
    }
    return rows;
  });
  const store = createSnapshotStore({
    db,
    keyring: parseEncryptionKeyring(`v1:${"ab".repeat(32)}`),
    quotaGuard: createMemoryQuotaGuard({ defaultGwId: "gw-snapshot" }),
    redisKeyPrefix: "stg_snapshot",
    refreshIntervalMs: 60_000,
  });
  return {
    store,
    db,
    events,
    settings,
    firstRead,
    firstReadStarted: firstReadStarted.promise,
    settingsReads: () => settingsReads,
  };
}

test("symptom: reload requested during an older load returns settings from before the change", async () => {
  const gated = createGatedStore();
  const older = gated.store.reload();
  await gated.firstReadStarted;
  gated.settings.reservation_output_cap_tokens = 128;

  const newer = [gated.store.reload(), gated.store.reload()];
  gated.firstRead.resolve();

  expect((await older).settings.reservationOutputCapTokens).toBe(64);
  for (const snapshot of await Promise.all(newer)) {
    expect(snapshot.settings.reservationOutputCapTokens).toBe(128);
  }
  expect(gated.store.get().settings.reservationOutputCapTokens).toBe(128);
  expect(gated.settingsReads()).toBe(2);
  await gated.store.close();
});

test("a failed load does not reject the reload queued behind it", async () => {
  const gated = createGatedStore();
  const older = gated.store.reload();
  await gated.firstReadStarted;
  gated.settings.reservation_output_cap_tokens = 128;

  const newer = gated.store.reload();
  gated.firstRead.reject(new Error("connection reset"));

  await expect(older).rejects.toThrow("connection reset");
  expect((await newer).settings.reservationOutputCapTokens).toBe(128);
  await gated.store.close();
  await flushSystemEvents(gated.db);
  expect(gated.events).toMatchObject([{ code: "snapshot_reload_failed", occurrences: 1 }]);
});

test("closing during a load finishes queued reloads without reading the database again", async () => {
  const gated = createGatedStore();
  const older = gated.store.reload();
  await gated.firstReadStarted;
  const queued = gated.store.reload();
  const closing = gated.store.close();
  gated.firstRead.resolve();

  await Promise.all([older, queued, closing]);
  expect(gated.settingsReads()).toBe(1);
});

test("property: a reload shows every change made before it and the served settings never go back", async () => {
  await forEachSeed(200, async (random) => {
    let version = 1000;
    const reads: { value: number; settle: PromiseWithResolvers<void> }[] = [];
    let failed = 0;
    const { db, events } = settingsDb(async () => {
      const read = { value: version, settle: Promise.withResolvers<void>() };
      reads.push(read);
      await read.settle.promise;
      return [{ key: "reservation_output_cap_tokens", value: read.value }];
    });
    const store = createSnapshotStore({
      db,
      keyring: parseEncryptionKeyring(`v1:${"ab".repeat(32)}`),
      quotaGuard: createMemoryQuotaGuard({ defaultGwId: "gw-snapshot" }),
      redisKeyPrefix: "stg_snapshot",
      refreshIntervalMs: 60_000,
    });
    const served = () => store.get().settings.reservationOutputCapTokens ?? 0;
    const finishRead = () => {
      const read = reads.shift();
      if (random.chance(0.2)) {
        if (read) failed++;
        read?.settle.reject(new Error("connection reset"));
      } else read?.settle.resolve();
    };
    const reloads: Promise<void>[] = [];
    let highest = 0;
    for (let step = 0; step < 30; step++) {
      const action = random.pick(["change", "reload", "reload", "finish", "wait"]);
      if (action === "change") version++;
      else if (action === "finish") finishRead();
      else if (action === "wait") await Bun.sleep(0);
      else {
        const wanted = version;
        reloads.push(
          store.reload().then(
            (snapshot) => {
              expect(snapshot.settings.reservationOutputCapTokens).toBeGreaterThanOrEqual(wanted);
            },
            (error) => expect(String(error)).toContain("connection reset"),
          ),
        );
      }
      expect(served()).toBeGreaterThanOrEqual(highest);
      highest = served();
    }
    const settled = Promise.all(reloads);
    let done = false;
    void settled.finally(() => (done = true)).catch(() => undefined);
    while (!done) {
      reads.shift()?.settle.resolve();
      await Bun.sleep(0);
    }
    await settled;
    const latest = store.reload();
    while (!reads.length) await Bun.sleep(0);
    reads.shift()!.settle.resolve();
    expect((await latest).settings.reservationOutputCapTokens).toBe(version);
    await store.close();
    await flushSystemEvents(db);
    expect(
      events
        .filter((event) => event.code === "snapshot_reload_failed")
        .reduce((sum, event) => sum + event.occurrences, 0),
    ).toBe(failed);
  });
});
