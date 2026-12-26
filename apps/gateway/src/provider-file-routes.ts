import { publicInferencePaths } from "@gateway/contracts";
import type { Hono } from "hono";
import type { GatewayHonoEnv } from "./app.ts";
import {
  deleteProviderFile,
  describeFile,
  downloadProviderFile,
  readProviderFile,
} from "./provider-files.ts";
import type { GatewayDeps } from "./inference/types.ts";
import { serveStorage, type StorageContext } from "./storage-routes.ts";

export function registerProviderFileRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const fileId = (c: StorageContext) => c.req.param("fileId") ?? "";
  const containerId = (c: StorageContext) => c.req.param("containerId");
  const usesMessages = (c: StorageContext) => c.req.header("anthropic-version") !== undefined;

  for (const path of [
    `${publicInferencePaths.files}/:fileId`,
    "/v1/containers/:containerId/files/:fileId",
  ]) {
    app.get(path, (c) =>
      serveStorage(deps, c, async (apiKey) => {
        const container = containerId(c);
        const file = await readProviderFile(deps, apiKey, fileId(c), container, c.req.raw.signal);
        const format = container ? "container" : usesMessages(c) ? "messages" : "openai";
        return describeFile(file, format, container);
      }),
    );
    app.get(`${path}/content`, (c) =>
      serveStorage(deps, c, (apiKey) =>
        downloadProviderFile(deps, apiKey, fileId(c), containerId(c), c.req.raw.signal),
      ),
    );
    app.delete(path, (c) =>
      serveStorage(deps, c, async (apiKey) => {
        const id = fileId(c);
        const container = containerId(c);
        await deleteProviderFile(deps, apiKey, id, container, c.req.raw.signal);
        if (container) return { id, object: "container.file.deleted", deleted: true };
        return usesMessages(c)
          ? { id, type: "file_deleted" }
          : { id, object: "file", deleted: true };
      }),
    );
  }
}
