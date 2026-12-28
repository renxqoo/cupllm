import type { QuotaGuard } from "@gateway/billing";
import { checkDbReadiness, getPartitionRunwayMonths } from "@gateway/db";
import type { SQL } from "bun";
import type { WorkerRunner } from "./runner.ts";

export function createWorkerHttpHandler(input: {
  readonly db: SQL;
  readonly quotaGuard?: QuotaGuard | null | undefined;
  readonly runner: WorkerRunner;
}): (req: Request) => Promise<Response> {
  const { db, quotaGuard, runner } = input;
  return async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === "/livez") {
      return Response.json({ status: "ok" });
    }
    if (path === "/metrics") {
      return new Response(runner.metrics(), {
        status: 200,
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    }
    if (path === "/readyz") {
      const [dbReady, runwayMonths, redisOk] = await Promise.all([
        checkDbReadiness(db),
        getPartitionRunwayMonths(db).catch(() => 0),
        quotaGuard ? quotaGuard.ping().catch(() => false) : Promise.resolve(true),
      ]);
      const ready = dbReady.ok && runwayMonths >= 1 && redisOk;
      return Response.json(
        {
          status: ready ? "ready" : "not_ready",
          ...runner.status(),
          partition_runway_months: runwayMonths,
          db: dbReady,
          redis_ok: redisOk,
        },
        { status: ready ? 200 : 503 },
      );
    }
    return new Response("Not Found", { status: 404 });
  };
}
