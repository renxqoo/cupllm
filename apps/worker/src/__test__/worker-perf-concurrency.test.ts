import { describe, expect, test } from "bun:test";
import { encryptWithKeyring, parseEncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { dispatchPendingAlertWebhooks } from "../alert-webhook-dispatcher.ts";
import { runAsyncTasksJob } from "../async-tasks-job.ts";
import { probeCooledDownKeys } from "../channel-probe-job.ts";
import { runBoundedConcurrent } from "../concurrency.ts";
import { createWorkerLeaderLock } from "../leader-lock.ts";
import { dispatchPendingMailJobs } from "../mail-job-dispatcher.ts";

const TEST_KEYRING = parseEncryptionKeyring(
  "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
);

describe("Worker T9 scalability and concurrency optimizations", () => {
  test("symptom: createWorkerLeaderLock caches leadership for 1.5s hiding immediate lock loss and silent disconnect split-brain", async () => {
    let pgLocksQueries = 0;
    let lockHeld = true;
    let disconnectError = false;
    let releases = 0;
    const queryFn = async (strings: TemplateStringsArray) => {
      const q = strings.join("?").replace(/\s+/g, " ").trim();
      if (q.includes("pg_locks")) {
        pgLocksQueries += 1;
        if (disconnectError) throw new Error("connection terminated");
        return [{ held: lockHeld }];
      }
      if (q.includes("pg_is_in_recovery")) return [{ writable: true }];
      if (q.includes("pg_try_advisory_lock")) return [{ locked: lockHeld && !disconnectError }];
      if (q.includes("pg_advisory_unlock")) return [{ unlocked: true }];
      return [];
    };
    const reservedConn = Object.assign(queryFn, {
      release: () => {
        releases += 1;
      },
    });
    const mockDb = Object.assign(queryFn, {
      reserve: async () => reservedConn,
    }) as unknown as SQL;

    const leaderLock = createWorkerLeaderLock(mockDb, 88421001);

    expect(await leaderLock.ensureLeadership()).toBe(true);
    expect(pgLocksQueries).toBe(0);

    expect(await leaderLock.ensureLeadership()).toBe(true);
    expect(pgLocksQueries).toBe(1);

    lockHeld = false;
    expect(await leaderLock.ensureLeadership()).toBe(false);
    expect(leaderLock.isLeader()).toBe(false);
    expect(pgLocksQueries).toBe(2);

    lockHeld = true;
    expect(await leaderLock.ensureLeadership()).toBe(true);

    disconnectError = true;
    expect(await leaderLock.ensureLeadership()).toBe(false);
    expect(leaderLock.isLeader()).toBe(false);
    expect(releases).toBeGreaterThanOrEqual(2);

    disconnectError = false;
    expect(await leaderLock.ensureLeadership()).toBe(true);
    await leaderLock.releaseLeadership();
    expect(leaderLock.isLeader()).toBe(false);
  });

  test("runAsyncTasksJob skips loadCompiledPricingPlan when all uncalibrated tasks already pin request_pricing_context.pricing", async () => {
    let planTableQueries = 0;
    const mockDb = Object.assign(
      async (strings: TemplateStringsArray) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("WHERE t.status = 'SUCCEEDED'") && q.includes("billing_calibration")) {
          return [
            {
              id: "01960000-0000-7000-8000-000000000991",
              organization_id: "01960000-0000-7000-8000-000000000992",
              channel_id: null,
              channel_key_id: null,
              charge_id: "01960000-0000-7000-8000-000000000993",
              model_public_id: "sora-2",
              operation: "videos",
              result_json: { status: "completed" },
              request_pricing_context: {
                pricing: {
                  customer: null,
                  supplier: null,
                  costMultiplierBps: 10_000,
                  supplierUsdAtomRate: null,
                },
              },
              created_at: "2026-06-01T12:00:00.000000Z",
              cost_multiplier_bps: 10_000,
              routing_policy: {},
            },
          ];
        }
        if (
          q.includes("FROM public.models") ||
          q.includes("FROM public.price_versions") ||
          q.includes("FROM public.pricing_modifiers")
        ) {
          planTableQueries += 1;
        }
        return [];
      },
      { json: (v: unknown) => v, array: (v: unknown) => v },
    ) as unknown as SQL;

    await runAsyncTasksJob(mockDb, { quotaGuard: null });
    expect(planTableQueries).toBe(0);
  });

  test("runBoundedConcurrent enforces concurrency cap across work items", async () => {
    let active = 0;
    let peak = 0;
    const processed: number[] = [];
    const items = Array.from({ length: 20 }, (_, i) => i);
    await runBoundedConcurrent(items, 8, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await Bun.sleep(2);
      processed.push(item);
      active -= 1;
    });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
    expect(processed.toSorted((a, b) => a - b)).toEqual(items);
  });

  test("symptom: runBoundedConcurrent rejects before in-flight lanes settle causing premature shared resource close", async () => {
    let sharedClosed = false;
    let usedAfterClose = false;
    let slowCompleted = false;
    const started: number[] = [];

    try {
      await expect(
        runBoundedConcurrent([0, 1, 2, 3], 2, async (item) => {
          started.push(item);
          if (item === 0) {
            await Bun.sleep(5);
            throw new Error("boom-lane-0");
          }
          await Bun.sleep(40);
          if (sharedClosed) usedAfterClose = true;
          slowCompleted = true;
        }),
      ).rejects.toThrow("boom-lane-0");
    } finally {
      sharedClosed = true;
    }

    expect(slowCompleted).toBe(true);
    expect(usedAfterClose).toBe(false);
    expect(started.toSorted((a, b) => a - b)).toEqual([0, 1]);
  });

  test("symptom: single-item error in async-tasks, channel-probe, webhooks, or mail jobs aborts sibling items and skips invalidateConfig", async () => {
    const chId = "01960000-0000-7000-8000-00000000a101";
    const kBad = "01960000-0000-7000-8000-00000000a102";
    const kGood = "01960000-0000-7000-8000-00000000a103";
    const tBad = "01960000-0000-7000-8000-00000000a104";
    const tGood = "01960000-0000-7000-8000-00000000a105";
    const touchedTasks: string[] = [];
    let timeoutStageRan = false;
    const asyncDb = Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("FROM public.async_tasks t JOIN public.channels")) {
          return [
            {
              id: tBad,
              operation: "videos",
              status: "QUEUED",
              channel_id: chId,
              channel_key_id: kBad,
              upstream_task_id: "vid-bad",
              provider_preset: "openai",
              base_url: "https://api.openai.com/v1",
              routing_policy: {},
              encrypted_secret: "corrupt-cipher",
            },
            {
              id: tGood,
              operation: "videos",
              status: "QUEUED",
              channel_id: chId,
              channel_key_id: kGood,
              upstream_task_id: "vid-good",
              provider_preset: "openai",
              base_url: "https://api.openai.com/v1",
              routing_policy: {},
              encrypted_secret: encryptWithKeyring(
                "sk-good",
                TEST_KEYRING,
                `channel_key:${chId}:${kGood}`,
              ),
            },
          ];
        }
        if (q.includes("UPDATE public.async_tasks SET updated_at = now() WHERE id =")) {
          const id = String(params[0]);
          if (id === tBad) throw new Error("db_touch_failed");
          touchedTasks.push(id);
          return [];
        }
        if (q.includes("SET status = 'FAILED', failure_category = 'TIMEOUT'")) {
          timeoutStageRan = true;
          return [];
        }
        return [];
      },
      { json: (v: unknown) => v, array: (v: unknown) => v },
    ) as unknown as SQL;

    const asyncSummary = await runAsyncTasksJob(asyncDb, {
      quotaGuard: null,
      keyring: TEST_KEYRING,
      pollTimeoutMs: 500,
    });
    expect(timeoutStageRan).toBe(true);
    expect(touchedTasks).toContain(tGood);
    expect(asyncSummary.tasksTimedOut).toBe(0);

    const invalidatedReasons: string[] = [];
    const probeDb = Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("FROM public.channel_keys k JOIN public.channels c")) {
          return [
            {
              key_id: kBad,
              channel_id: chId,
              encrypted_secret: "",
              cooldown_until: "2026-01-01T00:00:00.000000Z",
              consecutive_failures: 1,
              provider_preset: "openai",
              base_url: "https://api.openai.com/v1",
              routing_policy: {},
            },
            {
              key_id: kGood,
              channel_id: chId,
              encrypted_secret: "",
              cooldown_until: "2026-01-01T00:00:00.000000Z",
              consecutive_failures: 1,
              provider_preset: "openai",
              base_url: "https://api.openai.com/v1",
              routing_policy: {},
            },
          ];
        }
        if (q.includes("UPDATE public.channel_keys SET cooldown_until = NULL")) {
          const id = String(params[0]);
          if (id === kBad) throw new Error("single_key_update_error");
          return [{ id }];
        }
        return [];
      },
      { json: (v: unknown) => v, array: (v: unknown) => v },
    ) as unknown as SQL;

    const probeRes = await probeCooledDownKeys(probeDb, {
      keyring: null,
      quotaGuard: null,
      invalidateConfig: async (reason) => {
        invalidatedReasons.push(reason);
      },
    });
    expect(probeRes.keysRecovered).toBe(1);
    expect(invalidatedReasons).toEqual(["channel_keys_recovered"]);

    const wBad = "01960000-0000-7000-8000-00000000a201";
    const wGood = "01960000-0000-7000-8000-00000000a202";
    const webhookDb = Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("UPDATE public.alert_deliveries")) {
          if (params.includes(wBad)) throw new Error("webhook_db_update_error");
          return [];
        }
        return [];
      },
      {
        begin: async (_iso: string, cb: (tx: SQL) => Promise<unknown>) =>
          cb((async () => [
            {
              id: wBad,
              rule_id: chId,
              organization_id: chId,
              webhook_url: null,
              payload: {},
              attempts: 0,
            },
            {
              id: wGood,
              rule_id: chId,
              organization_id: chId,
              webhook_url: null,
              payload: {},
              attempts: 0,
            },
          ]) as unknown as SQL),
      },
    ) as unknown as SQL;

    const whRes = await dispatchPendingAlertWebhooks(webhookDb, {
      nowMs: Date.now(),
      nowIso: new Date().toISOString(),
      maxAttempts: 5,
      allowPrivateWebhooks: true,
      privateWebhookCidrs: [],
      signingSecret: "sec",
      webhookTimeoutMs: 500,
    });
    expect(whRes.webhooksRetried).toBe(1);

    const mBad = "01960000-0000-7000-8000-00000000a301";
    const mGood = "01960000-0000-7000-8000-00000000a302";
    const mailDb = Object.assign(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.includes("UPDATE public.mail_jobs")) {
          if (params.includes(mBad)) throw new Error("mail_db_update_error");
          return [];
        }
        return [];
      },
      {
        begin: async (_iso: string, cb: (tx: SQL) => Promise<unknown>) =>
          cb((async () => [
            {
              id: mBad,
              recipient_email: "bad@example.com",
              template: "EMAIL_VERIFY",
              subject: "s1",
              payload: {},
              attempts: 0,
            },
            {
              id: mGood,
              recipient_email: "good@example.com",
              template: "EMAIL_VERIFY",
              subject: "s2",
              payload: {},
              attempts: 0,
            },
          ]) as unknown as SQL),
      },
    ) as unknown as SQL;

    const mailRes = await dispatchPendingMailJobs(mailDb, {
      nowMs: Date.now(),
      nowIso: new Date().toISOString(),
      maxAttempts: 5,
      mailSender: async () => undefined,
    });
    expect(mailRes.mailJobsSent).toBe(1);
  });
});
