import { createRedisQuotaGuard, type QuotaGuard } from "@gateway/billing";
import type { SQL } from "bun";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import {
  BENCH_ENCRYPTION_KEYS,
  BENCH_KEY_PEPPER,
  cleanupTempDir,
  countUsageCharges,
  createBenchStorage,
  samplePostgresIo,
  measuredPostgresIo,
  findFreePort,
  fixedBenchOrganizationId,
  getCurrentWalLsn,
  sampleGatewayPhases,
  measuredGatewayPhases,
  measureWalBytes,
  percentileMsFromUs,
  seedBenchCatalogAndTenants,
  spawnBunScript,
  startIsolatedPg17,
  startIsolatedRedis,
  stopProcesses,
  verifyConservationStrict,
  waitForDrainedHolds,
  waitForJson,
  type BenchTenant,
  type IsolatedPgCluster,
} from "./bench-prod-runtime.ts";
import { readSettlementStream, settlementFixture } from "./bench-settlement-stream.ts";

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    concurrency: { type: "string", default: "128" },
    duration: { type: "string", default: "40000" },
    warmup: { type: "string", default: "4000" },
    rounds: { type: "string", default: "3" },
    nodes: { type: "string", default: "1" },
    mode: { type: "string", default: "all" },
    "stream-clients": { type: "string" },
    control: { type: "string" },
    "hold-ms": { type: "string" },
    "input-tokens": { type: "string" },
    strict: { type: "boolean", default: false },
    burst: { type: "boolean", default: false },
    "separate-finish": { type: "boolean", default: false },
    "interval-ms": { type: "string" },
    "cooldown-ms": { type: "string" },
  },
});
if (values.control !== undefined && !positionals.includes(values.control))
  throw new Error("Expected --control to match a supplied Gateway bundle");
if (!["all", "json", "stream", "mixed"].includes(values.mode))
  throw new Error("Expected --mode=all, json, stream or mixed");

if (values["separate-finish"] && values.mode === "json")
  throw new RangeError("--separate-finish requires stream traffic");
const [concurrency, duration, warmup, rounds, nodes] = [
  Number(values.concurrency),
  Number(values.duration),
  Number(values.warmup),
  Number(values.rounds),
  Number(values.nodes),
] as const;
if (
  ![concurrency, duration, warmup, rounds, nodes].every((n) => Number.isSafeInteger(n) && n > 0) ||
  !positionals.length
)
  throw new Error(
    "Expected positive concurrency, duration and warmup in ms, rounds, nodes, and at least one Gateway ESM path",
  );

const { inputTokens, intervalMs, prompt } = settlementFixture(
  values["input-tokens"],
  values["interval-ms"],
);
const holdMs = Number(values["hold-ms"] ?? 0);
if (
  values["hold-ms"] !== undefined &&
  (values.mode !== "stream" || !Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > 30_000)
)
  throw new RangeError("--hold-ms requires --mode=stream and 1–30000 ms");
if (values.burst && !holdMs) throw new RangeError("--burst requires --hold-ms");
const httpSlots = Number(process.env.BUN_CONFIG_MAX_HTTP_REQUESTS ?? 256);
if (holdMs && (!Number.isSafeInteger(httpSlots) || httpSlots <= concurrency))
  throw new RangeError("BUN_CONFIG_MAX_HTTP_REQUESTS must be at least " + (concurrency + 1));
const cooldownMs = Number(values["cooldown-ms"] ?? 0);
if (
  values["cooldown-ms"] !== undefined &&
  (!holdMs || !Number.isSafeInteger(cooldownMs) || cooldownMs < 0)
)
  throw new RangeError("--cooldown-ms requires --hold-ms and a nonnegative integer");
const mixedClients = Number(values["stream-clients"] ?? Math.floor(concurrency / 2));
const modes = values.mode === "all" ? ["json", "stream", "mixed"] : [values.mode];
if (
  modes.includes("mixed") &&
  (!Number.isSafeInteger(mixedClients) || mixedClients < 1 || mixedClients >= concurrency)
)
  throw new Error("Mixed traffic requires at least one client of each type");
