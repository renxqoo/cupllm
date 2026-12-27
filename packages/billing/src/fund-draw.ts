import { minBig } from "./types.ts";

export type FundBucket = { readonly id: string; rem: bigint };

export type FundDraw = {
  readonly subAtoms: bigint;
  readonly grantAtoms: bigint;
  readonly cashAtoms: bigint;
  readonly grantDraws: readonly { readonly id: string; readonly atoms: bigint }[];
};

export function drawFunds(
  amountAtoms: bigint,
  subscription: FundBucket | undefined,
  grants: readonly FundBucket[],
): FundDraw {
  let due = amountAtoms;
  let subAtoms = 0n;
  if (subscription && subscription.rem > 0n) {
    subAtoms = minBig(due, subscription.rem);
    subscription.rem -= subAtoms;
    due -= subAtoms;
  }
  let grantAtoms = 0n;
  const grantDraws: { id: string; atoms: bigint }[] = [];
  for (const grant of grants) {
    if (due === 0n) break;
    const atoms = minBig(due, grant.rem);
    if (atoms <= 0n) continue;
    grant.rem -= atoms;
    due -= atoms;
    grantAtoms += atoms;
    grantDraws.push({ id: grant.id, atoms });
  }
  return { subAtoms, grantAtoms, cashAtoms: due, grantDraws };
}
