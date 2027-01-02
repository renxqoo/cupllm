import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  calibrateAsyncTaskCharge,
  computeSpendWindowKey,
  drainUsageDailyRollups,
  refundUsageCharge,
  settleChargeBatch,
} from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import { runAsyncTasksJob } from "../../apps/worker/src/index.ts";
import { forEachSeed } from "../support/random.ts";
import {
  createAsyncParityFixture,
  keyring,
  type UpstreamVideoState,
} from "./v6-async-parity-fixture.ts";

const MODEL = "metered-video";
const MARKUP = "cost-plus-video";
const PLAIN = "plain-video";
const SUBSIDIZED = "subsidized-video";
const BAD_COST = "bad-cost-video";
const HOLD_ATOMS = 1_200_000_000n;
const PER_SECOND = 300_000_000n;
const PER_TOKEN = 1_000_000n;
const unavailable = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.json({ error: { message: "service unavailable" } }, { status: 503 }),
});
let f: Awaited<ReturnType<typeof createAsyncParityFixture>>;

beforeAll(async () => {
  f = await createAsyncParityFixture();
  const modelId = fastUuidV7();
  await f.db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, allowed_operations, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${MODEL}, ${MODEL}, 'openai', ARRAY['videos'], ARRAY['videos'], 16000, 4096)
  `;
  await f.db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, operations, priority, weight)
    SELECT ${fastUuidV7()}::uuid, ${modelId}::uuid, id, ${MODEL}, ARRAY['videos'], 100, 100
    FROM public.channels WHERE name = 'video-main'
  `;
  const formula = {
    version: 1,
    mode: "expression",
    expr: "video_seconds * 0.3 + output_tokens * 0.001 + (cache_write_tokens - cache_write_12h_tokens) * 0.002 + cache_write_12h_tokens * 0.005",
    reserve_expr: "video_seconds * 0.3 + output_tokens * 0.001 + cache_write_tokens * 0.005",
    async_calibrate: true,
  };
  await f.db`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec,
      version, effective_from, source, source_digest
    )
    VALUES (
      ${fastUuidV7()}::uuid, ${modelId}::uuid, 'videos', 'CUSTOMER', 'USD', 'PROVIDER_USAGE',
      '{}'::jsonb, ${{ video_seconds: "60", output_tokens: "4096", cache_write_tokens: "100", cache_write_12h_tokens: "100" }}::jsonb, ${{ formula }}::jsonb,
      1, '2026-01-01T00:00:00Z'::timestamptz, 'MANUAL', ${"c".repeat(64)}
    )
  `;
  const markupId = fastUuidV7();
  await f.db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, allowed_operations, context_window, max_output_tokens)
    SELECT ${markupId}::uuid, ${MARKUP}, ${MARKUP}, provider_family, capabilities, allowed_operations, context_window, max_output_tokens
    FROM public.models WHERE id = ${modelId}::uuid
  `;
  await f.db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, operations, priority, weight)
    SELECT ${fastUuidV7()}::uuid, ${markupId}::uuid, channel_id, ${MARKUP}, operations, priority, weight
    FROM public.model_routes WHERE model_id = ${modelId}::uuid
  `;
  const markup = {
    version: 1,
    mode: "cost_plus",
    expr: "supplier_cost * 1.2",
    async_calibrate: true,
  };
  await f.db`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec,
      version, effective_from, source, source_digest
    ) VALUES
      (${fastUuidV7()}::uuid, ${markupId}::uuid, 'videos', 'SUPPLIER', 'USD', 'PROVIDER_USAGE',
       ${{ video_seconds: { numerator: "100000000", denominator: "1" } }}::jsonb,
       ${{ video_seconds: "60" }}::jsonb, '{}'::jsonb, 1, '2026-01-01T00:00:00Z', 'MANUAL', ${"a".repeat(64)}),
      (${fastUuidV7()}::uuid, ${markupId}::uuid, 'videos', 'CUSTOMER', 'USD', 'PROVIDER_USAGE',
       '{}'::jsonb, '{}'::jsonb, ${{ formula: markup }}::jsonb, 1, '2026-01-01T00:00:00Z', 'MANUAL', ${"b".repeat(64)})
  `;
  await seedPerSecondVideo("fixed-video", "9", [["video-main", {}]], undefined, "0.4");
  await seedPerSecondVideo(PLAIN, "d", [["video-main", {}]]);
  await seedPerSecondVideo(SUBSIDIZED, "e", [
    ["subsidy-a", {}],
    [
      "subsidy-b",
      {
        enabled: true,
        max_subsidy_per_request_atoms: 900_000_000,
        max_subsidy_per_hour_atoms: 90_000_000_000,
      },
    ],
  ]);
  await seedPerSecondVideo(
    BAD_COST,
    "f",
    [["video-main", {}]],
    "video_seconds * 0.05 - output_tokens * 0.001",
  );
  await f.db`
    UPDATE public.channels SET base_url = ${`http://127.0.0.1:${unavailable.port}`}
    WHERE id = ${f.subsidyChAId}::uuid
  `;
  await f.db`
    INSERT INTO public.pricing_modifiers (
      id, name, layer, kind, stacking, priority, enabled, match,
      multiplier_numerator, multiplier_denominator
    ) VALUES (
      ${fastUuidV7()}::uuid, 'fallback-video-2x', 'PRODUCT', 'MULTIPLIER', 'MULTIPLY', 10, true,
      ${f.db.json({ side: "CUSTOMER", model: SUBSIDIZED, channel_id: f.subsidyChBId })}, 2, 1
    ), (
      ${fastUuidV7()}::uuid, 'priority-video-3x', 'PRODUCT', 'MULTIPLIER', 'MULTIPLY', 10, true,
      ${f.db.json({ side: "CUSTOMER", model: PLAIN, service_tier: "priority" })}, 3, 1
    )
  `;
  await f.gateway.deps.snapshotStore.reload();
}, 60_000);

afterAll(async () => {
  await f?.stop();
  unavailable.stop(true);
}, 60_000);

async function seedPerSecondVideo(
  name: string,
  digest: string,
  routes: readonly (readonly [channel: string, subsidyPolicy: Record<string, unknown>])[],
  supplierExpr?: string,
  customerExpr = "video_seconds * 0.1",
) {
  const modelId = fastUuidV7();
  await f.db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, allowed_operations, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, ${name}, ${name}, 'openai', ARRAY['videos'], ARRAY['videos'], 16000, 4096)
  `;
  for (const [index, [channel, policy]] of routes.entries())
    await f.db`
      INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, operations, priority, weight, fallback_subsidy_policy)
      SELECT ${fastUuidV7()}::uuid, ${modelId}::uuid, id, ${name}, ARRAY['videos'], ${100 - index * 50}, 100, ${f.db.json(policy)}
      FROM public.channels WHERE name = ${channel}
    `;
  const formula = {
    version: 1,
    mode: "expression",
    expr: customerExpr,
    async_calibrate: true,
  };
  await f.db`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec,
      version, effective_from, source, source_digest
    ) VALUES
      (${fastUuidV7()}::uuid, ${modelId}::uuid, 'videos', 'SUPPLIER', 'USD', 'PROVIDER_USAGE',
       ${supplierExpr ? {} : { video_seconds: { numerator: "50000000", denominator: "1" } }}::jsonb,
       ${{ video_seconds: "60" }}::jsonb,
       ${supplierExpr ? { formula: { version: 1, mode: "expression", expr: supplierExpr } } : {}}::jsonb, 1, '2026-01-01T00:00:00Z', 'MANUAL', ${`${digest}1`.repeat(32)}),
      (${fastUuidV7()}::uuid, ${modelId}::uuid, 'videos', 'CUSTOMER', 'USD', 'PROVIDER_USAGE',
       '{}'::jsonb, ${{ video_seconds: "60" }}::jsonb, ${{ formula }}::jsonb, 1, '2026-01-01T00:00:00Z', 'MANUAL', ${`${digest}2`.repeat(32)})
  `;
}

