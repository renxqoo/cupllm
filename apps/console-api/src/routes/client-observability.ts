import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { registerClientAsyncTaskRoutes } from "./client-async-tasks.ts";
import { registerClientModelEndpointRoutes } from "./client-model-endpoints.ts";
import { registerClientRequestLogRoutes } from "./client-request-logs.ts";

export function registerClientObservabilityRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  registerClientModelEndpointRoutes(app, deps);
  registerClientRequestLogRoutes(app, deps);
  registerClientAsyncTaskRoutes(app, deps);
}