if (!modes.includes("mixed") && values["stream-clients"] !== undefined)
  throw new Error("--stream-clients requires --mode=mixed or all");

if (
  values.strict &&
  (values.control ||
    values.mode !== "stream" ||
    inputTokens !== 12 ||
    (holdMs
      ? concurrency !== 10000 || holdMs < 6500 || ![4, 40].includes(intervalMs)
      : concurrency !== 32 || intervalMs !== 4 || duration < 10000))
)
  throw new Error(
    "--strict requires 32 short streams for at least 10s or 10000 held streams for at least 6500ms at 4 or 40ms",
  );

function requestBody(stream: boolean) {
  return JSON.stringify({
    model: "gpt-4o",
    max_tokens: 32,
    messages: [{ role: "user", content: prompt }],
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  });
}

function distribution(times: readonly number[]) {
  const sorted = Uint32Array.from(times).sort();
  return {
    samples: sorted.length,
    p50: percentileMsFromUs(sorted, 0.5),
    p99: percentileMsFromUs(sorted, 0.99),
    p999: percentileMsFromUs(sorted, 0.999),
    max: percentileMsFromUs(sorted, 1),
  };
}

function latency(times: readonly number[], elapsedMs: number) {
  const { samples, ...percentiles } = distribution(times);
  return { completed: samples, rps: Math.round((samples * 1000) / elapsedMs), ...percentiles };
}

type Samples = {
  json: number[];
  stream: number[];
  firstToken: number[];
  interval: number[];
  lastToDone: number[];
  doneToEof: number[];
};

function summarize(samples: Samples, elapsedMs: number) {
  return {
    elapsedMs: Math.round(elapsedMs),
    json: latency(samples.json, elapsedMs),
    stream: {
      ...latency(samples.stream, elapsedMs),
      firstToken: distribution(samples.firstToken),
      interval: distribution(samples.interval),
      middleInterval: distribution(samples.interval.filter((_, i) => i % 7 > 0 && i % 7 < 6)),
      lastInterval: distribution(samples.interval.filter((_, i) => i % 7 === 6)),
      lastToDone: distribution(samples.lastToDone),
      doneToEof: distribution(samples.doneToEof),
    },
  };
}

async function activeStreams(urls: readonly string[]) {
  return Promise.all(
    urls.map(async (url) => {
      const response = await fetch(new URL("/metrics", url), { signal: AbortSignal.timeout(5000) });
      const match = /^stg_gateway_active_streams (\d+)$/m.exec(await response.text());
      if (!response.ok || !match) throw new Error("Missing active stream gauge");
      return Number(match[1]);
    }),
  );
}

