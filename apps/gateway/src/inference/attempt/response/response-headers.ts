import { formatAtomsToDecimal } from "@gateway/kernel";
import { buildRateLimitResponseHeaders } from "../../../rate-limit-headers.ts";
import type { DispatchCandidate } from "../../../routing.ts";
import { droppedFieldsHeader, type RequestContext } from "../../types.ts";

export function buildBaseResponseHeaders(input: {
  readonly ctx: RequestContext;
  readonly candidate: DispatchCandidate;
  readonly contentType: string;
  readonly droppedFields?: readonly string[] | undefined;
}): Record<string, string> {
  return {
    "content-type": input.contentType,
    "x-request-id": input.ctx.requestId,
    "x-gateway-channel": input.candidate.route.channel.name,
    ...(input.droppedFields ? droppedFieldsHeader(input.droppedFields) : {}),
    ...buildRateLimitResponseHeaders(input.ctx.admitted.rateLimit, false),
  };
}

export function buildCostHeaders(
  ctx: RequestContext,
  customerCostAtoms: bigint,
): Record<string, string> {
  const currency = ctx.apiKey.orgSettlementCurrency;
  return {
    "x-gateway-cost-decimal": formatAtomsToDecimal(customerCostAtoms, {
      currency,
      decimalsMap: ctx.snapshot.currencyDecimals,
    }),
    "x-gateway-cost-currency": currency,
  };
}

export function buildSettledResponseHeaders(input: {
  readonly ctx: RequestContext;
  readonly candidate: DispatchCandidate;
  readonly contentType: string;
  readonly customerCostAtoms: bigint;
  readonly droppedFields?: readonly string[] | undefined;
}): Record<string, string> {
  return {
    ...buildBaseResponseHeaders(input),
    ...buildCostHeaders(input.ctx, input.customerCostAtoms),
  };
}
