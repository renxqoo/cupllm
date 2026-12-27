import type { QuotaGuard } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import type { CatalogModelRoute, ParsedFallbackSubsidyPolicy } from "./snapshot.ts";

export type ActiveFallbackSubsidy = {
  readonly policy: ParsedFallbackSubsidyPolicy;
  readonly budgetKey: string;
};

export type SubsidyReservationToken = {
  readonly id: string;
  readonly budgetKey: string;
  readonly amountAtoms: bigint;
  readonly policy: ParsedFallbackSubsidyPolicy;
  readonly atMs: number;
};

export type SubsidyBudgetTracker = {
  canAbsorb(
    policy: ParsedFallbackSubsidyPolicy,
    budgetKey: string,
    diffAtoms: bigint,
    atMs: number,
  ): Promise<boolean>;
  tryReserve(
    budgetKey: string,
    amountAtoms: bigint,
    policy: ParsedFallbackSubsidyPolicy,
    atMs: number,
  ): Promise<SubsidyReservationToken | null>;
  release(token: SubsidyReservationToken): Promise<void>;
  settle(token: SubsidyReservationToken, actualSubsidyAtoms: bigint, atMs: number): Promise<bigint>;
  tryConsume(
    policy: ParsedFallbackSubsidyPolicy,
    budgetKey: string,
    diffAtoms: bigint,
    atMs: number,
  ): Promise<bigint>;
};

export function resolveActiveFallbackSubsidy(
  primaryRoute: CatalogModelRoute,
  actualRoute: CatalogModelRoute,
  organizationId: string,
): ActiveFallbackSubsidy | null {
  if (primaryRoute.id === actualRoute.id) return null;
  if (actualRoute.fallbackSubsidyPolicy?.enabled) {
    return {
      policy: actualRoute.fallbackSubsidyPolicy,
      budgetKey: `${actualRoute.id}:${organizationId}`,
    };
  }
  if (primaryRoute.fallbackSubsidyPolicy?.enabled) {
    return {
      policy: primaryRoute.fallbackSubsidyPolicy,
      budgetKey: `${primaryRoute.id}:${organizationId}`,
    };
  }
  return null;
}

export function createSubsidyBudgetTracker(
  quotaGuard: Pick<QuotaGuard, "applySubsidy">,
): SubsidyBudgetTracker {
  const apply = (
    mode: "CHECK" | "ALL_OR_NOTHING" | "UP_TO",
    policy: ParsedFallbackSubsidyPolicy,
    budgetKey: string,
    amountAtoms: bigint,
    nowMs: number,
    id: string = fastUuidV7(),
  ): Promise<bigint> =>
    quotaGuard.applySubsidy({
      mode,
      budgetKey,
      id,
      amountAtoms: policy.enabled && amountAtoms > 0n ? amountAtoms : 0n,
      maxPerRequestAtoms: policy.maxSubsidyPerRequestAtoms,
      maxPerHourAtoms: policy.maxSubsidyPerHourAtoms,
      nowMs,
    });

  return {
    async canAbsorb(policy, budgetKey, diffAtoms, atMs) {
      if (!policy.enabled || diffAtoms <= 0n) return false;
      return (await apply("CHECK", policy, budgetKey, diffAtoms, atMs)) > 0n;
    },

    async tryReserve(budgetKey, amountAtoms, policy, atMs) {
      if (!policy.enabled || amountAtoms <= 0n) return null;
      const id = fastUuidV7();
      const granted = await apply("ALL_OR_NOTHING", policy, budgetKey, amountAtoms, atMs, id);
      return granted > 0n ? { id, budgetKey, amountAtoms, policy, atMs } : null;
    },

    async release(token) {
      await apply("UP_TO", token.policy, token.budgetKey, 0n, token.atMs, token.id).catch(
        () => undefined,
      );
    },

    settle(token, actualSubsidyAtoms, atMs) {
      return apply(
        "UP_TO",
        token.policy,
        token.budgetKey,
        actualSubsidyAtoms,
        atMs,
        token.id,
      ).catch(() =>
        actualSubsidyAtoms < token.amountAtoms ? actualSubsidyAtoms : token.amountAtoms,
      );
    },

    async tryConsume(policy, budgetKey, diffAtoms, atMs) {
      if (!policy.enabled || diffAtoms <= 0n) return 0n;
      return apply("UP_TO", policy, budgetKey, diffAtoms, atMs).catch(() => 0n);
    },
  };
}
