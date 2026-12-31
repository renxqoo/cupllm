import { parseClientJson } from "@gateway/ai";
import { object } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import type { Hono } from "hono";
import type { GatewayHonoEnv } from "./app.ts";
import {
  createConversation,
  createConversationItems,
  deleteConversation,
  deleteConversationItem,
  listConversationItems,
  readConversation,
  readConversationItem,
  updateConversation,
} from "./conversations.ts";
import type { AuthenticatedApiKey } from "./auth.ts";
import { mapRejectReason } from "./inference/admission-budget.ts";
import { readGatewayBody } from "./inference/request-body.ts";
import { resolveOrgRpmLimit } from "./rate-limit-headers.ts";
import { requiresZeroRetention } from "./routing.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { listPage, readPage, serveStorage, type StorageContext } from "./storage-routes.ts";

export function registerConversationRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const root = "/v1/conversations";
  const one = `${root}/:conversationId`;
  const items = `${one}/items`;
  const conversationId = (c: StorageContext) => c.req.param("conversationId") ?? "";
  const itemId = (c: StorageContext) => c.req.param("itemId") ?? "";

  async function readBody(c: StorageContext): Promise<Record<string, unknown>> {
    const releaseInFlight = deps.lifecycle.enter();
    const bodyLease = deps.bodyBudget.open();
    try {
      const bytes = await readGatewayBody({
        request: c.req.raw,
        deps,
        onBodyBytes: bodyLease.track,
        drainSignal: deps.lifecycle.drainSignal,
      });
      if (bytes.byteLength === 0) return {};
      let body: unknown;
      try {
        body = parseClientJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw new GatewayError(400, "invalid_json", "Request body must be valid JSON");
      }
      try {
        return object(body);
      } catch {
        throw new GatewayError(400, "invalid_request", "Request body must be a JSON object");
      }
    } finally {
      bodyLease.release();
      releaseInFlight();
    }
  }

  const write = (
    c: StorageContext,
    save: (
      apiKey: AuthenticatedApiKey,
      body: Record<string, unknown>,
    ) => ReturnType<typeof readConversation>,
  ) =>
    serveStorage(deps, c, async (apiKey) => {
      const snapshot = deps.snapshotStore.get();
      const counted = await deps.quotaGuard.countRequest({
        organizationId: apiKey.organizationId,
        apiKeyId: apiKey.id,
        orgRpmLimit: resolveOrgRpmLimit(apiKey, snapshot),
        rpmLimit: apiKey.rpmLimit,
      });
      if (!counted.allowed)
        throw mapRejectReason("RATE_LIMIT_RPM", apiKey, deps, counted.rateLimit);
      const body = await readBody(c);
      if (requiresZeroRetention({}, snapshot.routingPrefsByOrgId.get(apiKey.organizationId)))
        throw new GatewayError(
          400,
          "response_storage_disabled",
          "Conversations store data and cannot be used with zero data retention",
        );
      return save(apiKey, body);
    });

  app.post(root, (c) => write(c, (apiKey, body) => createConversation(deps, apiKey, body)));
  app.get(one, (c) =>
    serveStorage(deps, c, (apiKey) => readConversation(deps, apiKey, conversationId(c))),
  );
  app.post(one, (c) =>
    write(c, (apiKey, body) => updateConversation(deps, apiKey, conversationId(c), body)),
  );
  app.delete(one, (c) =>
    serveStorage(deps, c, (apiKey) => deleteConversation(deps, apiKey, conversationId(c))),
  );
  app.post(items, (c) =>
    write(c, async (apiKey, body) =>
      listPage(await createConversationItems(deps, apiKey, conversationId(c), body), false),
    ),
  );
  app.get(items, (c) =>
    serveStorage(deps, c, async (apiKey) => {
      const page = await listConversationItems(deps, apiKey, conversationId(c), readPage(c));
      return listPage(page.items, page.hasMore);
    }),
  );
  app.get(`${items}/:itemId`, (c) =>
    serveStorage(deps, c, (apiKey) =>
      readConversationItem(deps, apiKey, conversationId(c), itemId(c)),
    ),
  );
  app.delete(`${items}/:itemId`, (c) =>
    serveStorage(deps, c, (apiKey) =>
      deleteConversationItem(deps, apiKey, conversationId(c), itemId(c)),
    ),
  );
}
