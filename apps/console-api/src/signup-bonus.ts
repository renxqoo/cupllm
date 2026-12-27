import { reportSystemEvent } from "@gateway/db";
import { grantCreditInTx, type HydratedOrgBalance, type QuotaGuard } from "@gateway/billing";
import type { SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";
import { parsePlatformSettingValue, writeAuditLog } from "./http.ts";
import { addressBlock, sha256 } from "@gateway/runtime";
import { createAuthFallbackStore } from "./auth-fallback-store.ts";

const DEFAULT_IP_DAILY_LIMIT = 3;
const DAY_SECONDS = 86_400;

type SignupBonusPolicy = {
  readonly amountAtoms: bigint;
  readonly requiresVerifiedEmail: boolean;
  readonly ipDailyLimit: number;
};

function positiveAtoms(value: unknown): bigint {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value : "";
  return /^[1-9][0-9]*$/.test(text.trim()) ? BigInt(text.trim()) : 0n;
}

async function readSignupBonusPolicy(
  sql: SQL,
  currency: SettlementCurrency,
): Promise<SignupBonusPolicy> {
  const code = currency.trim().toUpperCase();
  const currencyKey = `signup_bonus_${code.toLowerCase()}_atoms`;
  const rows = await sql<{ key: string; value: unknown }[]>`
    SELECT key, value
    FROM public.platform_settings
    WHERE key IN (
      ${currencyKey}, 'signup_bonus_by_currency',
      'signup_bonus_requires_verified_email', 'signup_bonus_ip_daily_limit'
    )
  `;
  const settings = new Map(rows.map((row) => [row.key, parsePlatformSettingValue(row.value)]));
  const byCurrency = settings.get("signup_bonus_by_currency");
  const mapped =
    byCurrency && typeof byCurrency === "object"
      ? (byCurrency as Record<string, unknown>)[code]
      : undefined;
  const limit = settings.get("signup_bonus_ip_daily_limit");
  return {
    amountAtoms: positiveAtoms(settings.get(currencyKey)) || positiveAtoms(mapped),
    requiresVerifiedEmail: settings.get("signup_bonus_requires_verified_email") !== false,
    ipDailyLimit:
      typeof limit === "number" && Number.isInteger(limit) && limit >= 1
        ? limit
        : DEFAULT_IP_DAILY_LIMIT,
  };
}

export async function awardSignupBonusInTx(
  tx: SQL,
  input: { readonly userId: string; readonly ip: string | null },
): Promise<HydratedOrgBalance | null> {
  const [account] = await tx<
    { organization_id: string; currency: SettlementCurrency; email_verified: boolean }[]
  >`
    SELECT o.id AS organization_id, o.settlement_currency AS currency, u.email_verified
    FROM public.users u
    JOIN public.org_members m ON m.user_id = u.id AND m.role = 'OWNER'
    JOIN public.organizations o ON o.id = m.organization_id AND o.kind = 'PERSONAL'
    WHERE u.id = ${input.userId}::uuid
    ORDER BY o.created_at ASC
    LIMIT 1 FOR UPDATE OF o
  `;
  if (!account) return null;
  const policy = await readSignupBonusPolicy(tx, account.currency);
  if (policy.amountAtoms <= 0n) return null;
  if (policy.requiresVerifiedEmail && !account.email_verified) return null;
  const idempotencyKey = `signup_bonus:${account.organization_id}`;
  const [granted] = await tx<{ id: string }[]>`
    SELECT id FROM public.wallet_transactions WHERE idempotency_key = ${idempotencyKey}
  `;
  if (granted) return null;
  const block = addressBlock(input.ip ?? "") || "unknown";
  const { count } = await createAuthFallbackStore(tx).bump(
    `signup_bonus:${sha256(block)}`,
    DAY_SECONDS,
  );
  if (count > policy.ipDailyLimit) {
    await writeAuditLog(tx, {
      actorUserId: input.userId,
      organizationId: account.organization_id,
      action: "signup_bonus.denied",
      targetType: "organization",
      targetId: account.organization_id,
      payload: { reason: "ip_daily_limit" },
      ip: input.ip,
    });
    return null;
  }
  const { syncSnapshot } = await grantCreditInTx(tx, {
    organizationId: account.organization_id,
    source: "SIGNUP_BONUS",
    amountAtoms: policy.amountAtoms,
    idempotencyKey,
    referenceType: "signup_bonus",
    referenceId: account.organization_id,
  });
  return syncSnapshot;
}

export async function syncSignupBonusBalanceBestEffort(
  db: SQL,
  quotaGuard: QuotaGuard,
  snapshot: HydratedOrgBalance | null,
): Promise<void> {
  if (!snapshot) return;
  try {
    await quotaGuard.syncBalance(snapshot);
  } catch (error) {
    reportSystemEvent(db, {
      service: "console-api",
      code: "signup_bonus_sync_failed",
      subject: snapshot.organizationId,
      error,
    });
  }
}
