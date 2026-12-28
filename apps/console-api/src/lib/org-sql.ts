import { readOrgBalancesInTx, type HydratedOrgBalance } from "@gateway/billing";
import type { OrganizationView } from "@gateway/contracts";
import type { SQL } from "bun";
import { parsePlatformSettingValue, TS_ISO_FMT } from "../http.ts";

export type DefaultOrgRateLimits = {
  readonly defaultOrgRpm: number | null;
  readonly defaultOrgTpm: number | null;
};

export type RawOrgRow = Omit<OrganizationView, "tpm_limit" | "allowed_ip_cidrs"> & {
  allowed_ip_cidrs: string[] | null;
  enforce_ip_allowlist_on_console: boolean;
  allow_member_key_creation?: boolean | null | undefined;
  rpm_limit: number | null;
  tpm_limit: string | number | null;
  is_internal?: boolean | null | undefined;
  owner_user_id?: string | null | undefined;
  owner_email?: string | null | undefined;
  owner_name?: string | null | undefined;
  referred_by_org_name?: string | null | undefined;
  referred_by_org_slug?: string | null | undefined;
};

export type AdminOrgListRow = RawOrgRow & {
  cash_atoms: string;
  balance_version: string;
  frozen_debt: boolean;
  member_count: string;
  active_allocation_count: string;
  total_allocated_atoms: string;
  cursor_created_at: string;
};

export function orgSelectColumns(alias = "o"): string {
  const prefix = alias ? `${alias}.` : "";
  return `
  ${prefix}id,
  ${prefix}name,
  ${prefix}slug,
  ${prefix}kind,
  ${prefix}settlement_currency,
  ${prefix}customer_group_id,
  ${prefix}referral_code,
  ${prefix}referred_by_org_id,
  ${prefix}min_balance_atoms::text,
  ${prefix}max_concurrency,
  ${prefix}allowed_ip_cidrs,
  ${prefix}enforce_ip_allowlist_on_console,
  ${prefix}allow_member_key_creation,
  ${prefix}rpm_limit,
  ${prefix}tpm_limit::text AS tpm_limit,
  ${prefix}is_internal,
  ${prefix}disabled,
  to_char(${prefix}created_at AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS created_at
`;
}

export function adminOrgSelectColumns(alias = "o"): string {
  const prefix = alias ? `${alias}.` : "";
  return `${orgSelectColumns(alias)}, ${prefix}overdraft_limit_atoms::text AS overdraft_limit_atoms`;
}

