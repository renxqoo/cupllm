import type { Operation } from "@gateway/ai/values";
import type { SettlementBatcher, SettlementItem } from "@gateway/billing";
import { proxyCountTokensRequest, proxyInferenceRequest } from "../proxy.ts";
import { makeGatewayUnitFixture, TEST_RAW_KEY } from "./test-fixture.ts";

export type Json = Record<string, ReturnType<typeof JSON.parse>>;

const cleanups: (() => void)[] = [];
export function releaseGateways(): void {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

export function serveGateway(
  reply: (body: Json) => Response,
  options: Omit<Parameters<typeof makeGatewayUnitFixture>[0], "upstreamBaseUrl">,
) {
  const bodies: Json[] = [];
  const requestHeaders: Headers[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Json;
      bodies.push(body);
      requestHeaders.push(request.headers);
      return reply(body);
    },
  });
  const settled: SettlementItem[] = [];
  const batcher: SettlementBatcher = {
    submit: async (item) => {
      settled.push(item);
      await fixture.quotaGuard.releaseHold(item.organizationId, item.requestId);
      return {
        requestId: item.requestId,
        chargeId: "01960000-0000-7000-8000-000000000099",
        organizationId: item.organizationId,
        status: "COMMITTED",
        subDeductedAtoms: 0n,
        grantDeductedAtoms: 0n,
        cashDeductedAtoms: item.customerCostAtoms,
      };
    },
    databaseReady: async () => true,
    checkpoint: async () => true,
    drain: async () => undefined,
  };
  const fixture = makeGatewayUnitFixture({
    ...options,
    batcher,
    upstreamBaseUrl: `http://127.0.0.1:${server.port}`,
  });
  cleanups.push(fixture.close, () => void server.stop(true));
  const send = (
    operation: Operation,
    path: string,
    body: Json,
    headers: Record<string, string> = {},
  ) =>
    proxyInferenceRequest({
      deps: fixture.deps,
      operation,
      streamFromPath: path.includes(":streamGenerateContent"),
      request: new Request(`http://gw.local${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_RAW_KEY}`,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  const count = (body: Json) =>
    proxyCountTokensRequest({
      deps: fixture.deps,
      protocol: "messages",
      request: new Request("http://gw.local/v1/messages/count_tokens", {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_RAW_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model: fixture.model.publicId, ...body }),
      }),
    });
  const holds = async () =>
    (await fixture.quotaGuard.inspectOrgState(fixture.apiKeyRecord.organizationId))?.holdsCount;
  return { bodies, requestHeaders, settled, send, count, holds };
}
