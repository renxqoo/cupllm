import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { loadCustomerApiServices } from "../lib/service-queries.ts";
import { requireClientAuth } from "../middleware/org-guard.ts";

export function registerClientServiceRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.get("/api/v1/services", requireClientAuth, async (c) =>
    c.json({ items: await loadCustomerApiServices(deps.db) }),
  );
}