export function parseNullablePositiveInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw.trim())) {
    const num = Number(raw.trim());
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

export async function loadDefaultOrgRateLimits(sql: SQL): Promise<DefaultOrgRateLimits> {
  const rows = await sql<{ key: string; value: unknown }[]>`
    SELECT key, value
    FROM public.platform_settings
    WHERE key IN ('default_org_rpm', 'default_org_tpm')
  `;
  const byKey = new Map(rows.map((r) => [r.key, parsePlatformSettingValue(r.value)]));
  return {
    defaultOrgRpm: parseNullablePositiveInt(byKey.get("default_org_rpm")),
    defaultOrgTpm: parseNullablePositiveInt(byKey.get("default_org_tpm")),
  };
}

export function computeEffectiveOrgLimit(
  orgLimit: number | null | undefined,
  globalDefault: number | null,
): number | null {
  if (orgLimit === 0) return 0;
  if (orgLimit !== null && orgLimit !== undefined) return orgLimit;
  return globalDefault;
}

export function mapOrgRow(
  row: RawOrgRow,
  options?: {
    readonly defaults?: DefaultOrgRateLimits | undefined;
    readonly includeOwner?: boolean | undefined;
  },
): OrganizationView {
  const cidrs = Array.isArray(row.allowed_ip_cidrs) ? row.allowed_ip_cidrs : [];
  const tpmLimit =
    row.tpm_limit !== null && row.tpm_limit !== undefined ? Number(row.tpm_limit) : null;
  const defaults = options?.defaults;
  const includeOwner =
    options?.includeOwner === true ||
    row.owner_user_id !== undefined ||
    row.owner_email !== undefined ||
    row.owner_name !== undefined;

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    kind: row.kind,
    settlement_currency: row.settlement_currency,
    customer_group_id: row.customer_group_id ?? null,
    referral_code: row.referral_code,
    referred_by_org_id: row.referred_by_org_id,
    ...(row.referred_by_org_name !== undefined
      ? { referred_by_org_name: row.referred_by_org_name }
      : {}),
    ...(row.referred_by_org_slug !== undefined
      ? { referred_by_org_slug: row.referred_by_org_slug }
      : {}),
    min_balance_atoms: row.min_balance_atoms,
    max_concurrency: row.max_concurrency,
    allowed_ip_cidrs: cidrs,
    enforce_ip_allowlist_on_console: Boolean(row.enforce_ip_allowlist_on_console),
    allow_member_key_creation: row.allow_member_key_creation !== false,
    rpm_limit: row.rpm_limit ?? null,
    tpm_limit: tpmLimit,
    ...(row.overdraft_limit_atoms !== undefined
      ? { overdraft_limit_atoms: row.overdraft_limit_atoms }
      : {}),
    is_internal: Boolean(row.is_internal),
    disabled: Boolean(row.disabled),
    created_at: row.created_at,
    ...(includeOwner
      ? {
          owner_user_id: row.owner_user_id ?? null,
          owner_email: row.owner_email ?? null,
          owner_name: row.owner_name ?? null,
        }
      : {}),
    ...(defaults
      ? {
          effective_rpm_limit: computeEffectiveOrgLimit(row.rpm_limit, defaults.defaultOrgRpm),
          effective_tpm_limit: computeEffectiveOrgLimit(tpmLimit, defaults.defaultOrgTpm),
        }
      : {}),
  };
}

export async function loadOrgBalancesMap(
  sql: SQL,
  organizationIds: readonly string[],
): Promise<Map<string, HydratedOrgBalance>> {
  if (organizationIds.length === 0) return new Map();
  const balances = await readOrgBalancesInTx(sql, organizationIds);
  return new Map(balances.map((balance) => [balance.organizationId, balance]));
}

export function formatAdminOrgListItem(
  row: AdminOrgListRow,
  balance: HydratedOrgBalance | undefined,
) {
  const cashAtoms = balance ? balance.cashAtoms : BigInt(row.cash_atoms);
  const grantAtoms = balance ? balance.grantAtoms : 0n;
  const subscriptionAtoms = balance ? balance.subscriptionAtoms : 0n;
  const frozenDebt = balance ? balance.frozenDebt : Boolean(row.frozen_debt);
  const availableAtoms = balance
    ? balance.exactAvailAtoms
    : frozenDebt || cashAtoms < 0n
      ? 0n
      : cashAtoms + grantAtoms + subscriptionAtoms;
  return {
    ...mapOrgRow(row, { includeOwner: true }),
    cash_atoms: cashAtoms.toString(),
    grant_atoms: grantAtoms.toString(),
    subscription_atoms: subscriptionAtoms.toString(),
    available_atoms: availableAtoms.toString(),
    balance_version: balance ? balance.balanceVersion.toString() : row.balance_version,
    frozen_debt: frozenDebt,
    member_count: Number(row.member_count),
    active_allocation_count: Number(row.active_allocation_count),
    total_allocated_atoms: row.total_allocated_atoms,
  };
}

export function formatOrgMemberAllocationSummary(input: {
  readonly id: string | null;
  readonly currency: string | null;
  readonly allocatedAtoms: string | null;
  readonly spentAtoms: string | null;
  readonly expiresAt: string | null;
}) {
  if (!input.id || !input.currency || input.allocatedAtoms === null || input.spentAtoms === null) {
    return null;
  }
  const allocated = BigInt(input.allocatedAtoms);
  const spent = BigInt(input.spentAtoms);
  return {
    id: input.id,
    currency: input.currency,
    allocated_atoms: allocated.toString(),
    spent_atoms: spent.toString(),
    remaining_atoms: (allocated > spent ? allocated - spent : 0n).toString(),
    overspent_atoms: (spent > allocated ? spent - allocated : 0n).toString(),
    expires_at: input.expiresAt ?? null,
  };
}
