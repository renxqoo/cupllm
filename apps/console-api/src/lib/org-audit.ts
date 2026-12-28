import type { UserRole } from "@gateway/db";
import { parseJsonField } from "../http.ts";

export type OrgAuditRow = {
  id: string;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
  actor_role: UserRole | null;
  organization_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  payload: Record<string, unknown> | string;
  ip: string | null;
  created_at: string;
  cursor_ts?: string | undefined;
};

const SUPER_ADMIN_REDACTED_PAYLOAD_KEYS = new Set([
  "review_note",
  "internal_note",
  "admin_note",
  "notes",
  "note",
  "reason",
  "ip",
  "user_agent",
  "actor_email",
  "actor_user_id",
  "admin_user_id",
  "resolved_by_user_id",
  "reviewed_by_user_id",
  "reviewed_by_email",
]);

export function buildOrgAuditDiffEntries(
  existing: {
    readonly name: string;
    readonly customer_group_id?: string | null | undefined;
    readonly min_balance_atoms?: string | undefined;
    readonly max_concurrency?: number | undefined;
    readonly enforce_ip_allowlist_on_console: boolean;
    readonly allow_member_key_creation: boolean;
    readonly rpm_limit?: number | null | undefined;
    readonly tpm_limit?: string | null | undefined;
    readonly overdraft_limit_atoms?: string | null | undefined;
    readonly disabled?: boolean | undefined;
  },
  input: {
    readonly name?: string | undefined;
    readonly customer_group_id?: string | null | undefined;
    readonly min_balance_atoms?: string | undefined;
    readonly max_concurrency?: number | undefined;
    readonly enforce_ip_allowlist_on_console?: boolean | undefined;
    readonly allow_member_key_creation?: boolean | undefined;
    readonly rpm_limit?: number | null | undefined;
    readonly tpm_limit?: number | null | undefined;
    readonly overdraft_limit_atoms?: string | null | undefined;
    readonly disabled?: boolean | undefined;
  },
  extra: {
    readonly existingCidrs: readonly string[];
    readonly normalizedCidrs: readonly string[] | undefined;
    readonly currencySwitchBefore?: string | undefined;
    readonly currencySwitchAfter?: string | undefined;
  },
): [string, unknown, unknown][] {
  const entries: [string, unknown, unknown][] = [];
  if (input.name !== undefined) entries.push(["name", existing.name, input.name]);
  if (extra.currencySwitchBefore !== undefined && extra.currencySwitchAfter !== undefined) {
    entries.push(["settlement_currency", extra.currencySwitchBefore, extra.currencySwitchAfter]);
  }
  if (input.customer_group_id !== undefined) {
    entries.push([
      "customer_group_id",
      existing.customer_group_id ?? null,
      input.customer_group_id,
    ]);
  }
  if (input.min_balance_atoms !== undefined) {
    entries.push(["min_balance_atoms", existing.min_balance_atoms, input.min_balance_atoms]);
  }
  if (input.max_concurrency !== undefined) {
    entries.push(["max_concurrency", existing.max_concurrency, input.max_concurrency]);
  }
  if (extra.normalizedCidrs !== undefined) {
    entries.push(["allowed_ip_cidrs", extra.existingCidrs, extra.normalizedCidrs]);
  }
  if (input.enforce_ip_allowlist_on_console !== undefined) {
    entries.push([
      "enforce_ip_allowlist_on_console",
      existing.enforce_ip_allowlist_on_console,
      input.enforce_ip_allowlist_on_console,
    ]);
  }
  if (input.allow_member_key_creation !== undefined) {
    entries.push([
      "allow_member_key_creation",
      existing.allow_member_key_creation,
      input.allow_member_key_creation,
    ]);
  }
  if (input.rpm_limit !== undefined) {
    entries.push(["rpm_limit", existing.rpm_limit ?? null, input.rpm_limit]);
  }
  if (input.tpm_limit !== undefined) {
    entries.push([
      "tpm_limit",
      existing.tpm_limit !== null && existing.tpm_limit !== undefined
        ? Number(existing.tpm_limit)
        : null,
      input.tpm_limit,
    ]);
  }
  if (input.overdraft_limit_atoms !== undefined) {
    entries.push([
      "overdraft_limit_atoms",
      existing.overdraft_limit_atoms ?? null,
      input.overdraft_limit_atoms,
    ]);
  }
  if (input.disabled !== undefined) {
    entries.push(["disabled", existing.disabled, input.disabled]);
  }
  return entries;
}

function redactSuperAdminAuditValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSuperAdminAuditValue);
  if (typeof value === "object" && value !== null) {
    const sanitized: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (!SUPER_ADMIN_REDACTED_PAYLOAD_KEYS.has(key)) {
        sanitized[key] = redactSuperAdminAuditValue(nested);
      }
    }
    return sanitized;
  }
  return value;
}

export function redactSuperAdminAuditPayload(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return redactSuperAdminAuditValue(payload) as Record<string, unknown>;
}

export function formatClientOrgAuditRow(row: OrgAuditRow) {
  const parsedPayload = parseJsonField<Record<string, unknown>>(row.payload, {});
  const isPlatformOrigin = row.actor_user_id === null || row.actor_role === "SUPER_ADMIN";
  return {
    id: row.id,
    actor_user_id: isPlatformOrigin ? null : row.actor_user_id,
    actor_email: isPlatformOrigin ? null : row.actor_email,
    actor_name: isPlatformOrigin ? "Platform Administrator" : row.actor_name,
    organization_id: row.organization_id,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    payload: isPlatformOrigin ? redactSuperAdminAuditPayload(parsedPayload) : parsedPayload,
    ip: isPlatformOrigin ? null : row.ip,
    created_at: row.created_at,
  };
}
