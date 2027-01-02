import { measuredGatewayPhases } from "../bench-prod-runtime.ts";
import { createSettlementBatcher } from "@gateway/billing";
import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { forEachSeed } from "../../tests/support/random.ts";
import { preconnectSlots, type WorkerSlotAssignment } from "../bench-prod-worker.ts";
import {
  assessLatency,
  benchOrganizationId,
  buildWorkerSlots,
  measuredCharges,
} from "../bench-prod.ts";

const driftLimit = { maxTailDriftRatio: 1.25 };

test.each([
  ["first", [], [4_000]],
  ["second", [4_000], []],
] as const)(
  "C5 rejects an empty %s half instead of reporting a passing drift",
  (_, first, second) => {
    const result = assessLatency(
      [{ ok: 1, firstHalfCount: first.length, secondHalfCount: second.length }],
      [Uint32Array.from(first)],
      [Uint32Array.from(second)],
      driftLimit,
    );
    expect(result).toMatchObject({ pass: false, tail_drift_ratio: null });
  },
);

test("valid samples pass at the C5 drift limit and fail above it", () => {
  const evaluate = (secondUs: number) =>
    assessLatency(
      [{ ok: 2, firstHalfCount: 1, secondHalfCount: 1 }],
      [Uint32Array.of(4_000)],
      [Uint32Array.of(secondUs)],
      driftLimit,
    );
  expect(evaluate(5_000)).toMatchObject({ pass: true, tail_drift_ratio: 1.25 });
  expect(evaluate(5_020)).toMatchObject({ pass: false, tail_drift_ratio: 1.255 });
});

test("property: opposite sample count errors across workers cannot cancel each other out", async () => {
  await forEachSeed(100, (random) => {
    const a = random.int(2, 100);
    const b = random.int(2, 100);
    const results = [
      { ok: a + b, firstHalfCount: a, secondHalfCount: b },
      { ok: a + b, firstHalfCount: b, secondHalfCount: a },
    ];
    const samples = (n: number) => new Uint32Array(n).fill(4_000);
    const first = [samples(a), samples(b)];
    const second = [samples(b), samples(a)];
    expect(assessLatency(results, first, second, {}).pass).toBe(true);
    expect(assessLatency(results, [samples(a - 1), samples(b + 1)], second, {}).pass).toBe(false);
    expect(assessLatency(results, first, [samples(b + 1), samples(a - 1)], {}).pass).toBe(false);
  });
});

test("a worker with fewer latency samples than successful responses cannot pass", () => {
  const result = assessLatency(
    [{ ok: 3, firstHalfCount: 1, secondHalfCount: 1 }],
    [Uint32Array.of(4_000)],
    [Uint32Array.of(4_000)],
    driftLimit,
  );
  expect(result.pass).toBe(false);
});

test("property: any warm-up mix leaves the measured quarter of hotspot charges unchanged", async () => {
  await forEachSeed(100, (random) => {
    const total = random.int(1, 100_000);
    const hot = random.int(0, total);
    const groups = random.int(1, 10_000);
    expect(
      measuredCharges({ total, hot }, { total: total + groups * 4, hot: hot + groups }),
    ).toEqual({
      settledDelta: groups * 4,
      hotspotTrafficShare: 0.25,
    });
  });
});

test("warm-up charges alone cannot provide a hotspot share", () => {
  expect(
    measuredCharges({ total: 4, hot: 1 }, { total: 4, hot: 1 }).hotspotTrafficShare,
  ).toBeUndefined();
});

test("a cold warm-up cannot hide 27% hotspot traffic in the timed interval", () => {
  expect(
    measuredCharges({ total: 100, hot: 23 }, { total: 200, hot: 50 }).hotspotTrafficShare,
  ).toBe(0.27);
});

