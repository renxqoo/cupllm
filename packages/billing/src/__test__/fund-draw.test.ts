import { expect, test } from "bun:test";
import { drawFunds } from "../fund-draw.ts";

test.each([1n, 1_000_000_000n, 9_007_199_254_740_993n])(
  "fund draws conserve every atom and exhaust earlier sources first at scale %s",
  (unit) => {
    const values = [0n, unit, unit * 2n, unit * 3n];
    for (const plan of values)
      for (const first of values)
        for (const second of values) {
          const available = plan + first + second;
          for (const amount of new Set([
            0n,
            1n,
            plan,
            plan + 1n,
            plan + first,
            plan + first + 1n,
            available,
            available + 1n,
            available + unit,
          ])) {
            const subscription = { id: "plan", rem: plan };
            const grants = [
              { id: "first", rem: first },
              { id: "second", rem: second },
            ];
            const draw = drawFunds(amount, subscription, grants);
            const balances = [subscription.rem, ...grants.map((g) => g.rem)];
            const consumed = [
              plan - subscription.rem,
              first - grants[0]!.rem,
              second - grants[1]!.rem,
              draw.cashAtoms,
            ];
            expect(draw.subAtoms + draw.grantAtoms + draw.cashAtoms).toBe(amount);
            expect(draw.subAtoms).toBe(consumed[0]!);
            expect(draw.grantAtoms).toBe(consumed[1]! + consumed[2]!);
            expect(draw.grantDraws).toEqual(
              grants.flatMap((g, i) =>
                consumed[i + 1] === 0n ? [] : [{ id: g.id, atoms: consumed[i + 1]! }],
              ),
            );
            expect(balances.every((x) => x >= 0n) && consumed.every((x) => x >= 0n)).toBe(true);
            for (const [i, used] of consumed.entries())
              if (used > 0n) expect(balances.slice(0, i).every((x) => x === 0n)).toBe(true);
          }
        }
  },
);
