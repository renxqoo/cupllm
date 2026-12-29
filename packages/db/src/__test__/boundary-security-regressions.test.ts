import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { SystemEventSpool } from "../system-event-spool.ts";
import {
  flushSystemEvents,
  reportSystemEvent,
  restoreSystemEvents,
  useSystemEventSpool,
} from "../system-events.ts";

describe("db system-events boundary and exception security regressions", () => {
  test("symptom EB-13(2): restoreSystemEvents drops poison JSON entries without blocking valid events and reportSystemEvent survives cyclic/BigInt details", async () => {
    const insertedIds: string[] = [];
    let batchFailures = 0;
    const fakeDb = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("INSERT INTO public.system_events")) {
        const jsonArg = values[0] as
          { value?: { id?: string; service?: string }[] } | { id?: string; service?: string }[];
        const rows = Array.isArray(jsonArg) ? jsonArg : (jsonArg?.value ?? []);
        if (rows.some((r) => !r.id || !r.service)) {
          batchFailures += 1;
          const pgErr = new Error("invalid input syntax for type uuid") as Error & {
            code: string;
          };
          pgErr.code = "22P02";
          throw pgErr;
        }
        for (const r of rows) insertedIds.push(r.id!);
      }
      return [];
    }) as unknown as SQL;
    (fakeDb as unknown as { json: (v: unknown) => unknown }).json = (v: unknown) => ({ value: v });

    const validEntry = JSON.stringify({
      id: "01960000-0000-7000-8000-000000000099",
      service: "gateway",
      code: "unhandled_error",
      subject: "POST /v1/chat/completions",
      message: "ok",
      detail: {},
      occurrences: 1,
      first_seen_at: "2026-12-22T00:00:00.000Z",
      last_seen_at: "2026-12-22T00:00:00.000Z",
    });
    const queue = ["{corrupt-json", JSON.stringify({ invalid: true }), validEntry];
    const acked: string[] = [];
    const spool: SystemEventSpool = {
      async push(entries) {
        queue.push(...entries);
      },
      async peek(limit) {
        return queue.slice(0, limit);
      },
      async acknowledge(entries) {
        for (const entry of entries) {
          acked.push(entry);
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
        }
      },
      close() {},
    };

    useSystemEventSpool(fakeDb, spool);
    await restoreSystemEvents(fakeDb);
    expect(batchFailures).toBe(2);
    expect(insertedIds).toContain("01960000-0000-7000-8000-000000000099");
    expect(acked).toContain("{corrupt-json");
    expect(acked).toContain(JSON.stringify({ invalid: true }));
    expect(queue).toHaveLength(0);

    const cyclic: Record<string, unknown> = { count: 42n };
    cyclic.self = cyclic;
    expect(() =>
      reportSystemEvent(fakeDb, {
        service: "gateway",
        code: "unhandled_error",
        subject: "cyclic-test",
        detail: cyclic,
      }),
    ).not.toThrow();
    await flushSystemEvents(fakeDb);
    expect(insertedIds.length).toBeGreaterThanOrEqual(2);
  });
});
