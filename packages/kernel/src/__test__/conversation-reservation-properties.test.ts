import { expect, test } from "bun:test";
import { createOutputBudgetClamper } from "../index.ts";

test("the selected output is the largest jointly affordable limit across rounding plateaus, minimums and both funding limits", () => {
  for (const requested of [1, 2, 7, 17])
    for (const minimum of [1, 4])
      for (const required of [0, 3]) {
        for (const cap of [1, 6, requested])
          for (const supplier of [3, 6, 25]) {
            const tariff = (n: number) => ({
              customerAtoms: String(5 + Math.ceil((2 * n) / 3)),
              supplierAtoms: String(3 + Math.ceil(n / 2)),
            });
            const selected: number[] = [];
            const clamp = createOutputBudgetClamper({
              requestedOutputBound: requested,
              minClampedOutputTokens: minimum,
              requiredOutputTokens: required,
              maxClampedOutputTokens: cap,
              originalSupplierAtoms: BigInt(supplier),
              quoteForBound: (n) => ({ ...tariff(n), limit: n }),
              onSelected: (q) => {
                selected.push(q.limit);
              },
            })!;
            for (let balance = 4; balance < Number(tariff(requested).customerAtoms); balance++) {
              selected.length = 0;
              const result = clamp(BigInt(balance));
              const legal = Array.from({ length: requested - 1 }, (_, i) => i + 1).filter(
                (n) => n <= cap && 2 * n <= 3 * (balance - 5) && n <= 2 * (supplier - 3),
              );
              const best = legal.at(-1) ?? 0;
              const eligible = best >= required && best >= Math.min(minimum, requested);
              const context = JSON.stringify({
                requested,
                minimum,
                required,
                cap,
                supplier,
                balance,
              });
              if (eligible)
                expect(result, context).toMatchObject({
                  clamped: true,
                  output_bound: best,
                  customer_atoms: tariff(best).customerAtoms,
                  supplier_atoms: tariff(best).supplierAtoms,
                });
              else
                expect(result, context).toMatchObject({
                  clamped: false,
                  affordable_output_tokens: best,
                  covers_input: balance >= 5,
                });
              expect(selected, context).toEqual(eligible ? [best] : []);
            }
          }
      }
});
