import { computeSpendWindowKey } from "@gateway/billing";
import { GatewayError } from "@gateway/contracts";
import type { SettlementCurrency } from "@gateway/kernel";
import type { Context, Hono } from "hono";
import type { GatewayHonoEnv } from "../app.ts";
import { isRestrictedMemberKey } from "../auth.ts";
import type { GatewayDeps } from "../inference/types.ts";
import { authenticateAndGuardClient, formatErrorResponse } from "../proxy.ts";

const CREDITS_TOTALS_CACHE_TTL_MS = 5_000;
const CREDITS_TOTALS_CACHE_MAX_ORGS = 2_048;

type KeyMetricsRow = {
  spent_atoms: string | null;
  member_allocated_atoms: string | null;
  member_spent_atoms: string | null;
};

type CreditsWalletRow = {
  organization_id: string;
  currency: SettlementCurrency;
  cash_atoms: string;
  balance_version?: string | null;
  frozen_debt: boolean;
  grant_remaining_atoms: string;
  subscription_remaining_atoms: string;
  total_credits_atoms?: string | null;
  total_usage_atoms?: string | null;
};

type CreditsTotalsRow = {
  total_credits_atoms: string;
  total_usage_atoms: string;
};

type CachedCreditTotals = {
  readonly balanceVersion: string;
  readonly expiresAtMs: number;
  readonly totalCreditsAtoms: string;
  readonly totalUsageAtoms: string;
};