const WINDOW_MS = 5000;
async function load(
  urls: readonly string[],
  tenants: readonly BenchTenant[],
  receipts: Map<string, BenchTenant>,
  streamClients: number,
  ms: number,
  barrierUrl?: string,
) {
  const bodies = { json: requestBody(false), stream: requestBody(true) };
  const samples: Samples[] = Array.from({ length: Math.max(1, Math.ceil(ms / WINDOW_MS)) }, () => ({
    json: [],
    stream: [],
    firstToken: [],
    interval: [],
    lastToDone: [],
    doneToEof: [],
  }));
  const control = async (action: string) => {
    const response = await fetch(barrierUrl + "/bench/" + action, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 204) throw new Error("Stream barrier failed: " + action);
  };
  if (barrierUrl) await control("hold");
  const postRelease: number[] = [];
  const resumed: number[] = [];
  let releaseAt = 0;
  const start = performance.now();
  const runSlot = async (i: number, ready: () => void) => {
    const stream = i < streamClients;
    const type = stream ? "stream" : "json";
    const body = bodies[type];
    const tenant = tenants[i % tenants.length]!;
    const url = urls[tenant.index % urls.length]!;
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer " + tenant.rawKey,
    };
    do {
      const begin = performance.now();
      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(barrierUrl ? 60000 : 30_000),
      });
      if (response.status !== 200)
        throw new Error("HTTP " + response.status + " " + (await response.text()).slice(0, 300));
      if (!stream) ready();
      const result = stream
        ? await readSettlementStream(response.body, begin, undefined, ready)
        : await response.text();
      const end = performance.now();
      const id = response.headers.get("x-request-id");
      if (!id || receipts.has(id)) throw new Error("Missing or duplicate response request ID");
      receipts.set(id, tenant);
      const window = samples[Math.min(samples.length - 1, Math.floor((end - start) / WINDOW_MS))]!;
      if (typeof result === "string") {
        if (JSON.parse(result).choices[0]?.message?.content !== "ok")
          throw new Error("Incomplete answer");
      } else {
        window.firstToken.push(result.firstTokenUs);
        window.interval.push(...result.intervalsUs);
        window.lastToDone.push(result.lastToDoneUs);
        window.doneToEof.push(result.doneToEofUs);
        if (barrierUrl) {
          const resumeUs =
            Math.round((begin - releaseAt) * 1000) + result.firstTokenUs + result.intervalsUs[0]!;
          if (!releaseAt || resumeUs < -1) throw new Error("Content before release");
          resumed.push(Math.max(0, resumeUs));
          postRelease.push(...result.intervalsUs.slice(1));
        }
      }
      window[type].push(Math.round((end - begin) * 1000));
    } while (!barrierUrl && performance.now() - start < ms);
  };
  const slots: Promise<void>[] = [];
  const admitted: Promise<void>[] = [];
  let failure: unknown;
  let held: { perNode: number[]; holdMs: number; rampMs: number } | undefined;
  try {
    for (let i = 0; i < concurrency; i++) {
      const ready = Promise.withResolvers<void>();
      admitted.push(ready.promise);
      slots.push(
        runSlot(i, ready.resolve).catch((error: unknown) => {
          failure ??= error ?? new Error("Load failed");
          ready.resolve();
        }),
      );
      if ((barrierUrl || concurrency > 128) && (admitted.length === 64 || i + 1 === concurrency)) {
        await Promise.all(admitted);
        if (failure) throw failure;
        admitted.length = 0;
      }
    }
    if (barrierUrl) {
      const rampMs = Math.round(performance.now() - start);
      const perNode = await activeStreams(urls);
      if (perNode.reduce((sum, n) => sum + n, 0) !== concurrency)
        throw new Error("Active streams below target: " + perNode);
      await Bun.sleep(holdMs);
      const after = await activeStreams(urls);
      if (!perNode.every((n, i) => after[i] === n))
        throw new Error("Stream count changed during hold: " + after);
      held = { perNode, rampMs, holdMs };
    }
  } finally {
    try {
      if (barrierUrl) {
        releaseAt = performance.now();
        await control("release");
      }
    } finally {
      await Promise.all(slots);
    }
  }
  if (failure) throw failure;
  const elapsedMs = performance.now() - start;
  const all = {
    json: samples.flatMap((s) => s.json),
    stream: samples.flatMap((s) => s.stream),
    firstToken: samples.flatMap((s) => s.firstToken),
    interval: samples.flatMap((s) => s.interval),
    lastToDone: samples.flatMap((s) => s.lastToDone),
    doneToEof: samples.flatMap((s) => s.doneToEof),
  };
  return {
    held: held && {
      ...held,
      releaseToSecond: distribution(resumed),
      postReleaseInterval: distribution(postRelease),
    },
    ...latency(all.json.concat(all.stream), elapsedMs),
    ...summarize(all, elapsedMs),
    windows: samples.map((s, i) => {
      const span = i + 1 === samples.length ? elapsedMs - i * WINDOW_MS : WINDOW_MS;
      return summarize(s, span);
    }),
  };
}

