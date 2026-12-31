import { RedisClient } from "bun";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HydratedKeySpend, HydratedOrgBalance } from "../index.ts";

const REDIS_BIN =
  process.env.DURABILITY_REDIS_SERVER?.trim() ||
  Bun.which("redis-server") ||
  "/opt/homebrew/opt/redis/bin/redis-server";

async function findFreePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr !== "object") throw new Error("Failed to allocate port");
  await new Promise<void>((done) => srv.close(() => done()));
  return addr.port;
}

export async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null) return val;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

export async function startTestRedis() {
  const dir = await mkdtemp(join(tmpdir(), "stg-billing-test-"));
  const port = String(await findFreePort());
  const server = Bun.spawn(
    [
      REDIS_BIN,
      "--bind",
      "127.0.0.1",
      "--port",
      port,
      "--save",
      "",
      "--appendonly",
      "no",
      "--dir",
      dir,
    ],
    { stdout: "ignore", stderr: "ignore", env: { ...process.env, LC_ALL: "C", LANG: "C" } },
  );
  const url = `redis://127.0.0.1:${port}`;
  const client = new RedisClient(url, {
    connectionTimeout: 1_000,
    enableOfflineQueue: false,
    autoReconnect: true,
    maxRetries: 2,
  });
  await waitFor(async () => {
    try {
      if (!client.connected) await client.connect();
      return (await client.send("PING", [])) === "PONG" ? true : null;
    } catch {
      return null;
    }
  });
  return {
    url,
    client,
    async stop() {
      client.close();
      server.kill();
      await server.exited.catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export type TestRedis = Awaited<ReturnType<typeof startTestRedis>>;

export function makeOrgSnap(
  orgId: string,
  avail: bigint,
  version: bigint,
  extra?: Partial<HydratedOrgBalance>,
): HydratedOrgBalance {
  return {
    organizationId: orgId,
    currency: "USD",
    cashAtoms: avail,
    grantAtoms: 0n,
    subscriptionAtoms: 0n,
    exactAvailAtoms: avail,
    balanceVersion: version,
    hydratedAsOfMs: Date.now(),
    frozenDebt: false,
    nextExpiryMs: 0,
    ...extra,
  };
}

export function makeKeySnap(
  apiKeyId: string,
  windowKey: string,
  spent: bigint,
  version: bigint,
): HydratedKeySpend {
  return {
    apiKeyId,
    windowKey,
    currency: "USD",
    spentAtoms: spent,
    spendVersion: version,
  };
}