function coalesceInFlight<T>(
  inflight: Map<string, Promise<T>>,
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = loader().finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

export function registerKeyCreditsRoutes(app: Hono<GatewayHonoEnv>, deps: GatewayDeps): void {
  const { db, quotaGuard, nowMs } = deps;
  const inflightKeyMetrics = new Map<string, Promise<KeyMetricsRow | undefined>>();
  const inflightCreditsWallet = new Map<string, Promise<CreditsWalletRow | undefined>>();
  const inflightCreditsTotals = new Map<string, Promise<CreditsTotalsRow>>();
  const creditsTotalsCache = new Map<string, CachedCreditTotals>();

  function putCreditsTotalsCache(orgId: string, entry: CachedCreditTotals): void {
    if (creditsTotalsCache.has(orgId)) {
      creditsTotalsCache.delete(orgId);
    } else if (creditsTotalsCache.size >= CREDITS_TOTALS_CACHE_MAX_ORGS) {
      const oldest = creditsTotalsCache.keys().next().value;
      if (oldest !== undefined) creditsTotalsCache.delete(oldest);
    }
    creditsTotalsCache.set(orgId, entry);
  }

  const handleKeyInfo = async (c: Context<GatewayHonoEnv>) => {
    const requestId = crypto.randomUUID();
    try {
      const { apiKey } = await authenticateAndGuardClient({
        deps,
        request: c.req.raw,
        peerIp: c.env?.peerIp,
        checkRevocationNow: true,
      });
      const currentMs = nowMs();
      const windowKey = computeSpendWindowKey(apiKey.spendLimitWindow ?? "LIFETIME", currentMs);
      const keyMetricsCacheKey = `${apiKey.id}:${windowKey}:${apiKey.memberUserId ?? ""}`;
      const row = await coalesceInFlight(inflightKeyMetrics, keyMetricsCacheKey, async () => {
        const [loaded] = await db<KeyMetricsRow[]>`
          SELECT
            b.spent_atoms::text AS spent_atoms,
            a.allocated_atoms::text AS member_allocated_atoms,
            a.spent_atoms::text AS member_spent_atoms
          FROM (SELECT 1) AS _one
          LEFT JOIN LATERAL (
            SELECT spent_atoms
            FROM public.api_key_spend_buckets
            WHERE api_key_id = ${apiKey.id}::uuid
              AND window_key = ${windowKey}
            LIMIT 1
          ) b ON true
          LEFT JOIN LATERAL (
            SELECT allocated_atoms, spent_atoms
            FROM public.enterprise_member_allocations
            WHERE ${apiKey.memberUserId}::uuid IS NOT NULL
              AND organization_id = ${apiKey.organizationId}::uuid
              AND user_id = ${apiKey.memberUserId}::uuid
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > now())
            LIMIT 1
          ) a ON true
        `;
        return loaded;
      });
      const spentAtoms =
        row?.spent_atoms !== null && row?.spent_atoms !== undefined ? BigInt(row.spent_atoms) : 0n;
      let reservedAtoms = 0n;
      if (apiKey.spendLimitAtoms !== null) {
        const keyState = await quotaGuard.inspectKeySpend(apiKey.id, windowKey).catch(() => null);
        if (keyState) reservedAtoms = keyState.reservedAtoms;
      }
      const limitRemainingAtoms =
        apiKey.spendLimitAtoms !== null
          ? (() => {
              const rem = apiKey.spendLimitAtoms - spentAtoms - reservedAtoms;
              return (rem > 0n ? rem : 0n).toString();
            })()
          : null;
      let memberReservedAtoms = 0n;
      if (apiKey.memberUserId) {
        const memState = await quotaGuard
          .inspectMemberAllocation(apiKey.organizationId, apiKey.memberUserId)
          .catch(() => null);
        if (memState) memberReservedAtoms = memState.reservedAtoms;
      }
      const memberRemainingAtoms =
        row?.member_allocated_atoms !== null &&
        row?.member_allocated_atoms !== undefined &&
        row?.member_spent_atoms !== null &&
        row?.member_spent_atoms !== undefined
          ? (() => {
              const rem =
                BigInt(row.member_allocated_atoms) -
                BigInt(row.member_spent_atoms) -
                memberReservedAtoms;
              return (rem > 0n ? rem : 0n).toString();
            })()
          : null;

      return c.json({
        data: {
          id: apiKey.id,
          label: apiKey.name,
          key_prefix: apiKey.keyPrefix,
          organization_id: apiKey.organizationId,
          currency: apiKey.orgSettlementCurrency,
          allowed_models: apiKey.allowedModels,
          tags: [...apiKey.tags],
          rpm_limit: apiKey.rpmLimit,
          tpm_limit: apiKey.tpmLimit !== null ? Number(apiKey.tpmLimit) : null,
          max_concurrency: apiKey.maxConcurrency,
          limit_atoms: apiKey.spendLimitAtoms !== null ? apiKey.spendLimitAtoms.toString() : null,
          usage_atoms: spentAtoms.toString(),
          limit_remaining_atoms: limitRemainingAtoms,
          limit_window: apiKey.spendLimitWindow,
          expires_at:
            apiKey.expiresAtMs !== null ? new Date(apiKey.expiresAtMs).toISOString() : null,
          member_user_id: apiKey.memberUserId,
          member_remaining_atoms: memberRemainingAtoms,
        },
      });
    } catch (error) {
      return formatErrorResponse("chat", error, requestId);
    }
  };

  app.get("/v1/key", handleKeyInfo);
  app.get("/v1/auth/key", handleKeyInfo);

  app.get("/v1/credits", async (c) => {
    const requestId = crypto.randomUUID();
    try {
      const { apiKey } = await authenticateAndGuardClient({
        deps,
        request: c.req.raw,
        peerIp: c.env?.peerIp,
        checkRevocationNow: true,
      });
      if (isRestrictedMemberKey(apiKey)) {
        throw new GatewayError(
          403,
          "forbidden",
          "Organization credits are restricted to organization owners and administrators",
        );
      }
      const walletRow = await coalesceInFlight(
        inflightCreditsWallet,
        apiKey.organizationId,
        async () => {
          const [loaded] = await db<CreditsWalletRow[]>`
            SELECT
              w.organization_id,
              w.currency,
              w.cash_atoms::text,
              w.balance_version::text,
              w.frozen_debt,
              coalesce(g.grant_remaining_atoms, 0)::text AS grant_remaining_atoms,
              coalesce(s.subscription_remaining_atoms, 0)::text AS subscription_remaining_atoms
            FROM public.wallets w
            LEFT JOIN LATERAL (
              SELECT coalesce(sum(wg.remaining_atoms), 0)::bigint AS grant_remaining_atoms
              FROM public.wallet_grants wg
              WHERE wg.organization_id = w.organization_id
                AND wg.remaining_atoms > 0
                AND (wg.expires_at IS NULL OR wg.expires_at > now())
            ) g ON true
            LEFT JOIN LATERAL (
              SELECT coalesce(sum(sub.remaining_atoms), 0)::bigint AS subscription_remaining_atoms
              FROM public.subscriptions sub
              WHERE sub.organization_id = w.organization_id
                AND sub.status = 'ACTIVE'
                AND sub.remaining_atoms > 0
                AND sub.period_end > now()
            ) s ON true
            WHERE w.organization_id = ${apiKey.organizationId}::uuid
          `;
          return loaded;
        },
      );
      if (!walletRow) {
        throw new GatewayError(404, "wallet_not_found", "Organization wallet not found");
      }

      let totalCreditsStr: string;
      let totalUsageStr: string;
      const balanceVersion = walletRow.balance_version ?? null;
      if (balanceVersion === null) {
        totalCreditsStr = walletRow.total_credits_atoms ?? "0";
        totalUsageStr = walletRow.total_usage_atoms ?? "0";
      } else {
        const currentMs = nowMs();
        const cached = creditsTotalsCache.get(apiKey.organizationId);
        if (cached && cached.balanceVersion === balanceVersion && cached.expiresAtMs > currentMs) {
          totalCreditsStr = cached.totalCreditsAtoms;
          totalUsageStr = cached.totalUsageAtoms;
        } else {
          const totalsKey = `${apiKey.organizationId}:${balanceVersion}`;
          const loadedTotals = await coalesceInFlight(
            inflightCreditsTotals,
            totalsKey,
            async () => {
              const [totals] = await db<CreditsTotalsRow[]>`
                SELECT
                  coalesce(
                    sum(wt.sub_delta_atoms + wt.grant_delta_atoms + wt.cash_delta_atoms)
                      FILTER (WHERE wt.kind NOT IN ('USAGE_BATCH', 'CHARGE_REFUND')),
                    0
                  )::bigint::text AS total_credits_atoms,
                  coalesce(
                    sum(-(wt.sub_delta_atoms + wt.grant_delta_atoms + wt.cash_delta_atoms))
                      FILTER (WHERE wt.kind IN ('USAGE_BATCH', 'CHARGE_REFUND')),
                    0
                  )::bigint::text AS total_usage_atoms
                FROM public.wallet_transactions wt
                WHERE wt.organization_id = ${apiKey.organizationId}::uuid
              `;
              return {
                total_credits_atoms:
                  totals?.total_credits_atoms ?? walletRow.total_credits_atoms ?? "0",
                total_usage_atoms: totals?.total_usage_atoms ?? walletRow.total_usage_atoms ?? "0",
              };
            },
          );
          totalCreditsStr = loadedTotals.total_credits_atoms;
          totalUsageStr = loadedTotals.total_usage_atoms;
          putCreditsTotalsCache(apiKey.organizationId, {
            balanceVersion,
            expiresAtMs: nowMs() + CREDITS_TOTALS_CACHE_TTL_MS,
            totalCreditsAtoms: totalCreditsStr,
            totalUsageAtoms: totalUsageStr,
          });
        }
      }

      const cashAtoms = BigInt(walletRow.cash_atoms);
      const grantRemainingAtoms = BigInt(walletRow.grant_remaining_atoms);
      const subscriptionRemainingAtoms = BigInt(walletRow.subscription_remaining_atoms);
      const frozenDebt = walletRow.frozen_debt || cashAtoms < 0n;
      const availableAtoms = frozenDebt
        ? 0n
        : cashAtoms + grantRemainingAtoms + subscriptionRemainingAtoms;
      const totalCreditsRaw = BigInt(totalCreditsStr);
      const totalUsageRaw = BigInt(totalUsageStr);

      return c.json({
        data: {
          organization_id: walletRow.organization_id,
          currency: walletRow.currency,
          total_credits_atoms: (totalCreditsRaw > 0n ? totalCreditsRaw : 0n).toString(),
          total_usage_atoms: (totalUsageRaw > 0n ? totalUsageRaw : 0n).toString(),
          available_atoms: availableAtoms.toString(),
          cash_atoms: cashAtoms.toString(),
          grant_remaining_atoms: grantRemainingAtoms.toString(),
          subscription_remaining_atoms: subscriptionRemainingAtoms.toString(),
          frozen_debt: frozenDebt,
        },
      });
    } catch (error) {
      return formatErrorResponse("chat", error, requestId);
    }
  });
}