async function createTask(answer: UpstreamVideoState, model = MODEL, options: object = {}) {
  const org = await f.seedOrg({ slug: "metered", cashAtoms: 100_000_000_000n });
  const response = await fetch(`${f.gatewayBaseUrl}/v1/videos`, {
    method: "POST",
    headers: { authorization: `Bearer ${org.rawKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, prompt: "x", seconds: 4, ...options }),
  });
  const { id } = (await response.json()) as { id: string };
  expect(response.status).toBe(200);
  await f.gateway.deps.settlementBatcher.drain();
  const taskId = id.slice(5);
  const [task] = await f.db<{ upstream_task_id: string }[]>`
    SELECT upstream_task_id FROM public.async_tasks WHERE id = ${taskId}::uuid
  `;
  f.videoTasks.set(task!.upstream_task_id, answer);
  const { charge_id: chargeId } = { ...(await chargeOf(taskId)) };
  return { ...org, taskId, chargeId: chargeId! };
}

async function chargeOf(taskId: string) {
  const [task] = await f.db<{ charge_id: string }[]>`
    SELECT charge_id FROM public.async_tasks WHERE id = ${taskId}::uuid
  `;
  return task;
}

async function poll({ taskId, rawKey }: { taskId: string; rawKey: string }) {
  const response = await fetch(`${f.gatewayBaseUrl}/v1/videos/task_${taskId}`, {
    headers: { authorization: `Bearer ${rawKey}` },
  });
  expect(response.status).toBe(200);
}

async function ledger(orgId: string) {
  await drainUsageDailyRollups(f.workerDb);
  const [charges] = await f.db`
    SELECT sum(customer_cost_atoms - refunded_atoms)::text AS net,
      sum(subsidy_atoms)::text AS subsidy, sum(supplier_cost_usd_atoms)::text AS supplier
    FROM public.usage_charges WHERE organization_id = ${orgId}::uuid
  `;
  const [rollup] = await f.db`
    SELECT sum(customer_cost_atoms - refunded_atoms)::text AS net,
      sum(subsidy_atoms)::text AS subsidy, sum(supplier_cost_usd_atoms)::text AS supplier
    FROM public.usage_daily_rollups WHERE organization_id = ${orgId}::uuid
  `;
  return { charges: { ...charges }, rollup: { ...rollup } };
}

async function outcome({ taskId, orgId }: { taskId: string; orgId: string }) {
  const [task] = await f.db`
    SELECT status, failure_category, upstream_billed, refund_eligibility,
      completed_at IS NOT NULL AS completed,
      result_json->'billing_calibration'->>'status' AS calibration
    FROM public.async_tasks WHERE id = ${taskId}::uuid
  `;
  const [paid] = await f.db<{ atoms: string }[]>`
    SELECT (100000000000 - cash_atoms)::text AS atoms
    FROM public.wallets WHERE organization_id = ${orgId}::uuid
  `;
  return { ...task, paid: BigInt(paid!.atoms) };
}

async function settle(answer: UpstreamVideoState, model = MODEL) {
  const viaGateway = await createTask(answer, model);
  const response = await fetch(`${f.gatewayBaseUrl}/v1/videos/task_${viaGateway.taskId}`, {
    headers: { authorization: `Bearer ${viaGateway.rawKey}` },
  });
  expect(response.status).toBe(200);
  const viaWorker = await createTask(answer, model);
  await runAsyncTasksJob(f.workerDb, {
    keyring,
    quotaGuard: f.quotaGuard,
    allowPrivateUpstream: true,
  });
  const results = [await outcome(viaGateway), await outcome(viaWorker)] as const;
  expect(results[0]).toEqual(results[1]);
  return results[0];
}

test.each([
  ["OpenAI token names", { completion_tokens: 500 }, 4n * PER_SECOND + 500n * PER_TOKEN],
  ["native token names", { output_tokens: 200 }, 4n * PER_SECOND + 200n * PER_TOKEN],
  ["seconds inside usage", { video_seconds: 9, output_tokens: 0 }, 9n * PER_SECOND],
  ["no usage at all", undefined, HOLD_ATOMS],
  ["unusable usage", { output_tokens: "many" }, HOLD_ATOMS],
])(
  "symptom: a finished video was charged by who polled it first (%s)",
  async (_name, usage, paid) => {
    const result = await settle({ status: "succeeded", ...(usage ? { usage } : {}) });
    expect(result).toMatchObject({ status: "SUCCEEDED", refund_eligibility: "NOT_APPLICABLE" });
    expect(result.paid).toBe(paid);
    await f.assertConserved();
  },
);

test("property: terminal token aliases and stored duration produce the same debit on either poller", async () => {
  await forEachSeed(8, async (random, seed) => {
    const output = random.int(1, 4096);
    const seconds = seed % 2 === 0 ? random.int(1, 60) : undefined;
    const expected = BigInt(seconds ?? 4) * PER_SECOND + BigInt(output) * PER_TOKEN;
    for (const key of ["completion_tokens", "output_tokens"]) {
      const result = await settle({
        status: "succeeded",
        usage: { [key]: output, ...(seconds === undefined ? {} : { video_seconds: seconds }) },
      });
      expect(result).toMatchObject({ status: "SUCCEEDED", paid: expected });
    }
  });
  await f.assertConserved();
});

test.each([
  [{ status: "failed", error_code: "internal_error" }, "UPSTREAM_SYSTEM", 0n],
  [{ status: "failed", error_code: "content_policy" }, "CONTENT_POLICY", HOLD_ATOMS],
  [{ status: "failed", upstream_billed: true }, "UPSTREAM_BILLED", HOLD_ATOMS],
  [{ status: "failed" }, "UNKNOWN", HOLD_ATOMS],
  [{ status: "cancelled" }, "UNKNOWN", HOLD_ATOMS],
  [{ status: "processing" }, null, HOLD_ATOMS],
])("the gateway and the worker record %j alike", async (answer, category, paid) => {
  const result = await settle(answer);
  expect(result).toMatchObject({
    status: answer.status.toUpperCase(),
    failure_category: category,
    completed: answer.status !== "processing",
  });
  expect(result.paid).toBe(paid);
  await f.assertConserved();
});

test.each([2, 4, 6])(
  "property: cost-plus calibration tracks %i reported seconds on either polling path",
  async (seconds) => {
    const result = await settle({ status: "succeeded", usage: { video_seconds: seconds } }, MARKUP);
    expect(result.paid).toBe(BigInt(seconds) * 120_000_000n);
    await f.assertConserved();
  },
);

test.each([
  [4, 400_000_000n, "400000000"],
  [2, 200_000_000n, "200000000"],
  [6, 800_000_000n, "400000000"],
])(
  "symptom: a subsidized fallback video charged the subsidy back at completion (%i seconds used)",
  async (seconds, paid, subsidy) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      SUBSIDIZED,
    );
    expect((await outcome(task)).paid).toBe(400_000_000n);
    await poll(task);
    expect((await outcome(task)).paid).toBe(paid);
    const supplier = String((BigInt(seconds) * 50_000_000n * 22n) / 10n);
    const expected = { net: String(paid), subsidy, supplier };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  },
);

test.each([
  ["covers the final difference", 300_000_000n, 2, 100_000_000n],
  ["covers part of the final difference", 50_000_000n, 2, 200_000_000n],
  ["precedes an unchanged final price", 300_000_000n, 4, 100_000_000n],
  ["precedes a higher final price", 300_000_000n, 5, 200_000_000n],
])(
  "symptom: a finished video never settled when an earlier refund %s",
  async (_name, refund, seconds, paid) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      PLAIN,
    );
    await refundUsageCharge(f.db, f.quotaGuard, {
      chargeId: task.chargeId,
      amountAtoms: refund,
      reason: "operator goodwill",
      idempotencyKey: `goodwill:${task.taskId}`,
    });
    await poll(task);
    await poll(task);
    const result = await outcome(task);
    expect(result.paid).toBe(paid);
    expect(result).toMatchObject({ calibration: expect.any(String) });
    await f.assertConserved();
  },
);

test("property: prior refunds either side of the final credit preserve subsidy and rollup totals after replay", async () => {
  await forEachSeed(6, async (random, seed) => {
    const seconds = random.int(1, 3);
    const due = BigInt(seconds) * 100_000_000n;
    const offset = BigInt((seed % 3) - 1);
    const refund = 400_000_000n - due + offset;
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      SUBSIDIZED,
    );
    if (seed % 2 === 0) await drainUsageDailyRollups(f.workerDb);
    const request = {
      chargeId: task.chargeId,
      amountAtoms: refund,
      reason: "operator goodwill",
      idempotencyKey: `goodwill:${task.taskId}`,
    };
    await refundUsageCharge(f.db, f.quotaGuard, request);
    await refundUsageCharge(f.db, f.quotaGuard, request);
    expect((await outcome(task)).paid).toBe(400_000_000n - refund);
    await poll(task);
    await poll(task);
    const paid = offset > 0n ? due - offset : due;
    expect((await outcome(task)).paid).toBe(paid);
    const expected = {
      net: String(paid),
      subsidy: String(due),
      supplier: String(BigInt(seconds) * 110_000_000n),
    };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  });
});

test.each([
  ["before", 2],
  ["after", 2],
  ["before", 4],
  ["after", 6],
] as const)(
  "symptom: margins kept the submission-time supplier cost (rolled up %s completion, %i seconds)",
  async (order, seconds) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      PLAIN,
    );
    if (order === "before") await drainUsageDailyRollups(f.workerDb);
    await poll(task);
    const expected = {
      net: String(BigInt(seconds) * 100_000_000n),
      subsidy: "0",
      supplier: String(BigInt(seconds) * 50_000_000n),
    };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  },
);

test.each([
  [100_000_000, "5000000000000000", null],
  [1_000_000_000_000, "200000000", "cost_out_of_range"],
] as const)(
  "an unrecordable video price at %i seconds must not debit the wallet or block terminal calibration",
  async (seconds, supplier, supplierError) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      PLAIN,
    );
    await poll(task);
    await runAsyncTasksJob(f.workerDb, {
      keyring,
      quotaGuard: f.quotaGuard,
      allowPrivateUpstream: true,
    });
    expect((await outcome(task)).paid).toBe(400_000_000n);
    const [review] = await f.db`
      SELECT result_json->'billing_calibration'->>'rc_error' AS customer,
        result_json->'billing_calibration'->>'sc_error' AS supplier
      FROM public.async_tasks WHERE id=${task.taskId}::uuid
    `;
    expect(review).toMatchObject({ customer: "cost_out_of_range", supplier: supplierError });
    const expected = { net: "400000000", subsidy: "0", supplier };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  },
);

test.each([1, 2, 4, 6])(
  "property: supplier formula failure preserves customer recalibration at %i seconds",
  async (seconds) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds, output_tokens: 4_096 } },
      BAD_COST,
    );
    expect((await outcome(task)).paid).toBe(400_000_000n);
    await runAsyncTasksJob(f.workerDb, {
      keyring,
      quotaGuard: f.quotaGuard,
      allowPrivateUpstream: true,
    });
    const paid = BigInt(seconds) * 100_000_000n;
    expect((await outcome(task)).paid).toBe(paid);
    const [review] =
      await f.db`SELECT result_json->'billing_calibration'->>'sc_error' AS code FROM public.async_tasks WHERE id=${task.taskId}::uuid`;
    expect(review?.code).toBe("invalid_formula");
    const expected = { net: String(paid), subsidy: "0", supplier: "200000000" };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  },
);

test.each(["gateway", "worker"])(
  "a later price or channel change must not reprice an in-flight video on the %s",
  async (path) => {
    const task = await createTask({ status: "succeeded", usage: { video_seconds: 2 } }, PLAIN, {
      service_tier: "priority",
    });
    expect((await outcome(task)).paid).toBe(1200000000n);
    try {
      await f.db`UPDATE public.pricing_modifiers SET multiplier_numerator = 8 WHERE name = 'priority-video-3x'`;
      await f.db`UPDATE public.channels SET cost_multiplier_bps = 25000 WHERE name = 'video-main'`;
      await f.gateway.deps.snapshotStore.reload();
      if (path === "gateway") await poll(task);
      else
        await runAsyncTasksJob(f.workerDb, {
          keyring,
          quotaGuard: f.quotaGuard,
          allowPrivateUpstream: true,
        });
      const expected = { net: "600000000", subsidy: "0", supplier: "100000000" };
      expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
      expect((await outcome(task)).paid).toBe(600000000n);
      await f.assertConserved();
    } finally {
      await f.db`UPDATE public.pricing_modifiers SET multiplier_numerator = 3 WHERE name = 'priority-video-3x'`;
      await f.db`UPDATE public.channels SET cost_multiplier_bps = 10000 WHERE name = 'video-main'`;
      await f.gateway.deps.snapshotStore.reload();
    }
  },
);

test.each([1, 2, 4, 6])(
  "property: priority tier keeps its 3x multiplier at %i seconds",
  async (seconds) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      PLAIN,
      {
        service_tier: "priority",
      },
    );
    expect((await outcome(task)).paid).toBe(1_200_000_000n);
    await poll(task);
    expect((await outcome(task)).paid).toBe(BigInt(seconds) * 300_000_000n);
    await f.assertConserved();
  },
);

test.each([
  499_999_999n,
  500_000_000n,
  500_000_001n,
  799_999_999n,
  800_000_000n,
  800_000_001n,
  900_000_000n,
])(
  "property: final charge %s exhausts subscription before grants and grants before cash exactly once",
  async (target) => {
    const org = await f.seedOrg({
      slug: "waterfall",
      subAtoms: 500_000_000n,
      grantAtoms: 300_000_000n,
      cashAtoms: 1_000_000_000n,
      spendLimitAtoms: 50_000_000_000n,
      spendLimitWindow: "LIFETIME",
    });
    const memberId = fastUuidV7();
    await f.db`INSERT INTO public.users (id, email, name) VALUES (${memberId}::uuid, ${`waterfall-${memberId}@example.com`}, 'Member')`;
    await f.db`
    INSERT INTO public.enterprise_member_allocations (organization_id, user_id, currency, allocated_atoms)
    VALUES (${org.orgId}::uuid, ${memberId}::uuid, 'USD', 5000000000)
  `;
    const [model] = await f.db<{ id: string }[]>`
    SELECT id FROM public.models WHERE public_id = ${PLAIN}
  `;
    const settled = await settleChargeBatch(f.db, [
      {
        requestId: fastUuidV7(),
        organizationId: org.orgId,
        apiKeyId: org.keyId,
        memberUserId: memberId,
        modelId: model!.id,
        operation: "videos",
        status: "SETTLED",
        customerCurrency: "USD",
        customerCostAtoms: 400_000_000n,
        spendWindowKey: "LIFETIME",
      },
    ]);
    const chargeId = settled.items[0]!.chargeId!;
    const taskId = fastUuidV7();
    await f.db`
    INSERT INTO public.async_tasks (
      id, request_id, charge_id, organization_id, api_key_id, model_public_id, operation,
      status, refund_eligibility, result_json
    ) VALUES (
      ${taskId}::uuid, ${fastUuidV7()}::uuid, ${chargeId}::uuid, ${org.orgId}::uuid, ${org.keyId}::uuid,
      ${PLAIN}, 'videos', 'SUCCEEDED', 'NOT_APPLICABLE', '{}'::jsonb
    )
  `;
    const balances = async () => {
      const [row] = await f.db`
      SELECT
        (SELECT remaining_atoms::text FROM public.subscriptions WHERE organization_id = ${org.orgId}::uuid) AS subscription,
        (SELECT sum(remaining_atoms)::text FROM public.wallet_grants WHERE organization_id = ${org.orgId}::uuid) AS grants,
        (SELECT cash_atoms::text FROM public.wallets WHERE organization_id = ${org.orgId}::uuid) AS cash,
        (SELECT spent_atoms::text FROM public.enterprise_member_allocations WHERE organization_id = ${org.orgId}::uuid) AS member,
        (SELECT spent_atoms::text FROM public.api_key_spend_buckets WHERE api_key_id = ${org.keyId}::uuid) AS key
    `;
      return { ...row };
    };
    expect(await balances()).toEqual({
      subscription: "100000000",
      grants: "300000000",
      cash: "1000000000",
      member: "400000000",
      key: "400000000",
    });

    const input = { taskId, actualCustomerCostAtoms: target };
    const calibrated = await calibrateAsyncTaskCharge(f.db, f.quotaGuard, input);
    const delta = target - 400_000_000n;
    expect(calibrated).toMatchObject({ status: "SURCHARGED", deltaAtoms: delta });
    expect(await calibrateAsyncTaskCharge(f.db, f.quotaGuard, input)).toMatchObject({
      status: "ALREADY_CALIBRATED",
      adjustmentChargeId: calibrated.adjustmentChargeId,
    });
    const subscription = target < 500_000_000n ? 500_000_000n - target : 0n;
    const cash = target > 800_000_000n ? 1_800_000_000n - target : 1_000_000_000n;
    const grants = 1_800_000_000n - target - subscription - cash;
    expect(await balances()).toEqual({
      subscription: String(subscription),
      grants: String(grants),
      cash: String(cash),
      member: String(target),
      key: String(target),
    });
    const [surcharge] = await f.db`
    SELECT customer_cost_atoms::text AS cost, sub_deducted_atoms::text AS sub,
      grant_deducted_atoms::text AS grants, cash_deducted_atoms::text AS cash, member_user_id
    FROM public.usage_charges WHERE id = ${calibrated.adjustmentChargeId}::uuid
  `;
    expect({ ...surcharge }).toEqual({
      cost: String(delta),
      sub: String(100_000_000n - subscription),
      grants: String(300_000_000n - grants),
      cash: String(1_000_000_000n - cash),
      member_user_id: memberId,
    });
    await f.assertConserved();
  },
);

for (const limited of [true, false])
  test.each([1n, 10_000_000n, 399_999_999n])(
    `property: refund %s and surcharge affect only the original window (limited=${limited})`,
    async (refund) => {
      const org = await f.seedOrg({
        slug: limited ? "window" : "unlimited",
        cashAtoms: 100_000_000_000n,
        spendLimitAtoms: limited ? 50_000_000_000n : null,
        spendLimitWindow: limited ? "DAILY" : null,
      });
      const now = Date.now();
      const yesterday = computeSpendWindowKey("DAILY", now - 86_400_000);
      const today = computeSpendWindowKey("DAILY", now);
      const [model] = await f.db<{ id: string }[]>`
    SELECT id FROM public.models WHERE public_id = ${PLAIN}
  `;
      const charge = (atoms: bigint, spendWindowKey: string | null) => ({
        requestId: fastUuidV7(),
        organizationId: org.orgId,
        apiKeyId: org.keyId,
        modelId: model!.id,
        operation: "videos",
        status: "SETTLED" as const,
        customerCurrency: "USD" as const,
        customerCostAtoms: atoms,
        spendWindowKey,
      });
      const batcher = f.gateway.deps.settlementBatcher;
      const settled = await batcher.submit(charge(400_000_000n, limited ? yesterday : null));
      if (!limited)
        await f.db`UPDATE public.api_keys SET spend_limit_atoms = 50000000000, spend_limit_window = 'DAILY' WHERE id = ${org.keyId}::uuid`;
      expect((await batcher.submit(charge(30_000_000n, today))).status).toBe("COMMITTED");
      const chargeId = settled.chargeId!;
      const spent = async () =>
        Object.fromEntries(
          (
            await f.db<{ window_key: string; spent: string }[]>`
          SELECT window_key, spent_atoms::text AS spent FROM public.api_key_spend_buckets
          WHERE api_key_id = ${org.keyId}::uuid
        `
          ).map((row) => [row.window_key, row.spent]),
        );
      await refundUsageCharge(f.db, f.quotaGuard, {
        chargeId,
        amountAtoms: refund,
        reason: "test",
        idempotencyKey: `window:${chargeId}`,
      });
      expect(await spent()).toEqual({
        ...(limited ? { [yesterday]: String(400_000_000n - refund) } : {}),
        [today]: "30000000",
      });

      const taskId = fastUuidV7();
      await f.db`
    INSERT INTO public.async_tasks (
      id, request_id, charge_id, organization_id, api_key_id, model_public_id, operation,
      status, refund_eligibility, result_json
    ) VALUES (
      ${taskId}::uuid, ${fastUuidV7()}::uuid, ${chargeId}::uuid, ${org.orgId}::uuid, ${org.keyId}::uuid,
      ${PLAIN}, 'videos', 'SUCCEEDED', 'NOT_APPLICABLE', '{}'::jsonb
    )
  `;
      await calibrateAsyncTaskCharge(f.db, f.quotaGuard, {
        taskId,
        actualCustomerCostAtoms: 500_000_000n,
      });
      expect(await spent()).toEqual({
        ...(limited ? { [yesterday]: String(500_000_000n - refund) } : {}),
        [today]: "30000000",
      });
      await f.assertConserved();
    },
  );

test.each([2, 4, 6])(
  "a fixed customer price must not freeze supplier cost for a %i second video",
  async (seconds) => {
    const task = await createTask(
      { status: "succeeded", usage: { video_seconds: seconds } },
      "fixed-video",
    );
    await poll(task);
    await poll(task);
    const expected = {
      net: "400000000",
      subsidy: "0",
      supplier: String(BigInt(seconds) * 50_000_000n),
    };
    expect(await ledger(task.orgId)).toEqual({ charges: expected, rollup: expected });
    await f.assertConserved();
  },
);

test.each([0, 3, 10])(
  "property: async calibration records a 12h subset of %i exactly once across the rollup watermark",
  async (long) => {
    const task = await createTask({
      status: "succeeded",
      usage: { video_seconds: 4, cache_write_tokens: 10, cache_write_12h_tokens: long },
    });
    if (long !== 10) await drainUsageDailyRollups(f.workerDb);
    await poll(task);
    await poll(task);
    const expected = HOLD_ATOMS + BigInt(20 + 3 * long) * 1_000_000n;
    expect((await outcome(task)).paid).toBe(expected);
    await drainUsageDailyRollups(f.workerDb);
    for (const [totals] of [
      await f.db`SELECT sum(cache_write_5m_tokens)::text AS standard,sum(cache_write_12h_tokens)::text AS extended,sum(customer_cost_atoms-refunded_atoms)::text AS net FROM public.usage_charges WHERE organization_id=${task.orgId}`,
      await f.db`SELECT sum(cache_write_5m_tokens)::text AS standard,sum(cache_write_12h_tokens)::text AS extended,sum(customer_cost_atoms-refunded_atoms)::text AS net FROM public.usage_daily_rollups WHERE organization_id=${task.orgId}`,
    ])
      expect(totals).toEqual({
        standard: String(10 - long),
        extended: String(long),
        net: String(expected),
      });
    await f.assertConserved();
  },
);
