import { describe, expect, test } from "bun:test";
import { loadWorkerConfig } from "../config.ts";

const REQUIRED_ENV = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db",
  REDIS_URL: "redis://127.0.0.1:1",
};

describe("Worker config", () => {
  test("symptom: a worker without REDIS_URL started and never recovered pending charges", () => {
    const env = { DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db" };
    expect(() => loadWorkerConfig(env)).toThrow("REDIS_URL is required");
    expect(loadWorkerConfig({ ...env, REDIS_URL: "redis://r:6379" }).redisUrl).toBe(
      "redis://r:6379",
    );
  });

  test("loadWorkerConfig validates defaults, DB max range 3..16 (default 8), and pricing sync source", () => {
    const cfg = loadWorkerConfig({
      ...REQUIRED_ENV,
    });
    expect(cfg.port).toBe(8082);
    expect(cfg.dbMaxConnections).toBe(8);
    expect(cfg.rollupIntervalMs).toBe(1_000);
    expect(cfg.orphanSweepIntervalMs).toBe(30_000);
    expect(cfg.partitionRunwayTargetMonths).toBe(3);

    expect(
      loadWorkerConfig({
        ...REQUIRED_ENV,
        WORKER_DB_MAX: "3",
      }).dbMaxConnections,
    ).toBe(3);

    expect(
      loadWorkerConfig({
        ...REQUIRED_ENV,
        WORKER_DB_MAX: "16",
      }).dbMaxConnections,
    ).toBe(16);

    expect(() =>
      loadWorkerConfig({
        ...REQUIRED_ENV,
        WORKER_DB_MAX: "17",
      }),
    ).toThrow(RangeError);

    expect(() =>
      loadWorkerConfig({
        ...REQUIRED_ENV,
        WORKER_DB_MAX: "2",
      }),
    ).toThrow(RangeError);

    expect(() =>
      loadWorkerConfig({
        ...REQUIRED_ENV,
        WORKER_PRICING_SYNC_SOURCE: "unknown",
      }),
    ).toThrow(TypeError);
  });
});
