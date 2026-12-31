import { isUnverifiedSignup, sanitizeClaimedUnverifiedAccountTx } from "./account-claim.ts";
import { GatewayError } from "@gateway/contracts";
import type { SQL } from "bun";
import type { VerifiedOAuthProfile } from "./oauth-providers.ts";
import {
  createOrgWithWalletInTx,
  defaultPersonalOrgName,
  readDefaultSettlementCurrency,
  resolveReferralOrgId,
} from "./org-provisioning.ts";

type UserLockRow = {
  id: string;
  email: string;
  email_verified: boolean;
  has_password: boolean;
  disabled: boolean;
};

export type ResolvedOAuthAccount = {
  readonly userId: string;
  readonly revokedKeyHashes: readonly string[];
  readonly eligibleForSignupBonus: boolean;
  readonly sanitizedClaimedAccount: boolean;
};

async function claimUnverifiedAccountTx(
  tx: SQL,
  byEmail: UserLockRow,
  profile: VerifiedOAuthProfile,
  referralCode: string | null,
): Promise<readonly string[]> {
  const nowIso = new Date().toISOString();

  await tx`
    UPDATE public.users
    SET
      password_hash = NULL,
      email_verified = true,
      name = ${profile.name},
      avatar_url = ${profile.avatarUrl}
    WHERE id = ${byEmail.id}::uuid
  `;
  await tx`DELETE FROM public.sessions WHERE user_id = ${byEmail.id}::uuid`;
  await tx`
    UPDATE public.mail_jobs
    SET
      payload = (payload - 'reset_token' - 'reset_url' - 'verify_token' - 'verify_url')
        || ${tx.json({ used_at: nowIso, superseded: true })},
      status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END,
      last_error = CASE WHEN status = 'PENDING' THEN 'superseded_by_oauth_claim' ELSE last_error END
    WHERE template IN ('PASSWORD_RESET', 'ACCOUNT_ACTIVATION', 'EMAIL_VERIFY')
      AND recipient_email = ${byEmail.email}
      AND payload->>'used_at' IS NULL
  `;
  if (!isUnverifiedSignup(byEmail)) return [];
  const revokedKeyHashes = await sanitizeClaimedUnverifiedAccountTx(tx, byEmail.id);
  let validRefOrgId: string | null = null;
  if (referralCode) {
    const candidateRefId = await resolveReferralOrgId(tx, referralCode);
    if (candidateRefId) {
      const [selfMember] = await tx<{ user_id: string }[]>`
        SELECT user_id
        FROM public.org_members
        WHERE organization_id = ${candidateRefId}::uuid AND user_id = ${byEmail.id}::uuid
      `;
      if (!selfMember) validRefOrgId = candidateRefId;
    }
  }
  const personalOrgs = await tx<{ id: string }[]>`
    UPDATE public.organizations
    SET referred_by_org_id = ${validRefOrgId}::uuid
    WHERE id IN (
      SELECT o.id
      FROM public.organizations o
      JOIN public.org_members m ON m.organization_id = o.id
      WHERE m.user_id = ${byEmail.id}::uuid
        AND o.kind = 'PERSONAL'
        AND m.role = 'OWNER'
    )
    RETURNING id
  `;
  if (personalOrgs.length === 0) {
    const currency = await readDefaultSettlementCurrency(tx);
    await createOrgWithWalletInTx(tx, {
      ownerUserId: byEmail.id,
      name: defaultPersonalOrgName(profile.name),
      kind: "PERSONAL",
      settlementCurrency: currency,
      referredByOrgId: validRefOrgId,
    });
  }
  return revokedKeyHashes;
}

export async function resolveOAuthAccountTx(
  tx: SQL,
  profile: VerifiedOAuthProfile,
  referralCode: string | null,
): Promise<ResolvedOAuthAccount> {
  const [linked] = await tx<{ user_id: string }[]>`
    SELECT user_id
    FROM public.oauth_accounts
    WHERE provider = ${profile.provider} AND provider_account_id = ${profile.providerAccountId}
  `;
  if (linked) {
    const [existingUser] = await tx<UserLockRow[]>`
      SELECT id, email, email_verified, disabled, password_hash IS NOT NULL AS has_password
      FROM public.users
      WHERE id = ${linked.user_id}::uuid
      FOR UPDATE
    `;
    if (!existingUser) {
      throw new GatewayError(401, "unauthorized", "Linked account no longer exists");
    }
    if (existingUser.disabled) {
      throw new GatewayError(403, "account_disabled", "User account is disabled");
    }
    await tx`
      UPDATE public.users
      SET
        name = COALESCE(NULLIF(name, ''), ${profile.name}),
        avatar_url = COALESCE(avatar_url, ${profile.avatarUrl})
      WHERE id = ${existingUser.id}::uuid
    `;
    return {
      userId: existingUser.id,
      revokedKeyHashes: [],
      eligibleForSignupBonus: false,
      sanitizedClaimedAccount: false,
    };
  }

  const [byEmail] = await tx<UserLockRow[]>`
    SELECT id, email, email_verified, disabled, password_hash IS NOT NULL AS has_password
    FROM public.users
    WHERE email = ${profile.email}
    FOR UPDATE
  `;
  if (byEmail) {
    if (byEmail.disabled) {
      throw new GatewayError(403, "account_disabled", "User account is disabled");
    }
    let revokedKeyHashes: readonly string[] = [];
    if (!byEmail.email_verified) {
      revokedKeyHashes = await claimUnverifiedAccountTx(tx, byEmail, profile, referralCode);
    } else {
      await tx`
        UPDATE public.users
        SET
          name = COALESCE(NULLIF(name, ''), ${profile.name}),
          avatar_url = COALESCE(avatar_url, ${profile.avatarUrl})
        WHERE id = ${byEmail.id}::uuid
      `;
    }
    await tx`
      INSERT INTO public.oauth_accounts (user_id, provider, provider_account_id, email)
      VALUES (${byEmail.id}::uuid, ${profile.provider}, ${profile.providerAccountId}, ${profile.email})
    `;
    return {
      userId: byEmail.id,
      revokedKeyHashes,
      eligibleForSignupBonus: isUnverifiedSignup(byEmail),
      sanitizedClaimedAccount: isUnverifiedSignup(byEmail),
    };
  }

  const [created] = await tx<{ id: string }[]>`
    INSERT INTO public.users (email, email_verified, password_hash, name, avatar_url, role)
    VALUES (${profile.email}, true, NULL, ${profile.name}, ${profile.avatarUrl}, 'USER')
    RETURNING id
  `;
  const userId = created!.id;
  const currency = await readDefaultSettlementCurrency(tx);
  const referredByOrgId = await resolveReferralOrgId(tx, referralCode ?? undefined);
  await createOrgWithWalletInTx(tx, {
    ownerUserId: userId,
    name: defaultPersonalOrgName(profile.name),
    kind: "PERSONAL",
    settlementCurrency: currency,
    referredByOrgId,
  });
  await tx`
    INSERT INTO public.oauth_accounts (user_id, provider, provider_account_id, email)
    VALUES (${userId}::uuid, ${profile.provider}, ${profile.providerAccountId}, ${profile.email})
  `;
  return {
    userId,
    revokedKeyHashes: [],
    eligibleForSignupBonus: true,
    sanitizedClaimedAccount: false,
  };
}
