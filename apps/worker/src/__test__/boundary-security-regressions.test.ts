import { describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import type { SQL } from "bun";
import { runBillingMaintenance } from "../billing-maintenance-job.ts";
import { createWorkerHttpHandler } from "../http-server.ts";
import type { WorkerRunner } from "../runner.ts";
import { sendViaSmtp } from "../smtp-client.ts";

describe("worker boundary and exception security regressions", () => {
  test("symptom EB-07: sendViaSmtp enforces smtp_starttls_required on non-loopback hosts even without SMTP credentials", async () => {
    const server = createServer((socket) => {
      let buf = "";
      socket.write("220 plain-smtp ready\r\n");
      socket.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let idx = buf.indexOf("\r\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (line.startsWith("EHLO ")) {
            socket.write("250-plain-smtp\r\n250 SIZE 10240000\r\n");
          }
          idx = buf.indexOf("\r\n");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind plain SMTP server");

    try {
      await expect(
        sendViaSmtp(
          {
            enabled: true,
            host: "0.0.0.0",
            port: addr.port,
            user: null,
            pass: null,
            from: "noreply@example.test",
            secure: false,
          },
          {
            id: "mail-eb07",
            from: "noreply@example.test",
            to: "victim@example.test",
            subject: "Reset",
            text: "Reset token body",
            template: "PASSWORD_RESET",
            payload: {},
          },
        ),
      ).rejects.toThrow("smtp_starttls_required");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("symptom AG-02: worker HTTP handler applies API security headers and omits raw database error details from /readyz", async () => {
    const failingDb = (async () => {
      throw new Error("FATAL: password authentication failed for user secret_db_user");
    }) as unknown as SQL;
    const runner = {
      status: () => ({ leader: false, startedAt: "2026-12-24T00:00:00.000Z", jobs: {} }),
      metrics: () => "worker_up 1\n",
    } as unknown as WorkerRunner;

    const handler = createWorkerHttpHandler({ db: failingDb, quotaGuard: null, runner });

    const liveRes = await handler(new Request("http://worker.local/livez"));
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("cache-control")).toBe("no-store");
    expect(liveRes.headers.get("x-content-type-options")).toBe("nosniff");

    const readyRes = await handler(new Request("http://worker.local/readyz"));
    expect(readyRes.status).toBe(503);
    expect(readyRes.headers.get("cache-control")).toBe("no-store");
    const readyText = await readyRes.text();
    expect(readyText).not.toContain("secret_db_user");
    expect(readyText).not.toContain("password authentication failed");
    const parsed = JSON.parse(readyText) as { db: Record<string, unknown> };
    expect(parsed.db.ok).toBe(false);
    expect("error" in parsed.db).toBe(false);
  });

  test("symptom: runBillingMaintenance isolates a failing subscription row so sibling subscriptions and partition maintenance still complete", async () => {
    let subCalls = 0;
    const badSubId = "01960000-0000-7000-8000-000000000701";
    const goodSubId = "01960000-0000-7000-8000-000000000702";
    const org1 = "01960000-0000-7000-8000-000000000801";
    const org2 = "01960000-0000-7000-8000-000000000802";
    let expiredGood = false;

    const makeMockDb = () => {
      const fn = async (strings: TemplateStringsArray, ...vals: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("FROM public.wallets w")) {
          return [
            {
              organization_id: org2,
              currency: "USD",
              cash_atoms: "0",
              grant_atoms: "0",
              sub_atoms: "0",
              balance_version: "2",
              hydrated_as_of_ms: String(Date.now()),
              frozen_debt: false,
              has_pending: false,
              next_expiry_ms: "0",
            },
          ];
        }
        if (q.includes("FROM public.wallet_grants") && q.includes("expires_at")) return [];
        if (q.includes("FROM public.subscriptions") && q.includes("period_end <=")) {
          subCalls += 1;
          if (subCalls > 1) return [];
          return [
            { id: badSubId, organization_id: org1, period_end: "2026-12-01T00:00:00.000000Z" },
            { id: goodSubId, organization_id: org2, period_end: "2026-12-01T00:00:00.000000Z" },
          ];
        }
        if (q.includes("FROM public.subscriptions") && q.includes("next_allowance_reset_at")) {
          return [];
        }
        if (q.includes("FROM public.wallets")) {
          const flatVals = vals.flat().map(String);
          if (flatVals.includes(org1)) {
            throw new Error("corrupt_wallet_row");
          }
          return [
            {
              organization_id: org2,
              currency: "USD",
              cash_atoms: "0",
              balance_version: "1",
              frozen_debt: false,
            },
          ];
        }
        if (q.includes("FROM public.subscriptions") && q.includes("FOR UPDATE")) {
          return [
            {
              id: goodSubId,
              organization_id: org2,
              status: "ACTIVE",
              remaining_atoms: "100",
            },
          ];
        }
        if (q.includes("UPDATE public.wallets")) {
          return [{ balance_version: "2" }];
        }
        if (q.includes("INSERT INTO public.wallet_transactions")) {
          return [{ id: "01960000-0000-7000-8000-000000000901" }];
        }
        if (q.includes("UPDATE public.subscriptions")) {
          expiredGood = true;
          return [];
        }
        if (q.includes("AS current_month")) return [{ current_month: "2026-12" }];
        if (q.includes("AS parent_name")) {
          return [
            { parent_name: "usage_charges", child_name: "usage_charges_202612" },
            { parent_name: "inference_request_logs", child_name: "inference_request_logs_202612" },
          ];
        }
        return [];
      };
      return Object.assign(fn, {
        begin: async (_iso: unknown, cb?: (tx: SQL) => Promise<unknown>) => {
          const callback = (typeof _iso === "function" ? _iso : cb) as (
            tx: SQL,
          ) => Promise<unknown>;
          return callback(makeMockDb() as unknown as SQL);
        },
        array: (v: unknown) => v,
        json: (v: unknown) => v,
        unsafe: async () => [],
      }) as unknown as SQL;
    };

    const summary = await runBillingMaintenance(makeMockDb(), null, { partitionRunwayMonths: 1 });
    expect(expiredGood).toBe(true);
    expect(summary.expiredSubscriptions).toBe(1);
    expect(summary.ensuredMonths.length).toBeGreaterThanOrEqual(1);
  });
});