test.each([1, 16, 17, 128, 256, 512])(
  "property: all %i connections are ready before warm-up without flooding a listener shared by four workers",
  async (size) => {
    const slots = Array.from({ length: size * 4 }, (_, i) => i);
    const connected: number[] = [];
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 4 }, (_, w) =>
        preconnectSlots(slots.slice(w * size, (w + 1) * size), async (id) => {
          peak = Math.max(peak, ++active);
          await Promise.resolve();
          connected.push(id);
          active--;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(128);
    expect(connected.sort((a, b) => a - b)).toEqual(slots);
  },
);

test("property: one microsecond or one charge beyond the boundary cannot round into a passing sample", async () => {
  await forEachSeed(100, (random) => {
    const units = random.int(250, 3000);
    const first = 400 * units;
    const second = 500 * units;
    const assess = (us: number) =>
      assessLatency(
        [{ ok: 2, firstHalfCount: 1, secondHalfCount: 1 }],
        [Uint32Array.of(first)],
        [Uint32Array.of(us)],
        driftLimit,
      );
    expect(assess(second).pass).toBe(true);
    expect(assess(second + 1).pass).toBe(false);
    const share = (hot: number) =>
      measuredCharges({ total: 0, hot: 0 }, { total: units * 100, hot }).hotspotTrafficShare!;
    expect(share(26 * units + 1)).toBeGreaterThan(0.26);
    expect(share(24 * units - 1)).toBeLessThan(0.24);
  });
});

test.each([
  ["C4", [8080], 512],
  ["C5", [8080, 8081], 2048],
] as const)(
  "property: %s clients no longer bind a load process to one hot tenant or gateway",
  async (_, ports, size) => {
    const tenants = Array.from({ length: 100 }, (_, index) => ({ index, rawKey: String(index) }));
    await forEachSeed(32, (random, seed) => {
      const spec = {
        concurrency: seed === 1 ? size : random.int(1, 191),
        workerProcesses: seed === 1 ? 4 : random.int(1, 8),
        hotspotSkew: true,
      };
      const groups = buildWorkerSlots(spec, tenants, ports);
      const count = Math.min(spec.workerProcesses, spec.concurrency);
      expect(groups).toHaveLength(count);
      for (const slots of groups) {
        expect(slots.length).toBeGreaterThanOrEqual(Math.floor(spec.concurrency / count));
        expect(slots.length).toBeLessThanOrEqual(Math.ceil(spec.concurrency / count));
        for (const key of ["0", "1"]) {
          const hot = slots.filter((s) => s.hotspotKey === key);
          expect(Math.abs(2 * hot.length - slots.length)).toBeLessThanOrEqual(1);
          expect(hot.every((s) => s.port === ports[Number(key) % ports.length])).toBe(true);
        }
      }
      const [all] = buildWorkerSlots({ ...spec, workerProcesses: 1 }, tenants, ports);
      const signatures = (slots: WorkerSlotAssignment[]) =>
        slots.map((slot) => [slot.port, slot.hotspotKey, ...slot.rawKeys].join(",")).sort();
      expect(signatures(groups.flat())).toEqual(signatures(all!));
    });
  },
);

test.each([
  ["split", 2],
  ["shared", 1],
] as const)(
  "fixed %s hotspot placement drives %i concurrent wallet transactions",
  async (layout, expected) => {
    const lock = Promise.withResolvers<void>();
    let active = 0;
    let peak = 0;
    const db = {
      async begin() {
        peak = Math.max(peak, ++active);
        await lock.promise;
        active--;
        throw Object.assign(new Error("end placement probe"), { code: "08006" });
      },
    } as unknown as SQL;
    const batcher = createSettlementBatcher(db, null, { lanes: 4, maxBatchSize: 1 });
    const submissions = [0, 1].map((index) =>
      batcher.submit({
        organizationId: benchOrganizationId(layout, index),
        requestId: "req-" + index,
        modelId: "model",
        operation: "chat",
        customerCostAtoms: 0n,
        customerCurrency: "USD",
        status: "ERROR",
      }),
    );
    lock.resolve();
    const results = await Promise.all(submissions);
    await batcher.drain();
    expect(results.map((r) => r.errorCode)).toEqual(["08006", "08006"]);
    expect(peak).toBe(expected);
  },
);

test.each([32, 100])(
  "fixed layouts preserve all %i tenant identities and gateway affinity",
  (count) => {
    const ids = (layout: "split" | "shared") =>
      Array.from({ length: count }, (_, index) => benchOrganizationId(layout, index));
    const split = ids("split");
    const shared = ids("shared");
    expect(new Set(split).size).toBe(count);
    for (const gateway of [0, 1]) {
      const assigned = (_: string, index: number) => index % 2 === gateway;
      expect(shared.filter(assigned).sort()).toEqual(split.filter(assigned).sort());
    }
  },
);

test("property: cold and warm histogram baselines cannot shift the timed P99 to a faster bucket", async () => {
  await forEachSeed(50, (random) => {
    const previous = random.int(100, 2000);
    const high = random.int(1, 4);
    const histogram = (low: number, total: number) =>
      new Map([
        ["reserve_redis_ms_count", total],
        ["reserve_redis_ms_sum", low + (total - low) * 21],
        ['reserve_redis_ms_bucket{le="25"}', total],
        ['reserve_redis_ms_bucket{le="1"}', low],
        ['reserve_redis_ms_bucket{le="+Inf"}', total],
      ]);
    const stats = measuredGatewayPhases(
      histogram(previous, previous),
      histogram(previous + 100 - high, previous + 100),
    );
    expect(stats.reserve_redis).toEqual({
      samples: 100,
      meanMs: 1 + high / 5,
      p99UpperMs: high > 1 ? 25 : 1,
    });
  });
});
