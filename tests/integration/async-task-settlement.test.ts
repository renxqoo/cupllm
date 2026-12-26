import { afterAll, beforeAll, expect, test } from "bun:test";
import { fastUuidV7 } from "@gateway/db";
import { runAsyncTasksJob } from "../../apps/worker/src/index.ts";
import {
  createAsyncParityFixture,
  keyring,
  type UpstreamVideoState,
} from "./v6-async-parity-fixture.ts";

const MODEL = "metered-video";
const MARKUP = "cost-plus-video";
const HOLD_ATOMS = 1_200_000_000n;
const PER_SECOND = 300_000_000n;
const PER_TOKEN = 1_000_000n;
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
    expr: "video_seconds * 0.3 + output_tokens * 0.001",
    reserve_expr: "video_seconds * 0.3 + output_tokens * 0.001",
    async_calibrate: true,
  };
  await f.db`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec,
      version, effective_from, source, source_digest
    )
    VALUES (
      ${fastUuidV7()}::uuid, ${modelId}::uuid, 'videos', 'CUSTOMER', 'USD', 'PROVIDER_USAGE',
      '{}'::jsonb, ${{ video_seconds: "60", output_tokens: "4096" }}::jsonb, ${{ formula }}::jsonb,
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
  await f.gateway.deps.snapshotStore.reload();
}, 60_000);

afterAll(async () => {
  await f?.stop();
}, 60_000);

async function createTask(answer: UpstreamVideoState, model = MODEL) {
  const org = await f.seedOrg({ slug: "metered", cashAtoms: 100_000_000_000n });
  const response = await fetch(`${f.gatewayBaseUrl}/v1/videos`, {
    method: "POST",
    headers: { authorization: `Bearer ${org.rawKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, prompt: "x", seconds: 4 }),
  });
  const { id } = (await response.json()) as { id: string };
  expect(response.status).toBe(200);
  await f.gateway.deps.settlementBatcher.drain();
  const taskId = id.slice(5);
  const [task] = await f.db<{ upstream_task_id: string }[]>`
    SELECT upstream_task_id FROM public.async_tasks WHERE id = ${taskId}::uuid
  `;
  f.videoTasks.set(task!.upstream_task_id, answer);
  return { ...org, taskId };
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
