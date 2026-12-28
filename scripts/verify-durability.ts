import {
  auditBillingConservation,
  createRedisQuotaGuard,
  drainUsageDailyRollups,
  type QuotaGuard,
} from "@gateway/billing";
import { assertConservationZero, readInterruptedCharge } from "./durability-checks.ts";
import { publicInferencePaths } from "@gateway/contracts";
import { createDbPool, migrateDatabase } from "@gateway/db";
import type { SQL } from "bun";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ENCRYPTION_KEYS,
  KEY_PEPPER,
  seedDurabilityData,
  type SeededOrg,
} from "./durability-seed.ts";

const REDIS_PREFIX = "stg_dur";
const MOCK_CONTROL_TOKEN = "durability-mock-control-token";
const USD_INFLIGHT_COUNT = 8;
const POINTS_INFLIGHT_COUNT = 8;
const TOTAL_INFLIGHT_HOLDS = USD_INFLIGHT_COUNT + POINTS_INFLIGHT_COUNT;

function resolvePgBin(name: string): string {
  const dir = process.env.PG_TOOLS_DIRECTORY?.trim();
  if (dir) return join(dir, name);
  return Bun.which(name) ?? join("/opt/homebrew/opt/postgresql@17/bin", name);
}

function resolveRedisBin(): string {
  const configured = process.env.DURABILITY_REDIS_SERVER?.trim();
  if (configured) return configured;
  return Bun.which("redis-server") ?? "/opt/homebrew/opt/redis/bin/redis-server";
}

function baseChildEnv(): Record<string, string> {
  const env: Record<string, string> = { LC_ALL: "C", LANG: "C" };
  for (const key of ["PATH", "HOME", "TMPDIR"] as const) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

async function findFreePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr !== "object") throw new Error("Failed to allocate port");
  await new Promise<void>((done) => srv.close(() => done()));
  return addr.port;
}

async function runBin(binPath: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn([binPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, LC_ALL: "C", LANG: "C" },
  });
  const [code, out, err] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) {
    throw new Error(`${binPath} ${args.join(" ")} exited ${code}: ${out}\n${err}`);
  }
  return out;
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) return value;
    } catch (error) {
      lastErr = error;
    }
    await Bun.sleep(60);
  }
  const detail = lastErr instanceof Error ? ` (${lastErr.message})` : "";
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${detail}`);
}

async function waitForOkJson(
  url: string,
  timeoutMs = 20_000,
  predicate?: (body: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return waitFor(
    async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (!res.ok) return null;
      const body = (await res.json()) as Record<string, unknown>;
      return predicate && !predicate(body) ? null : body;
    },
    timeoutMs,
    url,
  );
}

function spawnBunProcess(entry: string, env: Record<string, string>): ChildProcess {
  const proc = spawn(process.execPath, ["--no-env-file", resolve(entry)], {
    cwd: process.cwd(),
    env: { ...baseChildEnv(), ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  proc.stderr?.resume();
  return proc;
}

async function stopProcessGracefully(
  proc: ChildProcess | null,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((done) => {
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    proc.kill("SIGTERM");
  });
  if (proc.exitCode === null && proc.signalCode === null) {
    throw new Error(`${label} failed to terminate`);
  }
}

async function killProcessHard(proc: ChildProcess): Promise<NodeJS.Signals | null> {
  if (proc.exitCode !== null || proc.signalCode !== null) return proc.signalCode;
  return new Promise<NodeJS.Signals | null>((done, fail) => {
    const timer = setTimeout(() => fail(new Error("SIGKILL exit timed out")), 5_000);
    proc.once("exit", (_code, signal) => {
      clearTimeout(timer);
      done(signal);
    });
    proc.kill("SIGKILL");
  });
}

async function configureMockScenario(
  mockBaseUrl: string,
  model: string,
  scenario: Record<string, unknown>,
): Promise<void> {
  const res = await fetch(`${mockBaseUrl}/__control/scenarios`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${MOCK_CONTROL_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ model, scenario }),
  });
  if (!res.ok) {
    throw new Error(`Failed to configure mock scenario (${res.status}): ${await res.text()}`);
  }
}

function postChat(
  gatewayBaseUrl: string,
  rawKey: string,
  prompt: string,
  opts: { readonly stream: boolean; readonly maxTokens: number; readonly signal?: AbortSignal },
): Promise<Response> {
  return fetch(`${gatewayBaseUrl}${publicInferencePaths.chat}`, {
    method: "POST",
    headers: { authorization: `Bearer ${rawKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4o",
      stream: opts.stream,
      max_tokens: opts.maxTokens,
      messages: [{ role: "user", content: prompt }],
    }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
}

