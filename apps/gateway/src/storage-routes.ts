import { stringifyExact } from "@gateway/ai";
import { GatewayError } from "@gateway/contracts";
import type { Context } from "hono";
import type { GatewayHonoEnv } from "./app.ts";
import type { AuthenticatedApiKey } from "./auth.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { authenticateAndGuardClient, formatErrorResponse } from "./proxy.ts";

type JsonObject = Record<string, unknown>;
export type StorageContext = Context<GatewayHonoEnv>;

export async function serveStorage(
  deps: GatewayDeps,
  c: StorageContext,
  read: (
    apiKey: AuthenticatedApiKey,
  ) => Promise<JsonObject | ReadableStream<Uint8Array> | Response>,
): Promise<Response> {
  const requestId = crypto.randomUUID();
  try {
    const { apiKey } = await authenticateAndGuardClient({
      deps,
      request: c.req.raw,
      peerIp: c.env?.peerIp,
      checkRevocationNow: true,
    });
    const body = await read(apiKey);
    if (body instanceof Response) {
      body.headers.set("x-request-id", requestId);
      return body;
    }
    const streams = body instanceof ReadableStream;
    return new Response(streams ? body : stringifyExact(body), {
      headers: {
        "content-type": streams ? "text/event-stream" : "application/json",
        "x-request-id": requestId,
      },
    });
  } catch (error) {
    return formatErrorResponse("responses", error, requestId);
  }
}

function readLimit(raw: string | undefined): number {
  if (raw === undefined) return 20;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new GatewayError(400, "invalid_request", "limit must be between 1 and 100");
  return limit;
}

function readOrder(raw: string | undefined): "asc" | "desc" {
  if (raw === undefined || raw === "desc") return "desc";
  if (raw === "asc") return "asc";
  throw new GatewayError(400, "invalid_request", "order must be asc or desc");
}

export function readPage(c: StorageContext) {
  return {
    limit: readLimit(c.req.query("limit")),
    order: readOrder(c.req.query("order")),
    after: c.req.query("after"),
  };
}

export function listPage(data: readonly JsonObject[], hasMore: boolean): JsonObject {
  return {
    object: "list",
    data,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
    has_more: hasMore,
  };
}