async function verifyReceipts(db: SQL, receipts: Map<string, BenchTenant>) {
  let cursor: string | undefined;
  const pageSize = 8192;
  do {
    const where = cursor ? db`WHERE request_id > ${cursor}::uuid` : db``;
    const rows = await db<{ request_id: string; organization_id: string; api_key_id: string }[]>`
      SELECT request_id, organization_id, api_key_id FROM public.usage_charges
      ${where} ORDER BY request_id LIMIT ${pageSize}
    `;
    for (const row of rows) {
      const tenant = receipts.get(row.request_id);
      if (!tenant || tenant.orgId !== row.organization_id || tenant.keyId !== row.api_key_id)
        throw new Error("Unexpected charge identity for " + row.request_id);
      receipts.delete(row.request_id);
      cursor = row.request_id;
    }
    if (rows.length < pageSize) break;
  } while (receipts.size);
  if (receipts.size) throw new Error("Missing charges for " + receipts.size + " responses");
}

async function counters(db: SQL, redis: Bun.RedisClient) {
  const io = await samplePostgresIo(db);
  const info = String(await redis.send("INFO", ["persistence"]));
  const counter = (name: string) => {
    const value = info.match(new RegExp("^" + name + ":([0-9]+)", "m"))?.[1];
    if (value === undefined) throw new Error("Missing Redis counter " + name);
    return Number(value);
  };
  return {
    ...io,
    rewrites: counter("aof_rewrites"),
    delayed: counter("aof_delayed_fsync"),
  };
}

async function drained(
  db: SQL,
  guard: QuotaGuard,
  tenants: readonly BenchTenant[],
  expectedCharges: number,
) {
  await waitForDrainedHolds(
    guard,
    tenants.map((t) => t.orgId),
  );
  const until = Date.now() + 15000;
  let stable = 0;
  do {
    const [row] = await db`SELECT EXISTS (SELECT FROM public.pending_settlements) AS pending`;
    let clean =
      !row.pending &&
      (await countUsageCharges(db)) >= expectedCharges &&
      (await guard.listActiveHoldOrgs()).length === 0;
    if (clean) {
      for await (const page of guard.settlementJournal!.scan()) {
        if (page.length) {
          clean = false;
          break;
        }
      }
    }
    if (clean) {
      stable += 1;
      if (stable >= 2) return;
      await Bun.sleep(20);
      continue;
    }
    stable = 0;
    await Bun.sleep(10);
  } while (Date.now() < until);
  throw new Error("Uncollected journal after traffic drained");
}

