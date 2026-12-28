import type { OrgBillingProfileView, OrgRoutingPreferencesView } from "@gateway/contracts";
import type { SQL } from "bun";
import { parseJsonField, TS_ISO_FMT } from "../http.ts";

export type RawOrgPrefRow = Omit<OrgRoutingPreferencesView, "playground_presets"> & {
  playground_presets: Record<string, unknown> | string;
};

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function mapOrgRoutingPrefRow(row: RawOrgPrefRow): OrgRoutingPreferencesView {
  return {
    organization_id: row.organization_id,
    default_provider_sort: row.default_provider_sort,
    allowed_providers: Array.isArray(row.allowed_providers) ? row.allowed_providers : [],
    ignored_providers: Array.isArray(row.ignored_providers) ? row.ignored_providers : [],
    fallback_models: Array.isArray(row.fallback_models) ? row.fallback_models : [],
    zdr_only: Boolean(row.zdr_only),
    playground_presets: parseJsonField<Record<string, unknown>>(row.playground_presets, {}),
    updated_at: row.updated_at,
  };
}

export async function upsertOrgRoutingPreferencesInTx(
  tx: SQL,
  params: {
    readonly organizationId: string;
    readonly rawBody: Record<string, unknown>;
    readonly parsed: {
      readonly default_provider_sort: OrgRoutingPreferencesView["default_provider_sort"];
      readonly allowed_providers: string[];
      readonly ignored_providers: string[];
      readonly fallback_models: string[];
      readonly zdr_only: boolean;
      readonly playground_presets: Record<string, unknown>;
    };
  },
): Promise<{
  readonly preferences: OrgRoutingPreferencesView;
  readonly routingChanged: boolean;
}> {
  const { organizationId, rawBody, parsed } = params;
  const hasField = (key: string) => Object.hasOwn(rawBody, key) && rawBody[key] !== undefined;

  const [existing] = await tx<
    {
      default_provider_sort: OrgRoutingPreferencesView["default_provider_sort"];
      allowed_providers: string[] | null;
      ignored_providers: string[] | null;
      fallback_models: string[] | null;
      zdr_only: boolean;
      playground_presets: Record<string, unknown> | string;
    }[]
  >`
    SELECT
      default_provider_sort,
      allowed_providers,
      ignored_providers,
      fallback_models,
      zdr_only,
      playground_presets
    FROM public.org_routing_preferences
    WHERE organization_id = ${organizationId}::uuid
    FOR UPDATE
  `;

  const existingAllowed = Array.isArray(existing?.allowed_providers)
    ? existing.allowed_providers
    : [];
  const existingIgnored = Array.isArray(existing?.ignored_providers)
    ? existing.ignored_providers
    : [];
  const existingFallback = Array.isArray(existing?.fallback_models) ? existing.fallback_models : [];
  const existingPresets = existing
    ? parseJsonField<Record<string, unknown>>(existing.playground_presets, {})
    : {};

  const nextSort = hasField("default_provider_sort")
    ? parsed.default_provider_sort
    : existing
      ? existing.default_provider_sort
      : parsed.default_provider_sort;
  const nextAllowed = hasField("allowed_providers")
    ? parsed.allowed_providers
    : existing
      ? existingAllowed
      : parsed.allowed_providers;
  const nextIgnored = hasField("ignored_providers")
    ? parsed.ignored_providers
    : existing
      ? existingIgnored
      : parsed.ignored_providers;
  const nextFallback = hasField("fallback_models")
    ? parsed.fallback_models
    : existing
      ? existingFallback
      : parsed.fallback_models;
  const nextZdr = hasField("zdr_only")
    ? parsed.zdr_only
    : existing
      ? Boolean(existing.zdr_only)
      : parsed.zdr_only;
  const nextPresets = hasField("playground_presets")
    ? parsed.playground_presets
    : existing
      ? existingPresets
      : parsed.playground_presets;

  const routingChanged = existing
    ? nextSort !== existing.default_provider_sort ||
      !stringArraysEqual(nextAllowed, existingAllowed) ||
      !stringArraysEqual(nextIgnored, existingIgnored) ||
      !stringArraysEqual(nextFallback, existingFallback) ||
      nextZdr !== Boolean(existing.zdr_only)
    : nextSort !== "default" ||
      nextAllowed.length > 0 ||
      nextIgnored.length > 0 ||
      nextFallback.length > 0 ||
      nextZdr !== false;

  const [row] = routingChanged
    ? await tx<RawOrgPrefRow[]>`
        INSERT INTO public.org_routing_preferences (
          organization_id, default_provider_sort, allowed_providers, ignored_providers,
          fallback_models, zdr_only, playground_presets, updated_at
        )
        VALUES (
          ${organizationId}::uuid,
          ${nextSort},
          ${tx.array(nextAllowed, "TEXT")},
          ${tx.array(nextIgnored, "TEXT")},
          ${tx.array(nextFallback, "TEXT")},
          ${nextZdr},
          ${tx.json(nextPresets)},
          now()
        )
        ON CONFLICT (organization_id) DO UPDATE SET
          default_provider_sort = EXCLUDED.default_provider_sort,
          allowed_providers = EXCLUDED.allowed_providers,
          ignored_providers = EXCLUDED.ignored_providers,
          fallback_models = EXCLUDED.fallback_models,
          zdr_only = EXCLUDED.zdr_only,
          playground_presets = EXCLUDED.playground_presets,
          updated_at = now()
        RETURNING
          organization_id,
          default_provider_sort,
          allowed_providers,
          ignored_providers,
          fallback_models,
          zdr_only,
          playground_presets,
          to_char(updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at
      `
    : await tx<RawOrgPrefRow[]>`
        INSERT INTO public.org_routing_preferences (
          organization_id, default_provider_sort, allowed_providers, ignored_providers,
          fallback_models, zdr_only, playground_presets, updated_at
        )
        VALUES (
          ${organizationId}::uuid,
          ${nextSort},
          ${tx.array(nextAllowed, "TEXT")},
          ${tx.array(nextIgnored, "TEXT")},
          ${tx.array(nextFallback, "TEXT")},
          ${nextZdr},
          ${tx.json(nextPresets)},
          COALESCE((SELECT created_at FROM public.organizations WHERE id = ${organizationId}::uuid), now())
        )
        ON CONFLICT (organization_id) DO UPDATE SET
          playground_presets = EXCLUDED.playground_presets
        RETURNING
          organization_id,
          default_provider_sort,
          allowed_providers,
          ignored_providers,
          fallback_models,
          zdr_only,
          playground_presets,
          to_char(updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at
      `;

  return { preferences: mapOrgRoutingPrefRow(row!), routingChanged };
}

