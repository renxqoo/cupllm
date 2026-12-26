import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { loadCustomerApiServices } from "../lib/service-queries.ts";
import { createSessionMiddleware } from "../security.ts";

export function registerClientServiceRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  const requireClient = createSessionMiddleware(deps.db, deps.config, "client");

  app.get("/api/v1/services", requireClient, async (c) =>
    c.json({ items: await loadCustomerApiServices(deps.db) }),
  );
}
