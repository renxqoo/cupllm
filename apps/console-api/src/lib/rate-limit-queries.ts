import type { RateLimitOverrideView } from "@gateway/contracts";
import type { SQL } from "bun";
import { TS_ISO_FMT } from "../http.ts";

export type RawOverrideRow = {
  id: string;
  scope_type: "ORG" | "API_KEY";
  scope_id: string;
  organization_id: string;
  api_key_id: string | null;
  model_id: string;
  model_public_id?: string | null;
  organization_name?: string | null;
  api_key_name?: string | null;
  api_key_prefix?: string | null;
  rpm_limit: number | null;
  tpm_limit: string | number | null;
  max_concurrency: number | null;
  created_at: string;
  updated_at: string;
  cursor_updated_at?: string | undefined;
};

export function mapOverrideRow(row: RawOverrideRow): RateLimitOverrideView & {
  organization_name?: string | null;
  api_key_name?: string | null;
  api_key_prefix?: string | null;
} {
  return {
    id: row.id,
    scope_type: row.scope_type,
    scope_id: row.scope_id,
    organization_id: row.organization_id,
    api_key_id: row.api_key_id,
    model_id: row.model_id,
    ...(row.model_public_id ? { model_public_id: row.model_public_id } : {}),
    ...(row.organization_name !== undefined ? { organization_name: row.organization_name } : {}),
    ...(row.api_key_name !== undefined ? { api_key_name: row.api_key_name } : {}),
    ...(row.api_key_prefix !== undefined ? { api_key_prefix: row.api_key_prefix } : {}),
    rpm_limit: row.rpm_limit,
    tpm_limit: row.tpm_limit !== null && row.tpm_limit !== undefined ? Number(row.tpm_limit) : null,
    max_concurrency: row.max_concurrency,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function upsertOverrideRowInTx(
  tx: SQL,
  params: {
    readonly scopeType: "ORG" | "API_KEY";
    readonly scopeId: string;
    readonly organizationId: string;
    readonly apiKeyId: string | null;
    readonly modelId: string;
    readonly modelPublicId: string;
    readonly rpmLimit: number | null;
    readonly tpmLimit: number | null;
    readonly maxConcurrency: number | null;
  },
) {
  const [row] = await tx<RawOverrideRow[]>`
    INSERT INTO public.rate_limit_overrides (
      scope_type, scope_id, organization_id, api_key_id, model_id,
      rpm_limit, tpm_limit, max_concurrency, updated_at
    )
    VALUES (
      ${params.scopeType},
      ${params.scopeId}::uuid,
      ${params.organizationId}::uuid,
      ${params.apiKeyId}::uuid,
      ${params.modelId}::uuid,
      ${params.rpmLimit},
      ${params.tpmLimit !== null ? String(params.tpmLimit) : null}::bigint,
      ${params.maxConcurrency},
      now()
    )
    ON CONFLICT (scope_type, scope_id, model_id) DO UPDATE SET
      rpm_limit = EXCLUDED.rpm_limit,
      tpm_limit = EXCLUDED.tpm_limit,
      max_concurrency = EXCLUDED.max_concurrency,
      updated_at = now()
    RETURNING
      id, scope_type, scope_id, organization_id, api_key_id, model_id,
      rpm_limit, tpm_limit::text AS tpm_limit, max_concurrency,
      to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at,
      to_char(updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at
  `;
  return mapOverrideRow({ ...row!, model_public_id: params.modelPublicId });
}
