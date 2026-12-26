import { GatewayError, publicInferencePaths } from "@gateway/contracts";
import type { Hono } from "hono";
import type { GatewayHonoEnv } from "./app.ts";
import {
  cancelBackgroundResponse,
  readStartingAfter,
  readStoredResponse,
  streamBackgroundResponse,
} from "./background-responses.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { listPage, readPage, serveStorage, type StorageContext } from "./storage-routes.ts";
import { deleteStoredResponse, listStoredInputItems } from "./stored-responses.ts";

export function registerStoredResponseRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const path = `${publicInferencePaths.responses}/:responseId` as const;
  const responseId = (c: StorageContext) => c.req.param("responseId") ?? "";

  app.get(path, (c) =>
    serveStorage(deps, c, async (apiKey) =>
      c.req.query("stream") === "true"
        ? streamBackgroundResponse(
            deps,
            apiKey,
            responseId(c),
            readStartingAfter(c.req.query("starting_after")),
          )
        : readStoredResponse(deps, apiKey, responseId(c)),
    ),
  );

  app.post(`${path}/cancel`, (c) =>
    serveStorage(deps, c, (apiKey) => cancelBackgroundResponse(deps, apiKey, responseId(c))),
  );

  app.delete(path, (c) =>
    serveStorage(deps, c, async (apiKey) => {
      await deleteStoredResponse(deps, apiKey, responseId(c));
      return { id: responseId(c), object: "response", deleted: true };
    }),
  );

  app.get(`${path}/input_items`, (c) =>
    serveStorage(deps, c, async (apiKey) => {
      const { limit, order, after } = readPage(c);
      const items = await listStoredInputItems(deps, apiKey, responseId(c));
      if (order === "desc") items.reverse();
      const position = after === undefined ? -1 : items.findIndex((item) => item.id === after);
      if (after !== undefined && position < 0)
        throw new GatewayError(400, "invalid_request", "after does not match an input item");
      const start = position + 1;
      return listPage(items.slice(start, start + limit), start + limit < items.length);
    }),
  );
}
