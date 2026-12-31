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
  for (const code of ["42501", "42P01", "08006", "40001", undefined]) {
    test(`EB-13(2) spool survives storage failure ${code ?? "unknown"} and drains after recovery`, async () => {
      let offline = true;
      const stored: unknown[] = [];
      const db = Object.assign(
        async (_sql: TemplateStringsArray, rows: unknown[]) => {
          if (offline) throw Object.assign(new Error("store failed"), { code });
          stored.push(...rows);
        },
        { json: (rows: unknown) => rows },
      ) as unknown as SQL;
      const events = [1, 2].map((id) => ({
        id: `01960000-0000-7000-8000-00000000000${id}`,
        service: "gateway",
        code: "unhandled_error",
        subject: String(id),
        message: null,
        detail: {},
        occurrences: 1,
        first_seen_at: "2026-12-22T00:00:00Z",
        last_seen_at: "2026-12-22T00:00:00Z",
      }));
      const pending = new Set(events.map((event) => JSON.stringify(event)));
      useSystemEventSpool(db, {
        async push(entries) {
          for (const entry of entries) pending.add(entry);
        },
        async peek(limit) {
          return [...pending].slice(0, limit);
        },
        async acknowledge(entries) {
          for (const entry of entries) pending.delete(entry);
        },
        close() {},
      });
      await restoreSystemEvents(db);
      expect(pending.size).toBe(2);
      offline = false;
      await restoreSystemEvents(db);
      expect(stored).toEqual(events);
      expect(pending.size).toBe(0);
    });
  }

  test("symptom EB-13(2): restoreSystemEvents drops poison JSON entries without blocking valid events and reportSystemEvent survives cyclic/BigInt details", async () => {
    const insertedIds: string[] = [];
    const fakeDb = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      if (sql.includes("INSERT INTO public.system_events")) {
        const jsonArg = values[0] as
          { value?: { id?: string; service?: string }[] } | { id?: string; service?: string }[];
        const rows = Array.isArray(jsonArg) ? jsonArg : (jsonArg?.value ?? []);
        if (rows.some((r) => !r.id || !r.service)) {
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

    const validEntry = (id: string) =>
      JSON.stringify({
        id,
        service: "gateway",
        code: "unhandled_error",
        subject: "POST /v1/chat/completions",
        message: "ok",
        detail: {},
        occurrences: 1,
        first_seen_at: "2026-12-22T00:00:00.000Z",
        last_seen_at: "2026-12-22T00:00:00.000Z",
      });
    const ids = ["01960000-0000-7000-8000-000000000099", "01960000-0000-7000-8000-000000000098"];
    const queue: string[] = [];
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
    for (let position = 0; position <= ids.length; position++) {
      insertedIds.length = 0;
      acked.length = 0;
      queue.push(...ids.map(validEntry));
      queue.splice(position, 0, "{corrupt-json", JSON.stringify({ invalid: true }));
      const pending = [...queue];
      await restoreSystemEvents(fakeDb);
      expect(insertedIds).toEqual(ids);
      expect(acked.sort()).toEqual(pending.sort());
      expect(queue).toHaveLength(0);
    }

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
    expect(insertedIds).toHaveLength(ids.length + 1);
  });
});