export async function upsertOrgBillingProfileInTx(
  tx: SQL,
  organizationId: string,
  input: {
    readonly legal_name: string;
    readonly tax_id?: string | null | undefined;
    readonly billing_email?: string | null | undefined;
    readonly address_line1?: string | null | undefined;
    readonly city?: string | null | undefined;
    readonly country?: string | null | undefined;
  },
): Promise<OrgBillingProfileView> {
  const [row] = await tx<OrgBillingProfileView[]>`
    INSERT INTO public.org_billing_profiles (
      organization_id, legal_name, tax_id, billing_email, address_line1, city, country, updated_at
    )
    VALUES (
      ${organizationId}::uuid,
      ${input.legal_name},
      ${input.tax_id ?? null},
      ${input.billing_email ?? null},
      ${input.address_line1 ?? null},
      ${input.city ?? null},
      ${input.country ?? null},
      now()
    )
    ON CONFLICT (organization_id) DO UPDATE SET
      legal_name = EXCLUDED.legal_name,
      tax_id = EXCLUDED.tax_id,
      billing_email = EXCLUDED.billing_email,
      address_line1 = EXCLUDED.address_line1,
      city = EXCLUDED.city,
      country = EXCLUDED.country,
      updated_at = now()
    RETURNING
      organization_id,
      legal_name,
      tax_id,
      billing_email,
      address_line1,
      city,
      country,
      to_char(updated_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS updated_at
  `;
  return row!;
}
