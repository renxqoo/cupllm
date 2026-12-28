import { GatewayError } from "@gateway/contracts";
import { getProviderPreset } from "@gateway/providers";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { getClientIp, parseJsonBody, RateLimitExceededError } from "../http.ts";
import {
  executeQuickstartBootstrap,
  quickstartBootstrapExtendedSchema,
  readQuickstartStatus,
} from "../quickstart-service.ts";
import { appendSetCookie } from "../security.ts";

export function registerAdminQuickstartRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.get("/admin/v1/quickstart/status", async (c) => {
    const status = await readQuickstartStatus(deps);
    return c.json(status);
  });

  app.post("/admin/v1/quickstart/bootstrap", async (c) => {
    const ip = getClientIp(c);
    const rateDecision = await deps.authRateLimiter.checkAndConsumeIpAttempt({
      scope: "admin",
      ip: ip ?? "unknown",
      bucket: "quickstart_bootstrap",
      maxAttempts: 20,
      windowSec: 900,
    });
    if (!rateDecision.allowed) {
      throw new RateLimitExceededError(
        "Too many bootstrap attempts; please try again later",
        rateDecision.retryAfterSec,
      );
    }

    const input = await parseJsonBody(c, quickstartBootstrapExtendedSchema);
    const preset = getProviderPreset(input.provider_preset);
    if (!preset) {
      throw new GatewayError(
        400,
        "invalid_provider_preset",
        `Unknown preset: ${input.provider_preset}`,
      );
    }
    const baseUrl = input.base_url ?? preset.default_base_url;
    if (!baseUrl) {
      throw new GatewayError(
        400,
        "missing_base_url",
        "base_url is required for this provider preset",
      );
    }

    const result = await executeQuickstartBootstrap(deps, {
      input,
      presetKey: preset.key,
      baseUrl,
      cookieHeader: c.req.header("cookie"),
      providedBootstrapToken: c.req.header("x-admin-bootstrap-token")?.trim(),
      ip,
      userAgent: c.req.header("user-agent")?.slice(0, 512) ?? null,
    });

    if (result.newAdminCookie) {
      appendSetCookie(c, result.newAdminCookie);
    }
    return c.json(result.response, 201);
  });
}
