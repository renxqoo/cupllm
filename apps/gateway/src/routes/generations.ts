import { GatewayError } from "@gateway/contracts";
import { readJsonObject, type PricingSnapshotSummary } from "@gateway/db";
import { formatAtomsToDecimal, type SettlementCurrency } from "@gateway/kernel";
import type { Context, Hono } from "hono";
import type { GatewayHonoEnv } from "../app.ts";
import { isRestrictedMemberKey } from "../auth.ts";
import type { GatewayDeps } from "../inference/types.ts";
import { authenticateAndGuardClient, formatErrorResponse } from "../proxy.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type GenerationRow = {
  id: string;
  request_id: string;
  response_id: string | null;
  model_public_id: string;
  operation: string;
  channel_name: string | null;
  input_tokens: string;
  output_tokens: string;
  cache_read_tokens: string;
  cache_write_5m_tokens: string;
  cache_write_1h_tokens: string;
  cache_write_12h_tokens: string;
  reasoning_tokens: string;
  media_units: string;
  customer_cost_atoms: string;
  customer_currency: SettlementCurrency;
  latency_ms: number;
  ttft_ms: number | null;
  pricing_snapshot: PricingSnapshotSummary | string | null;
  created_at: string;
};

function sanitizeCustomerPricingSnapshot(
  raw: PricingSnapshotSummary | string | null,
): Record<string, unknown> | null {
  const parsed = readJsonObject(raw) as PricingSnapshotSummary | null;
  if (!parsed) return null;
  const out: Record<string, unknown> = {};
  for (const key of ["rc", "cc", "mods", "fx", "tier"] as const) {
    if (parsed[key] !== undefined) out[key] = parsed[key];
  }
  return out;
}

export function registerGenerationRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const { db, snapshotStore } = deps;

  const handleGeneration = async (c: Context<GatewayHonoEnv>, rawId: string | undefined) => {
    const requestId = crypto.randomUUID();
    try {
      const { apiKey } = await authenticateAndGuardClient({
        deps,
        request: c.req.raw,
        peerIp: c.env?.peerIp,
        checkRevocationNow: true,
      });
      const lookupId = rawId?.trim() ?? "";
      if (!lookupId || lookupId.length > 256) {
        throw new GatewayError(400, "invalid_request", "Missing or invalid generation id");
      }
      const strippedGenUuid =
        lookupId.startsWith("gen_") && UUID_RE.test(lookupId.slice(4)) ? lookupId.slice(4) : null;
      const lookupUuid = UUID_RE.test(lookupId) ? lookupId : strippedGenUuid;

      const member = isRestrictedMemberKey(apiKey)
        ? db`AND uc.member_user_id = ${apiKey.memberUserId}::uuid`
        : db``;
      const byUuid = lookupUuid
        ? db`uc.request_id = ${lookupUuid}::uuid OR uc.id = ${lookupUuid}::uuid OR`
        : db``;
      const rows = await db<GenerationRow[]>`
        SELECT
          uc.id,
          uc.request_id,
          uc.response_id,
          COALESCE(m.public_id, uc.model_id::text) AS model_public_id,
          uc.operation,
          ch.name AS channel_name,
          uc.input_tokens::text,
          uc.output_tokens::text,
          uc.cache_read_tokens::text,
          uc.cache_write_5m_tokens::text,
          uc.cache_write_1h_tokens::text,
          uc.cache_write_12h_tokens::text,
          uc.reasoning_tokens::text,
          uc.media_units::text,
          uc.customer_cost_atoms::text,
          uc.customer_currency,
          uc.latency_ms,
          uc.ttft_ms,
          COALESCE(ps.snapshot, uc.pricing_snapshot) AS pricing_snapshot,
          to_char(uc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
        FROM public.usage_charges uc
        LEFT JOIN public.models m ON m.id = uc.model_id
        LEFT JOIN public.channels ch ON ch.id = uc.channel_id
        LEFT JOIN public.pricing_snapshots ps ON ps.id = uc.pricing_snapshot_id
        WHERE uc.organization_id = ${apiKey.organizationId}::uuid
          ${member}
          AND (${byUuid} uc.response_id = ${lookupId})
        ORDER BY uc.created_at DESC
        LIMIT 1
      `;

      const row = rows[0];
      if (!row) {
        throw new GatewayError(404, "not_found", "Generation not found");
      }
      const snapshot = snapshotStore.get();
      return c.json({
        data: {
          id: row.id,
          request_id: row.request_id,
          response_id: row.response_id,
          model: row.model_public_id,
          operation: row.operation,
          provider_name: row.channel_name,
          tokens_prompt: Number(row.input_tokens),
          tokens_completion: Number(row.output_tokens),
          cached_tokens: Number(row.cache_read_tokens),
          cache_write_5m_tokens: row.cache_write_5m_tokens,
          cache_write_1h_tokens: row.cache_write_1h_tokens,
          cache_write_12h_tokens: row.cache_write_12h_tokens,
          reasoning_tokens: Number(row.reasoning_tokens),
          media_units: Number(row.media_units),
          total_cost_atoms: row.customer_cost_atoms,
          total_cost: formatAtomsToDecimal(row.customer_cost_atoms, {
            currency: row.customer_currency,
            decimalsMap: snapshot.currencyDecimals,
            trimTrailingZeros: true,
          }),
          currency: row.customer_currency,
          latency_ms: row.latency_ms,
          ttft_ms: row.ttft_ms,
          pricing_snapshot: sanitizeCustomerPricingSnapshot(row.pricing_snapshot),
          created_at: row.created_at,
        },
      });
    } catch (error) {
      return formatErrorResponse("chat", error, requestId);
    }
  };

  app.get("/v1/generation", (c) => handleGeneration(c, c.req.query("id")));
  app.get("/v1/generations/:id", (c) => handleGeneration(c, c.req.param("id")));
}