async function waitForDrainedHolds(
  quotaGuard: QuotaGuard,
  orgIds: readonly string[],
  timeoutMs: number,
  label: string,
): Promise<void> {
  await waitFor(
    async () => {
      const [states, activeOrgs] = await Promise.all([
        Promise.all(orgIds.map((id) => quotaGuard.inspectOrgState(id))),
        quotaGuard.listActiveHoldOrgs(),
      ]);
      if (activeOrgs.length !== 0) return null;
      for (const state of states) {
        if (!state || state.holdsCount !== 0 || state.reservedAtoms !== 0n) return null;
      }
      return true;
    },
    timeoutMs,
    label,
  );
}

function parseMetricValue(metricsText: string, metricName: string): number {
  for (const line of metricsText.split("\n")) {
    if (line.startsWith(`${metricName} `)) {
      const value = Number(line.slice(metricName.length + 1).trim());
      if (Number.isFinite(value)) return value;
    }
  }
  return 0;
}

async function runAntiFreeRidingScenario(input: {
  readonly db: SQL;
  readonly quotaGuard: QuotaGuard;
  readonly mockBaseUrl: string;
  readonly gatewayBaseUrl: string;
  readonly usdOrg: SeededOrg;
}): Promise<{
  readonly waitMs: number;
  readonly receivedBytes: number;
  readonly chargedAtoms: bigint;
  readonly outputTokens: bigint;
}> {
  await configureMockScenario(input.mockBaseUrl, "gpt-4o", {
    output: "Anti free riding streaming verification payload segment with multiple tokens. ",
    headerDelayMs: 31_000,
    repeat: 24,
    streamDurationMs: 4_000,
  });

  const controller = new AbortController();
  const started = performance.now();
  const res = await postChat(
    input.gatewayBaseUrl,
    input.usdOrg.rawKey,
    "Stream tokens for durability anti-free-riding test",
    { stream: true, maxTokens: 512, signal: controller.signal },
  );
  if (res.status !== 200 || !res.body) {
    throw new Error(`Anti-free-riding stream failed to start: HTTP ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const waitMs = Math.round(performance.now() - started);
  if (waitMs < 30_000)
    throw new Error("The slow upstream did not exercise the first content timeout");
  let receivedText = "";
  let receivedBytes = 0;
  let chunks = 0;
  try {
    while (chunks < 2 || receivedBytes < 120 || !receivedText.includes("data:")) {
      const part = await reader.read();
      if (part.done) break;
      receivedBytes += part.value.byteLength;
      receivedText += decoder.decode(part.value, { stream: true });
      chunks += 1;
    }
    controller.abort();
    await reader.cancel().catch(() => undefined);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
  if (receivedBytes === 0 || !receivedText.includes("data:")) {
    throw new Error("Expected non-empty SSE chunks before client abort");
  }

  const charge = await waitFor(
    async () => {
      const [row] = await input.db<
        { status: string; customer_cost_atoms: string; output_tokens: string }[]
      >`
        SELECT status, customer_cost_atoms::text, output_tokens::text
        FROM public.usage_charges
        WHERE organization_id = ${input.usdOrg.orgId}::uuid
        ORDER BY created_at DESC
        LIMIT 1
      `;
      if (!row || row.status !== "SETTLED") return null;
      const cost = BigInt(row.customer_cost_atoms);
      return cost > 0n ? { chargedAtoms: cost, outputTokens: BigInt(row.output_tokens) } : null;
    },
    10_000,
    "anti-free-riding settled usage_charges row",
  );

  await waitForDrainedHolds(
    input.quotaGuard,
    [input.usdOrg.orgId],
    8_000,
    "anti-free-riding hold release",
  );
  return { waitMs, receivedBytes, ...charge };
}

const INTERRUPTED_TEXT = "durability-frame".repeat(4);
const MIN_FRAMES = 5;

async function startInterruptedStream(
  mockBaseUrl: string,
  gatewayBaseUrl: string,
  org: SeededOrg,
): Promise<{ readonly finished: Promise<void>; readonly receivedFrames: () => number }> {
  await configureMockScenario(mockBaseUrl, "gpt-4o", {
    output: INTERRUPTED_TEXT,
    repeat: 200,
    streamDurationMs: 60_000,
  });
  const res = await postChat(gatewayBaseUrl, org.rawKey, "Stream until the gateway is killed", {
    stream: true,
    maxTokens: 4096,
  });
  if (res.status !== 200 || !res.body) {
    throw new Error(`Interrupted stream failed to start: HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let tail = "";
  let frames = 0;
  const receive = async () => {
    const read = await reader.read();
    if (read.done) return false;
    const parts = (tail + decoder.decode(read.value, { stream: true })).split(INTERRUPTED_TEXT);
    frames += parts.length - 1;
    tail = parts.at(-1)!.slice(1 - INTERRUPTED_TEXT.length);
    return true;
  };
  while (frames < MIN_FRAMES) {
    if (!(await receive())) throw new Error("Stream ended before the crash boundary");
  }
  const finished = (async () => {
    while (await receive());
  })().catch(() => undefined);
  return { finished, receivedFrames: () => frames };
}

async function runPostRecoveryRequest(gatewayBaseUrl: string, org: SeededOrg): Promise<number> {
  const res = await postChat(
    gatewayBaseUrl,
    org.rawKey,
    `Post-SIGKILL recovery check for ${org.currency}`,
    { stream: false, maxTokens: 64 },
  );
  if (res.status !== 200) {
    throw new Error(
      `Post-recovery ${org.currency} inference returned HTTP ${res.status}: ${await res.text()}`,
    );
  }
  const payload = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = payload.choices?.[0]?.message?.content ?? "";
  if (!content.includes("Post-SIGKILL recovery verified")) {
    throw new Error(`Unexpected post-recovery response content: ${content}`);
  }
  return res.status;
}

async function main(): Promise<void> {
  const tempDir = await mkdtemp(join(tmpdir(), "stg-v6-durability-"));
  const pgDataDir = join(tempDir, "pgdata");
  const pgUser = "v6_durability_pg";
  const dbName = "stg_v6_durability";

  let pgStarted = false;
  let redisProc: Bun.Subprocess | null = null;
  let mockProc: ChildProcess | null = null;
  let workerProc: ChildProcess | null = null;
  let gw1Proc: ChildProcess | null = null;
  let gw2Proc: ChildProcess | null = null;
  let db: SQL | null = null;
  let quotaGuard: QuotaGuard | null = null;

  try {
    const [pgPort, redisPort, mockPort, workerPort, gw1Port, gw2Port] = await Promise.all([
      findFreePort(),
      findFreePort(),
      findFreePort(),
      findFreePort(),
      findFreePort(),
      findFreePort(),
    ]);

    await runBin(resolvePgBin("initdb"), [
      "-D",
      pgDataDir,
      "-U",
      pgUser,
      "-A",
      "trust",
      "--encoding=UTF8",
      "--no-locale",
    ]);
    await appendFile(
      join(pgDataDir, "postgresql.conf"),
      [
        "",
        "listen_addresses = '127.0.0.1'",
        `unix_socket_directories = '${tempDir}'`,
        "max_connections = 96",
        "shared_buffers = 64MB",
        "fsync = on",
        "full_page_writes = on",
        "synchronous_commit = on",
        "",
      ].join("\n"),
    );
    await runBin(resolvePgBin("pg_ctl"), [
      "-w",
      "-t",
      "15",
      "-D",
      pgDataDir,
      "-l",
      join(tempDir, "postgres.log"),
      "-o",
      `-p ${pgPort}`,
      "start",
    ]);
    pgStarted = true;

    const adminDb = createDbPool(`postgres://${pgUser}@127.0.0.1:${pgPort}/postgres`, "migration");
    try {
      await adminDb.unsafe(`CREATE DATABASE ${dbName}`);
    } finally {
      await adminDb.close({ timeout: 2 });
    }

    const databaseUrl = `postgres://${pgUser}@127.0.0.1:${pgPort}/${dbName}`;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;
    const mockBaseUrl = `http://127.0.0.1:${mockPort}`;
    const workerBaseUrl = `http://127.0.0.1:${workerPort}`;
    const gw1BaseUrl = `http://127.0.0.1:${gw1Port}`;
    const gw2BaseUrl = `http://127.0.0.1:${gw2Port}`;

    const startRedis = () =>
      Bun.spawn(
        [
          resolveRedisBin(),
          "--bind",
          "127.0.0.1",
          "--port",
          String(redisPort),
          "--save",
          "",
          "--appendonly",
          "yes",
          "--appendfsync",
          "always",
          "--dir",
          tempDir,
        ],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, LC_ALL: "C", LANG: "C" } },
      );

    redisProc = startRedis();
    db = createDbPool(databaseUrl, "gateway");
    await migrateDatabase(db);
    quotaGuard = createRedisQuotaGuard(redisUrl, { keyPrefix: REDIS_PREFIX });
    await waitFor(async () => ((await quotaGuard!.ping()) ? true : null), 10_000, "Redis ping");

    const { usdOrg, pointsOrg } = await seedDurabilityData(db, quotaGuard, mockBaseUrl);

    mockProc = spawnBunProcess("apps/mock-providers/src/main.ts", {
      MOCK_HOST: "127.0.0.1",
      MOCK_PORT: String(mockPort),
      MOCK_CONTROL_TOKEN,
    });
    await waitForOkJson(`${mockBaseUrl}/healthz`, 15_000);

    const startWorker = () =>
      spawnBunProcess("apps/worker/src/main.ts", {
        DATABASE_URL: databaseUrl,
        REDIS_URL: redisUrl,
        REDIS_KEY_PREFIX: REDIS_PREFIX,
        ENCRYPTION_KEYS,
        HOST: "127.0.0.1",
        PORT: String(workerPort),
        WORKER_ORPHAN_SWEEP_MS: "500",
        WORKER_RECONCILE_MS: "1000",
        WORKER_ROLLUP_MS: "500",
        WORKER_BILLING_MAINTENANCE_MS: "5000",
        WORKER_CHANNEL_HEALTH_MS: "30000",
        ALLOW_PRIVATE_UPSTREAM: "1",
      });
    workerProc = startWorker();
    await waitForOkJson(`${workerBaseUrl}/readyz`, 15_000, (body) => body.leader === true);

    const gwSharedEnv = {
      DATABASE_URL: databaseUrl,
      REDIS_URL: redisUrl,
      REDIS_KEY_PREFIX: REDIS_PREFIX,
      ENCRYPTION_KEYS,
      KEY_PEPPER,
      HOST: "127.0.0.1",
      HOLD_TTL_MS: "5000",
      HOLD_RENEW_INTERVAL_MS: "60000",
      ADAPTIVE_LOW_FLUSH_MS: "1",
      ADAPTIVE_HIGH_FLUSH_MS: "2",
      ALLOW_PRIVATE_UPSTREAM: "1",
    };

    gw1Proc = spawnBunProcess("apps/gateway/src/main.ts", {
      ...gwSharedEnv,
      PORT: String(gw1Port),
      GATEWAY_INSTANCE_ID: "gw-durability-1",
    });
    await waitForOkJson(`${gw1BaseUrl}/readyz`, 15_000);

    const antiFreeRiding = await runAntiFreeRidingScenario({
      db,
      quotaGuard,
      mockBaseUrl,
      gatewayBaseUrl: gw1BaseUrl,
      usdOrg,
    });

    const interrupted = await startInterruptedStream(mockBaseUrl, gw1BaseUrl, usdOrg);

    await configureMockScenario(mockBaseUrl, "gpt-4o", {
      headerDelayMs: 15_000,
      output: "Slow upstream response interrupted by SIGKILL",
    });

    const inflightRequests = [
      ...Array.from({ length: USD_INFLIGHT_COUNT }, (_, i) =>
        postChat(gw1BaseUrl, usdOrg.rawKey, `USD SIGKILL hold request ${i}`, {
          stream: false,
          maxTokens: 256,
        }),
      ),
      ...Array.from({ length: POINTS_INFLIGHT_COUNT }, (_, i) =>
        postChat(gw1BaseUrl, pointsOrg.rawKey, `POINTS SIGKILL hold request ${i}`, {
          stream: false,
          maxTokens: 256,
        }),
      ),
    ].map((promise) =>
      promise
        .then((res) => res.arrayBuffer())
        .then(() => undefined)
        .catch(() => undefined),
    );

    const activeSnapshot = await waitFor(
      async () => {
        const [usdState, ptsState, activeOrgs] = await Promise.all([
          quotaGuard!.inspectOrgState(usdOrg.orgId),
          quotaGuard!.inspectOrgState(pointsOrg.orgId),
          quotaGuard!.listActiveHoldOrgs(),
        ]);
        if (!usdState || !ptsState) return null;
        const totalHolds = usdState.holdsCount + ptsState.holdsCount;
        if (
          usdState.holdsCount === USD_INFLIGHT_COUNT + 1 &&
          ptsState.holdsCount === POINTS_INFLIGHT_COUNT &&
          totalHolds === TOTAL_INFLIGHT_HOLDS + 1 &&
          usdState.reservedAtoms > 0n &&
          ptsState.reservedAtoms > 0n &&
          activeOrgs.includes(usdOrg.orgId) &&
          activeOrgs.includes(pointsOrg.orgId)
        ) {
          return {
            totalHolds,
            usdReservedAtoms: usdState.reservedAtoms,
            pointsReservedAtoms: ptsState.reservedAtoms,
          };
        }
        return null;
      },
      10_000,
      "17 active Redis holds before SIGKILL",
    );

    const killStartedAt = Date.now();
    const killSignal = await killProcessHard(gw1Proc);
    gw1Proc = null;
    if (killSignal !== "SIGKILL") {
      throw new Error(`Expected gateway-1 to exit with SIGKILL, got ${String(killSignal)}`);
    }
    await Promise.allSettled([...inflightRequests, interrupted.finished]);
    await killProcessHard(workerProc);
    await quotaGuard.close();
    redisProc.kill("SIGKILL");
    await redisProc.exited;
    if (redisProc.signalCode !== "SIGKILL") throw new Error("Redis was not killed");
    redisProc = startRedis();
    quotaGuard = createRedisQuotaGuard(redisUrl, { keyPrefix: REDIS_PREFIX });
    await waitFor(
      async () => ((await quotaGuard!.ping()) ? true : null),
      10_000,
      "Redis restarted from AOF",
    );
    const saved = [];
    for await (const page of quotaGuard.settlementJournal!.scan()) {
      for (const { item } of page)
        if (item.organizationId === usdOrg.orgId && item.errorCode === "gateway_interrupted")
          saved.push(item);
    }
    const recordedOutput = saved[0]?.outputTokens ?? 0n;
    const minRecordedFloor = BigInt(Math.max(1, interrupted.receivedFrames() - 1) * 16);
    if (saved.length !== 1 || recordedOutput <= 0n || recordedOutput < minRecordedFloor) {
      throw new Error(
        `Killed gateway delivered ${interrupted.receivedFrames()} frames (min checkpoint floor ${minRecordedFloor} output tokens) but recorded ${recordedOutput} across ${saved.length} checkpoints`,
      );
    }

    const interruptedId = saved[0]!.requestId;
    await quotaGuard.settlementJournal!.forget([interruptedId]);
    for await (const page of quotaGuard.settlementJournal!.scan()) {
      if (page.some(({ item }) => item.requestId === interruptedId))
        throw new Error("Redis retained the interrupted stream after journal loss");
    }
    workerProc = startWorker();
    await waitForOkJson(`${workerBaseUrl}/readyz`, 15_000, (body) => body.leader === true);
    await waitForDrainedHolds(
      quotaGuard,
      [usdOrg.orgId, pointsOrg.orgId],
      60_000,
      "worker orphan-hold recovery after SIGKILL",
    );
    const recoveryMs = Date.now() - killStartedAt;
    const interruptedAtoms = await readInterruptedCharge(db, usdOrg, recordedOutput);

    const workerOrphanHoldsSwept = await waitFor(
      async () => {
        const metricsText = await (await fetch(`${workerBaseUrl}/metrics`)).text();
        const swept = parseMetricValue(metricsText, "stg_worker_orphan_holds_swept_total");
        return swept >= TOTAL_INFLIGHT_HOLDS ? swept : null;
      },
      5_000,
      `worker to record >= ${TOTAL_INFLIGHT_HOLDS} swept orphan holds`,
    );

    await configureMockScenario(mockBaseUrl, "gpt-4o", {
      output: "Post-SIGKILL recovery verified",
    });
    gw2Proc = spawnBunProcess("apps/gateway/src/main.ts", {
      ...gwSharedEnv,
      PORT: String(gw2Port),
      GATEWAY_INSTANCE_ID: "gw-durability-2",
    });
    await waitForOkJson(`${gw2BaseUrl}/readyz`, 15_000);

    const [usdPostStatus, pointsPostStatus] = await Promise.all([
      runPostRecoveryRequest(gw2BaseUrl, usdOrg),
      runPostRecoveryRequest(gw2BaseUrl, pointsOrg),
    ]);
    await waitForDrainedHolds(
      quotaGuard,
      [usdOrg.orgId, pointsOrg.orgId],
      8_000,
      "post-recovery hold drain",
    );

    await drainUsageDailyRollups(db);
    const conservation = await auditBillingConservation(db, quotaGuard);
    assertConservationZero(conservation);

    const [rollupCheck] = await db<{ drift: string; charges: string }[]>`
      SELECT
        coalesce((SELECT count(*)::bigint FROM public.usage_charges), 0)::text AS charges,
        abs(
          coalesce((SELECT sum(customer_cost_atoms)::bigint FROM public.usage_charges), 0) -
          coalesce((SELECT sum(customer_cost_atoms)::bigint FROM public.usage_daily_rollups), 0)
        )::text AS drift
    `;
    if (BigInt(rollupCheck?.drift ?? "1") !== 0n) {
      throw new Error(`Daily rollup drift detected: ${rollupCheck?.drift ?? "unknown"}`);
    }

    console.log(
      JSON.stringify({
        durability_verified: true,
        pg_durability_settings: { fsync: "on", full_page_writes: "on", synchronous_commit: "on" },
        first_content_wait_ms: antiFreeRiding.waitMs,
        anti_freeriding_received_bytes: antiFreeRiding.receivedBytes,
        anti_freeriding_charged_atoms: antiFreeRiding.chargedAtoms.toString(),
        anti_freeriding_output_tokens: antiFreeRiding.outputTokens.toString(),
        sigkill_inflight_holds: activeSnapshot.totalHolds,
        sigkill_usd_reserved_atoms: activeSnapshot.usdReservedAtoms.toString(),
        sigkill_points_reserved_atoms: activeSnapshot.pointsReservedAtoms.toString(),
        redis_cold_restart: true,
        redis_stream_record_lost: true,
        sigkill_stream_received_frames: interrupted.receivedFrames(),
        sigkill_stream_output_tokens: recordedOutput.toString(),
        sigkill_stream_charged_atoms: interruptedAtoms.toString(),
        worker_orphan_holds_swept: workerOrphanHoldsSwept,
        recovery_ms: recoveryMs,
        post_recovery_orphan_holds: 0,
        post_recovery_reserved_atoms: "0",
        post_recovery_usd_status: usdPostStatus,
        post_recovery_points_status: pointsPostStatus,
        total_settled_charges: Number(rollupCheck?.charges ?? 0),
        rollup_drift_atoms: rollupCheck?.drift ?? "0",
        conservation: {
          ok: conservation.ok,
          i1_cash_drift_atoms: conservation.i1CashDriftAtoms.toString(),
          i2_grant_drift_atoms: conservation.i2GrantDriftAtoms.toString(),
          i3_subscription_drift_atoms: conservation.i3SubscriptionDriftAtoms.toString(),
          i4_charge_drift_atoms: conservation.i4ChargeDriftAtoms.toString(),
          i4_refund_drift_atoms: conservation.i4RefundDriftAtoms.toString(),
          i4_duplicate_request_ids: conservation.i4DuplicateRequestIds,
          i5_bounds_violations: conservation.i5BoundsViolations,
          i6_redis_drift_atoms: conservation.i6RedisDriftAtoms.toString(),
          i6_redis_reserved_atoms: conservation.i6RedisReservedAtoms.toString(),
          i6_redis_holds_count: conservation.i6RedisHoldsCount,
          i6_key_spend_drift_atoms: conservation.i6KeySpendDriftAtoms.toString(),
          violations: conservation.violations,
        },
      }),
    );
  } finally {
    await stopProcessGracefully(gw2Proc, "gateway-2").catch(() => undefined);
    await stopProcessGracefully(gw1Proc, "gateway-1").catch(() => undefined);
    await stopProcessGracefully(workerProc, "worker").catch(() => undefined);
    await stopProcessGracefully(mockProc, "mock-providers").catch(() => undefined);
    await quotaGuard?.close().catch(() => undefined);
    await db?.close({ timeout: 2 }).catch(() => undefined);
    if (redisProc) {
      redisProc.kill();
      await redisProc.exited.catch(() => undefined);
    }
    if (pgStarted) {
      await runBin(resolvePgBin("pg_ctl"), [
        "-w",
        "-t",
        "15",
        "-D",
        pgDataDir,
        "-m",
        "immediate",
        "stop",
      ]).catch(() => undefined);
    }
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

await main();