async function measure(
  pg: IsolatedPgCluster,
  tempDir: string,
  target: string,
  mode: string,
  round: number,
) {
  const streamClients = mode === "json" ? 0 : mode === "stream" ? concurrency : mixedClients;
  const name = "settlement_bench";
  const match = target.match(/@([0-9]{10})$/);
  const entry = match ? target.slice(0, -match[0].length) : target;
  const { db, url } = await pg.createDatabase(name, match ? Number(match[1]) : undefined);
  const redis = await startIsolatedRedis(tempDir, true).catch(async (error: unknown) => {
    await db.close({ timeout: 2 });
    throw error;
  });
  const prefix = "stg_settlement";
  const guard = createRedisQuotaGuard(redis.url, { keyPrefix: prefix });
  const monitor = new Bun.RedisClient(redis.url);
  const procs: ChildProcess[] = [];
  try {
    await db`CREATE EXTENSION pg_stat_statements`;
    const port = await findFreePort();
    procs.push(
      spawnBunScript(
        "scripts/bench-prod-mock.ts",
        [
          "--port=" + port,
          "--mixed",
          "--input-tokens=" + inputTokens,
          "--interval-ms=" + intervalMs,
          ...(values.burst ? ["--burst"] : []),
          ...(values["separate-finish"] ? ["--separate-finish"] : []),
        ],
        {},
      ),
    );
    const upstreamBaseUrl = "http://127.0.0.1:" + port;
    await waitForJson(upstreamBaseUrl + "/healthz");
    const { tenants } = await seedBenchCatalogAndTenants({
      db,
      quotaGuard: guard,
      upstreamBaseUrl,
      orgCount: Math.max(32, nodes * 8),
      organizationId: fixedBenchOrganizationId,
      dailySpendLimitAtoms: null,
      orgMaxConcurrency: 4096,
      contextWindow: Math.max(128000, inputTokens + 16384),
    });
    const host = holdMs && process.platform === "darwin" ? "::1" : "127.0.0.1";
    const origin = host === "::1" ? "http://[::1]:" : "http://127.0.0.1:";
    const gatewayPorts = await Promise.all(Array.from({ length: nodes }, () => findFreePort()));
    const dbMaxConnections = String(Math.max(4, Math.min(12, Math.floor(160 / nodes))));
    for (const [nodeIdx, gatewayPort] of gatewayPorts.entries()) {
      procs.push(
        spawnBunScript(entry, [], {
          DATABASE_URL: url,
          REDIS_URL: redis.url,
          REDIS_KEY_PREFIX: prefix,
          ENCRYPTION_KEYS: BENCH_ENCRYPTION_KEYS,
          KEY_PEPPER: BENCH_KEY_PEPPER,
          GATEWAY_INSTANCE_ID: "gw-settlement-" + (nodeIdx + 1),
          HOST: host,
          PORT: String(gatewayPort),
          REQUEST_LOG_MODE: "errors_only",
          ALLOW_PRIVATE_UPSTREAM: "1",
          DB_MAX_CONNECTIONS: dbMaxConnections,
          SETTLEMENT_LANES: "4",
          ADAPTIVE_LOW_FLUSH_MS: "1",
          ADAPTIVE_HIGH_FLUSH_MS: "3",
          BATCH_MAX_SIZE: "256",
        }),
      );
    }
    const urls = gatewayPorts.map((gatewayPort) => origin + gatewayPort + "/v1/chat/completions");
    await Promise.all(
      gatewayPorts.map((gatewayPort) => waitForJson(origin + gatewayPort + "/readyz")),
    );
    const receipts = new Map<string, BenchTenant>();
    const run = (ms: number) => load(urls, tenants, receipts, streamClients, ms);
    if (target !== values.control) {
      await db.begin(async (tx) => {
        await tx`SELECT organization_id FROM public.wallets ORDER BY organization_id FOR UPDATE`;
        await run(0);
        if (receipts.size !== concurrency) throw new Error("Missing blocked wallet responses");
        const pending = await tx<{ request_id: string; organization_id: string }[]>`
          SELECT request_id, organization_id FROM public.pending_settlements WHERE state = 'final'
        `;
        const stored = new Map(pending.map((row) => [row.request_id, row.organization_id]));
        const recorded = new Set<string>();
        for await (const page of guard.settlementJournal!.scan()) {
          for (const { item, interrupted } of page) {
            const tenant = receipts.get(item.requestId);
            if (
              !interrupted &&
              tenant?.orgId === item.organizationId &&
              tenant.keyId === item.apiKeyId
            )
              recorded.add(item.requestId);
          }
        }
        for (const [id, tenant] of receipts) {
          if (stored.get(id) !== tenant.orgId || !recorded.has(id))
            throw new Error("Missing durable settlement for blocked wallet request " + id);
        }
      });
      await drained(db, guard, tenants, receipts.size);
    }
    const blockedWalletReceipts = receipts.size;
    await run(warmup);
    const preCount = receipts.size;
    await drained(db, guard, tenants, preCount);
    if ((await countUsageCharges(db)) !== preCount) throw new Error("Warm-up charge mismatch");
    if (cooldownMs) await Bun.sleep(cooldownMs);
    await db`SELECT pg_stat_statements_reset()`;
    const startPhases = await sampleGatewayPhases(urls);
    const before = await counters(db, monitor);
    await monitor.send("LATENCY", ["RESET"]);
    const lsn = await getCurrentWalLsn(db);
    const startedAt = Date.now();
    const stats = holdMs
      ? await load(urls, tenants, receipts, streamClients, 0, upstreamBaseUrl)
      : await run(duration);
    await drained(db, guard, tenants, preCount + stats.completed);
    const wal = Number(await measureWalBytes(db, lsn));
    const after = await counters(db, monitor);
    const latest = (await monitor.send("LATENCY", ["LATEST"])) as [
      string,
      number,
      number,
      number,
    ][];
    const events = Object.fromEntries(
      await Promise.all(
        latest.map(async ([name]) => {
          const history = (await monitor.send("LATENCY", ["HISTORY", name])) as [number, number][];
          return [name, history.map(([sec, ms]) => [sec - Math.floor(startedAt / 1000), ms])];
        }),
      ),
    );
    const [profile] = await db`
      SELECT sum(calls)::int AS calls,sum(rows)::int AS writes, sum(wal_bytes)::bigint::text AS bytes,round(sum(total_exec_time)::numeric,1)::text AS ms
      FROM pg_stat_statements WHERE query ~* '(insert into|delete from|update) public[.]pending_settlements'
    `;
    if (target === values.control && profile.calls !== null)
      throw new Error("Unexpected pending settlement writes for " + basename(target));
    const [totals] = await db`
      SELECT count(*)::int AS charges, count(*) FILTER (WHERE status <> 'SETTLED' OR input_tokens IS DISTINCT FROM ${inputTokens}::bigint OR output_tokens IS DISTINCT FROM 8
        OR customer_cost_atoms IS DISTINCT FROM ${3000n * BigInt(inputTokens) + 96000n}::bigint OR supplier_cost_usd_atoms IS DISTINCT FROM ${2500n * BigInt(inputTokens) + 80000n}::bigint)::int AS wrong FROM public.usage_charges
    `;
    if (totals.charges !== stats.completed + preCount || totals.wrong)
      throw new Error(
        JSON.stringify({
          totals,
          sample:
            await db`SELECT input_tokens,output_tokens,customer_cost_atoms,supplier_cost_usd_atoms FROM public.usage_charges LIMIT 1`,
        }),
      );
    await verifyReceipts(db, receipts);
    await verifyConservationStrict(db, guard);
    const targetPass = values.strict
      ? stats.held
        ? stats.completed === concurrency &&
          stats.held.postReleaseInterval.samples === 6 * concurrency &&
          stats.held.postReleaseInterval.p99 <= 200
        : stats.completed > 0 &&
          stats.stream.firstToken.samples === stats.completed &&
          stats.stream.firstToken.p99 <= 10
      : undefined;
    if (targetPass === false) process.exitCode = 1;
    console.log(
      JSON.stringify({
        round,
        targetPass,
        entry: basename(target),
        nodes,
        mode,
        streamClients,
        concurrency,
        io: {
          ...measuredPostgresIo(before, after),
          startOffsetMs: startedAt % 1000,
          aofRewrites: after.rewrites - before.rewrites,
          delayedFsyncs: after.delayed - before.delayed,
          events,
        },
        phases: measuredGatewayPhases(startPhases, await sampleGatewayPhases(urls)),
        ...stats,
        wal,
        bytesPerRequest: Math.round(wal / stats.completed),
        pending: profile,
        charges: totals.charges - preCount,
        blockedWalletReceipts,
        matchedReceipts: stats.completed,
        conserved: true,
      }),
    );
  } finally {
    monitor.close();
    await stopProcesses(procs);
    await guard.close();
    await db.close({ timeout: 2 });
    await redis.stop();
    await pg.dropDatabase(name);
  }
}

const storage = await createBenchStorage();
let pg: IsolatedPgCluster | undefined;
try {
  pg = await startIsolatedPg17(storage.temp, true, storage.wal);
  console.log(
    JSON.stringify({
      postgres: pg.durability,
      redis: "appendfsync always",
      nodes,
      inputTokens,
      intervalMs,
      separateFinish: values["separate-finish"],
      ...(holdMs ? { holdMs, cooldownMs, burst: values.burst } : { duration }),
      warmup,
      rounds,
    }),
  );
  for (let round = 0; round < rounds; round++)
    for (const mode of modes)
      for (let i = 0; i < positionals.length; i++) {
        const dir = await mkdtemp(join(storage.redis, "redis-"));
        try {
          await measure(pg, dir, positionals[(i + round) % positionals.length]!, mode, round + 1);
        } finally {
          await cleanupTempDir(dir);
        }
      }
} finally {
  await pg?.stop();
  await storage.cleanup();
}
