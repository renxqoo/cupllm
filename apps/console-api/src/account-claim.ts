import type { SQL } from "bun";

export function isUnverifiedSignup(user: {
  email_verified: boolean;
  has_password: boolean;
}): boolean {
  return !user.email_verified && user.has_password;
}

export async function sanitizeClaimedUnverifiedAccountTx(
  tx: SQL,
  userId: string,
): Promise<readonly string[]> {
  const revokedKeys = await tx<{ key_hash: string }[]>`
    UPDATE public.api_keys
    SET enabled = false, revoked_at = COALESCE(revoked_at, now())
    WHERE member_user_id = ${userId}::uuid
      OR created_by_user_id = ${userId}::uuid
      OR organization_id IN (
        SELECT o.id
        FROM public.organizations o
        JOIN public.org_members m ON m.organization_id = o.id
        WHERE m.user_id = ${userId}::uuid
          AND o.kind = 'PERSONAL'
          AND m.role = 'OWNER'
      )
    RETURNING key_hash
  `;
  await tx`
    DELETE FROM public.org_invitations
    WHERE accepted_at IS NULL
      AND (
        invited_by_user_id = ${userId}::uuid
        OR organization_id IN (
          SELECT o.id
          FROM public.organizations o
          JOIN public.org_members m ON m.organization_id = o.id
          WHERE m.user_id = ${userId}::uuid
            AND o.kind = 'PERSONAL'
            AND m.role = 'OWNER'
        )
      )
  `;
  const removedMemberships = await tx<{ organization_id: string }[]>`
    DELETE FROM public.org_members
    WHERE user_id = ${userId}::uuid
      AND organization_id NOT IN (
        SELECT o.id
        FROM public.organizations o
        JOIN public.org_members m ON m.organization_id = o.id
        WHERE m.user_id = ${userId}::uuid
          AND o.kind = 'PERSONAL'
          AND m.role = 'OWNER'
      )
    RETURNING organization_id
  `;
  await tx`
    DELETE FROM public.org_members
    WHERE user_id <> ${userId}::uuid
      AND organization_id IN (
        SELECT o.id
        FROM public.organizations o
        JOIN public.org_members m ON m.organization_id = o.id
        WHERE m.user_id = ${userId}::uuid
          AND o.kind = 'PERSONAL'
          AND m.role = 'OWNER'
      )
  `;
  if (removedMemberships.length > 0) {
    const removedOrgIds = [...new Set(removedMemberships.map((row) => row.organization_id))];
    await tx`
      UPDATE public.organizations o
      SET disabled = true
      WHERE o.id = ANY(${tx.array(removedOrgIds, "UUID")}::uuid[])
        AND o.kind = 'TEAM'
        AND NOT EXISTS (
          SELECT 1
          FROM public.org_members m
          WHERE m.organization_id = o.id
            AND m.suspended = false
        )
    `;
  }
  await tx`
    DELETE FROM public.alert_rules
    WHERE organization_id IN (
      SELECT o.id
      FROM public.organizations o
      JOIN public.org_members m ON m.organization_id = o.id
      WHERE m.user_id = ${userId}::uuid
        AND o.kind = 'PERSONAL'
        AND m.role = 'OWNER'
    )
  `;
  await tx`
    UPDATE public.org_routing_preferences
    SET
      default_provider_sort = 'default',
      allowed_providers = '{}'::text[],
      ignored_providers = '{}'::text[],
      fallback_models = '{}'::text[],
      zdr_only = false,
      playground_presets = '{}'::jsonb,
      updated_at = now()
    WHERE organization_id IN (
      SELECT o.id
      FROM public.organizations o
      JOIN public.org_members m ON m.organization_id = o.id
      WHERE m.user_id = ${userId}::uuid
        AND o.kind = 'PERSONAL'
        AND m.role = 'OWNER'
    )
  `;
  await tx`
    UPDATE public.org_billing_profiles
    SET
      legal_name = '',
      tax_id = NULL,
      billing_email = NULL,
      address_line1 = NULL,
      city = NULL,
      country = NULL,
      updated_at = now()
    WHERE organization_id IN (
      SELECT o.id
      FROM public.organizations o
      JOIN public.org_members m ON m.organization_id = o.id
      WHERE m.user_id = ${userId}::uuid
        AND o.kind = 'PERSONAL'
        AND m.role = 'OWNER'
    )
  `;
  await tx`
    UPDATE public.organizations
    SET
      allowed_ip_cidrs = '{}'::text[],
      enforce_ip_allowlist_on_console = false,
      allow_member_key_creation = true,
      referred_by_org_id = NULL
    WHERE id IN (
      SELECT o.id
      FROM public.organizations o
      JOIN public.org_members m ON m.organization_id = o.id
      WHERE m.user_id = ${userId}::uuid
        AND o.kind = 'PERSONAL'
        AND m.role = 'OWNER'
    )
  `;
  return revokedKeys.map((row) => row.key_hash);
}
