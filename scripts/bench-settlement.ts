import { createRedisQuotaGuard, type QuotaGuard } from "@gateway/billing";
import type { SQL } from "bun";
import type { ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import {
  BENCH_ENCRYPTION_KEYS,
  BENCH_KEY_PEPPER,
  cleanupTempDir,
  countUsageCharges,
  findFreePort,
  getCurrentWalLsn,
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

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    concurrency: { type: "string", default: "128" },
    duration: { type: "string", default: "40000" },
    warmup: { type: "string", default: "4000" },
    rounds: { type: "string", default: "3" },
    mode: { type: "string", default: "all" },
    "stream-clients": { type: "string" },
    control: { type: "string" },
  },
});
if (values.control !== undefined && !positionals.includes(values.control))
  throw new Error("Expected --control to match a supplied Gateway bundle");
if (!["all", "json", "stream", "mixed"].includes(values.mode))
  throw new Error("Expected --mode=all, json, stream or mixed");

const [concurrency, duration, warmup, rounds] = [
  Number(values.concurrency),
  Number(values.duration),
  Number(values.warmup),
  Number(values.rounds),
] as const;
if (
  ![concurrency, duration, warmup, rounds].every((n) => Number.isSafeInteger(n) && n > 0) ||
  !positionals.length
)
  throw new Error(
    "Expected positive concurrency, duration and warmup in ms, rounds, and at least one Gateway ESM path",
  );

const mixedClients = Number(values["stream-clients"] ?? Math.floor(concurrency / 2));
const modes = values.mode === "all" ? ["json", "stream", "mixed"] : [values.mode];
if (
  modes.includes("mixed") &&
  (!Number.isSafeInteger(mixedClients) || mixedClients < 1 || mixedClients >= concurrency)
)
  throw new Error("Mixed traffic requires at least one client of each type");
if (!modes.includes("mixed") && values["stream-clients"] !== undefined)
  throw new Error("--stream-clients requires --mode=mixed or all");

function requestBody(stream: boolean) {
  return JSON.stringify({
    model: "gpt-4o",
    max_tokens: 32,
    messages: [{ role: "user", content: "ping" }],
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  });
}

function latency(times: readonly number[], elapsedMs: number) {
  const sorted = Uint32Array.from(times).sort();
  return {
    completed: sorted.length,
    rps: Math.round((sorted.length * 1000) / elapsedMs),
    p50: percentileMsFromUs(sorted, 0.5),
    p99: percentileMsFromUs(sorted, 0.99),
    p999: percentileMsFromUs(sorted, 0.999),
    max: percentileMsFromUs(sorted, 1),
  };
}

