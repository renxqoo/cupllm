import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { createGatewayMetrics } from "../metrics.ts";
import type { RequestLogSpool } from "../request-log-spool.ts";
import { createRequestLogWriter, type InferenceRequestLogEntry } from "../request-log-writer.ts";

function setup(spoolLimit = 10) {
  const written: string[][] = [];
  const outage = { code: "ERR_POSTGRES_CONNECTION_CLOSED" as string | null };
  const db = Object.assign(
    async (_sql: TemplateStringsArray, batch: InferenceRequestLogEntry[]) => {
      if (outage.code) throw Object.assign(new Error("write failed"), { code: outage.code });
      if (!batch) return [];
      written.push(batch.map((entry) => entry.request_id));
      return [];
    },
    {
      json: (value: unknown) => value,
      begin: (_level: string, work: (sql: SQL) => Promise<void>) => work(db),
    },
  ) as unknown as SQL;
  const metrics = createGatewayMetrics();
  let dropped = 0;
  const stored: InferenceRequestLogEntry[] = [];
  const spool: RequestLogSpool = {
    async push(entries) {
      if (stored.length + entries.length > spoolLimit) throw new Error("Redis down");
      stored.push(...entries);
      return 0;
    },
    peek: async (limit) => stored.slice(0, limit),
    async acknowledge(batch) {
      stored.splice(0, batch.length);
    },
    close: () => undefined,
  };
  const writer = createRequestLogWriter({
    db,
    spool,
    mode: "full",
    metrics: { ...metrics, incrementRequestLogDropped: (count = 1) => void (dropped += count) },
    maxSize: 3,
    batchSize: 2,
  });
  const log = (request_id: string) =>
    writer.enqueue({
      request_id,
      started_at: "2026-01-01T00:00:00.000Z",
      charge_id: null,
      organization_id: null,
      api_key_id: null,
      operation: "chat",
      model_public_id: "m",
      channel_id: null,
      http_status: 200,
      duration_ms: 1,
      ttft_ms: null,
      error_code: null,
      error_message: null,
      response_id: null,
      app_referer: null,
      app_title: null,
      tags: [],
      attempts: [],
      notices: [],
    });
  return { writer, written, outage, log, stored, dropped: () => dropped };
}

test.each([1, 2, 3])(
  "property: recover %i buffered logs across the two-entry flush boundary",
  async (size) => {
    const { writer, written, outage, log, stored, dropped } = setup();
    const ids = ["a", "b", "c"].slice(0, size);
    try {
      for (const id of ids) log(id);
      await writer.flush();
      expect(written).toEqual([]);
      expect(writer.pendingCount()).toBe(0);
      expect(stored).toHaveLength(size);
      outage.code = null;
      await writer.flush();
      expect(written.flat().sort()).toEqual(ids);
      expect(stored).toEqual([]);
      expect(dropped()).toBe(0);
    } finally {
      await writer.close();
    }
  },
);

test("request logs are dropped and counted if Redis cannot take them either", async () => {
  const { writer, written, log, dropped } = setup(0);
  for (const id of ["a", "b"]) log(id);
  await writer.close();
  expect(written).toEqual([]);
  expect(writer.pendingCount()).toBe(0);
  expect(dropped()).toBe(2);
});

test("a log batch the database refuses is dropped instead of blocking later entries", async () => {
  const { writer, written, outage, log, dropped } = setup();
  outage.code = "22P02";
  log("bad");
  await writer.flush();
  expect(dropped()).toBe(1);
  outage.code = null;
  log("good");
  await writer.flush();
  expect(written).toEqual([["good"]]);
});

test.each(["EPIPE", "ECONNRESET", "ETIMEDOUT"])(
  "a %s write failure preserves the batch for recovery",
  async (code) => {
    const { writer, outage, log, stored, dropped } = setup();
    outage.code = code;
    log("waiting");
    await writer.close();
    expect(stored.map((e) => e.request_id)).toEqual(["waiting"]);
    expect(dropped()).toBe(0);
  },
);
