import {
  convertAtomsToUsd,
  convertAtomsWithFx,
  currencyDecimals as resolveCurrencyDecimals,
  findActiveFx,
  MAX_OVERDRAFT_USD_ATOMS,
  type CompiledRatingPlan,
  type CurrencyDecimalsMap,
} from "@gateway/kernel";
import type { SQL } from "bun";
import type { AuthenticatedApiKey } from "./auth.ts";
import type { GatewaySnapshot } from "./snapshot-types.ts";

const BPS = 10_000n;

export function convertUsdAtoms(
  { pricingPlan, currencyDecimals }: Pick<GatewaySnapshot, "pricingPlan" | "currencyDecimals">,
  input: {
    readonly usdAtoms: bigint;
    readonly currency: string;
    readonly atMs: number;
    readonly rounding: "floor" | "ceil";
  },
): bigint | null {
  const { usdAtoms, currency, atMs, rounding } = input;
  if (currency === "USD") return usdAtoms;
  const fx = findActiveFx(pricingPlan, "USD", currency, atMs);
  if (!fx) return null;
  return convertAtomsWithFx({
    atoms: usdAtoms,
    rateNumerator: fx.rate.numerator,
    rateDenominator: fx.rate.denominator,
    baseDecimals: resolveCurrencyDecimals("USD", currencyDecimals),
    quoteDecimals: resolveCurrencyDecimals(currency, currencyDecimals),
    rounding,
  });
}

export function resolveOverdraftLimitAtoms(
  { orgSettlementCurrency: currency, orgOverdraft }: AuthenticatedApiKey,
  snapshot: GatewaySnapshot,
  atMs: number,
): bigint {
  const { limitAtoms, maturedTopupAtoms, chargedBack } = orgOverdraft;
  if (snapshot.overdraftSuspended || chargedBack) return 0n;
  const cap = convertUsdAtoms(snapshot, {
    usdAtoms: MAX_OVERDRAFT_USD_ATOMS,
    currency,
    atMs,
    rounding: "floor",
  });
  if (cap === null) return 0n;
  if (limitAtoms !== null) return limitAtoms < cap ? limitAtoms : cap;
  const { limitAtomsByCurrency, topupRatioBps } = snapshot.settings.overdraft;
  const platform = limitAtomsByCurrency.get(currency) ?? 0n;
  const earned = maturedTopupAtoms > 0n ? (maturedTopupAtoms * BigInt(topupRatioBps)) / BPS : 0n;
  return [platform, earned, cap].reduce((least, value) => (value < least ? value : least));
}

export async function reachedDailyNewDebtLimit(
  db: SQL,
  input: {
    readonly limitUsdAtoms: bigint;
    readonly pricingPlan: CompiledRatingPlan;
    readonly currencyDecimals: CurrencyDecimalsMap;
    readonly atMs: number;
  },
): Promise<boolean> {
  const { limitUsdAtoms, pricingPlan, currencyDecimals, atMs } = input;
  if (limitUsdAtoms === 0n) return true;
  const rows = await db<{ currency: string; debt: string }[]>`
    SELECT w.currency,
      sum(greatest(0, -w.cash_atoms - greatest(0, today.change - w.cash_atoms)))::text AS debt
    FROM public.wallets w
    CROSS JOIN LATERAL (
      SELECT coalesce(sum(t.cash_delta_atoms), 0) AS change
      FROM public.wallet_transactions t
      WHERE t.organization_id = w.organization_id
        AND t.created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
    ) today
    WHERE w.cash_atoms < 0
    GROUP BY w.currency
  `;
  let totalUsdAtoms = 0n;
  for (const { currency, debt } of rows) {
    const usdAtoms = convertAtomsToUsd(pricingPlan, {
      atoms: BigInt(debt),
      currency,
      ratedAtMs: atMs,
      decimals: currencyDecimals,
    });
    if (usdAtoms === null) return true;
    totalUsdAtoms += usdAtoms;
  }
  return totalUsdAtoms >= limitUsdAtoms;
}
