import type { Hono } from "hono";
import type { GatewayHonoEnv } from "./app.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { registerGenerationRoutes } from "./routes/generations.ts";
import { registerKeyCreditsRoutes } from "./routes/key-credits.ts";
import { registerModelsMetadataRoutes } from "./routes/models-metadata.ts";

export function registerPublicMetadataRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  registerModelsMetadataRoutes(app, deps);
  registerKeyCreditsRoutes(app, deps);
  registerGenerationRoutes(app, deps);
}