const WINDOW_MS = 5000;
async function load(
  url: string,
  tenants: readonly BenchTenant[],
  receipts: Map<string, BenchTenant>,
  streamClients: number,
  ms: number,
) {
  const bodies = { json: requestBody(false), stream: requestBody(true) };
  const samples: { json: number[]; stream: number[] }[] = Array.from(
    { length: Math.ceil(ms / WINDOW_MS) },
    () => ({ json: [], stream: [] }),
  );
  const start = performance.now();
  const slots = Array.from({ length: concurrency }, async (_, i) => {
    const stream = i < streamClients;
    const type = stream ? "stream" : "json";
    const body = bodies[type];
    const tenant = tenants[i % tenants.length]!;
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
        signal: AbortSignal.timeout(30_000),
      });
      const raw = await response.text();
      const end = performance.now();
      if (response.status !== 200)
        throw new Error("HTTP " + response.status + " " + raw.slice(0, 300));
      const id = response.headers.get("x-request-id");
      if (!id || receipts.has(id)) throw new Error("Missing or duplicate response request ID");
      receipts.set(id, tenant);
      if (stream) {
        const chunks = raw
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6).trim());
        if (
          chunks.pop() !== "[DONE]" ||
          chunks.map((c) => JSON.parse(c).choices[0]?.delta?.content ?? "").join("") !== "abcdefgh"
        )
          throw new Error("Incomplete stream " + raw.slice(-360));
      } else if (JSON.parse(raw).choices[0]?.message?.content !== "ok")
        throw new Error("Incomplete answer");
      const window = Math.min(samples.length - 1, Math.floor((end - start) / WINDOW_MS));
      samples[window]![type].push(Math.round((end - begin) * 1000));
    } while (performance.now() - start < ms);
  });
  const results = await Promise.allSettled(slots);
  const elapsedMs = performance.now() - start;
  for (const result of results) if (result.status === "rejected") throw result.reason;
  const json = samples.flatMap((s) => s.json),
    stream = samples.flatMap((s) => s.stream);
  return {
    elapsedMs: Math.round(elapsedMs),
    ...latency(json.concat(stream), elapsedMs),
    json: latency(json, elapsedMs),
    stream: latency(stream, elapsedMs),
    windows: samples.map((s, i) => {
      const span = i + 1 === samples.length ? elapsedMs - i * WINDOW_MS : WINDOW_MS;
      return {
        elapsedMs: Math.round(span),
        json: latency(s.json, span),
        stream: latency(s.stream, span),
      };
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
  const [wal] =
    await db`SELECT current_setting('wal_sync_method') AS method, wal_sync::int AS syncs,wal_sync_time AS "syncMs",wal_write_time AS "writeMs" FROM pg_stat_wal`;
  const info = String(await redis.send("INFO", ["persistence"]));
  const counter = (name: string) => {
    const value = info.match(new RegExp("^" + name + ":([0-9]+)", "m"))?.[1];
    if (value === undefined) throw new Error("Missing Redis counter " + name);
    return Number(value);
  };
  return {
    method: String(wal.method),
    syncs: Number(wal.syncs),
    syncMs: Number(wal.syncMs),
    writeMs: Number(wal.writeMs),
    rewrites: counter("aof_rewrites"),
    delayed: counter("aof_delayed_fsync"),
  };
}

async function drained(db: SQL, guard: QuotaGuard, tenants: readonly BenchTenant[]) {
  await waitForDrainedHolds(
    guard,
    tenants.map((t) => t.orgId),
  );
  const until = Date.now() + 15000;
  do {
    const [row] = await db`SELECT EXISTS (SELECT FROM public.pending_settlements) AS pending`;
    if (!row.pending) {
      let found = false;
      for await (const page of guard.settlementJournal!.scan()) if (page.length) found = true;
      if (!found) return;
    }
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
    procs.push(spawnBunScript("scripts/bench-prod-mock.ts", ["--port=" + port, "--mixed"], {}));
    const upstreamBaseUrl = "http://127.0.0.1:" + port;
    await waitForJson(upstreamBaseUrl + "/healthz");
    const { tenants } = await seedBenchCatalogAndTenants({
      db,
      quotaGuard: guard,
      upstreamBaseUrl,
      orgCount: 32,
      organizationId: (i) => "01940000-0000-7000-8000-" + String(i).padStart(12, "0"),
      dailySpendLimitAtoms: null,
      orgMaxConcurrency: 4096,
    });
    const gatewayPort = await findFreePort();
    procs.push(
      spawnBunScript(entry, [], {
        DATABASE_URL: url,
        REDIS_URL: redis.url,
        REDIS_KEY_PREFIX: prefix,
        ENCRYPTION_KEYS: BENCH_ENCRYPTION_KEYS,
        KEY_PEPPER: BENCH_KEY_PEPPER,
        HOST: "127.0.0.1",
        PORT: String(gatewayPort),
        REQUEST_LOG_MODE: "errors_only",
        ALLOW_PRIVATE_UPSTREAM: "1",
        DB_MAX_CONNECTIONS: "12",
        SETTLEMENT_LANES: "4",
        ADAPTIVE_LOW_FLUSH_MS: "1",
        ADAPTIVE_HIGH_FLUSH_MS: "3",
        BATCH_MAX_SIZE: "256",
      }),
    );
    const base = "http://127.0.0.1:" + gatewayPort;
    await waitForJson(base + "/readyz");
    const receipts = new Map<string, BenchTenant>();
    const run = (ms: number) =>
      load(base + "/v1/chat/completions", tenants, receipts, streamClients, ms);
    const pre = await run(warmup);
    await drained(db, guard, tenants);
    if ((await countUsageCharges(db)) !== pre.completed) throw new Error("Warm-up charge mismatch");
    await db`SELECT pg_stat_statements_reset()`;
    const before = await counters(db, monitor);
    await monitor.send("LATENCY", ["RESET"]);
    const lsn = await getCurrentWalLsn(db);
    const startedAt = Date.now();
    const stats = await run(duration);
    await drained(db, guard, tenants);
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
    const minWrites = stats.completed * 2 + stats.stream.completed;
    if (target === values.control ? profile.calls !== null : (profile.writes ?? 0) < minWrites)
      throw new Error("Unexpected pending settlement write count for " + basename(target));
    const [totals] = await db`
      SELECT count(*)::int AS charges, count(*) FILTER (WHERE status <> 'SETTLED' OR input_tokens IS DISTINCT FROM 12 OR output_tokens IS DISTINCT FROM 8
        OR customer_cost_atoms IS DISTINCT FROM 132000 OR supplier_cost_usd_atoms IS DISTINCT FROM 110000)::int AS wrong FROM public.usage_charges
    `;
    if (totals.charges !== stats.completed + pre.completed || totals.wrong)
      throw new Error(
        JSON.stringify({
          totals,
          sample:
            await db`SELECT input_tokens,output_tokens,customer_cost_atoms,supplier_cost_usd_atoms FROM public.usage_charges LIMIT 1`,
        }),
      );
    await verifyReceipts(db, receipts);
    await verifyConservationStrict(db, guard);
    console.log(
      JSON.stringify({
        round,
        entry: basename(target),
        mode,
        streamClients,
        concurrency,
        io: {
          walSyncMethod: before.method,
          startOffsetMs: startedAt % 1000,
          walSyncs: after.syncs - before.syncs,
          walSyncMs: Math.round(after.syncMs - before.syncMs),
          walWriteMs: Math.round(after.writeMs - before.writeMs),
          aofRewrites: after.rewrites - before.rewrites,
          delayedFsyncs: after.delayed - before.delayed,
          events,
        },
        ...stats,
        wal,
        bytesPerRequest: Math.round(wal / stats.completed),
        pending: profile,
        charges: totals.charges - pre.completed,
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

const temp = await mkdtemp("/tmp/stg-settlement-");
let pg: IsolatedPgCluster | undefined;
try {
  pg = await startIsolatedPg17(temp, true);
  console.log(
    JSON.stringify({
      postgres: pg.durability,
      redis: "appendfsync always",
      duration,
      warmup,
      rounds,
    }),
  );
  for (let round = 0; round < rounds; round++)
    for (const mode of modes)
      for (let i = 0; i < positionals.length; i++) {
        const dir = await mkdtemp(temp + "/redis-");
        try {
          await measure(pg, dir, positionals[(i + round) % positionals.length]!, mode, round + 1);
        } finally {
          await cleanupTempDir(dir);
        }
      }
} finally {
  await pg?.stop();
  await cleanupTempDir(temp);
}
