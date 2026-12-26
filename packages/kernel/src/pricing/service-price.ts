import type { RateCard } from "./types.ts";

export function pricesServiceCall(
  { model, rates, formula }: Pick<RateCard, "model" | "rates" | "formula">,
  publicId: string,
): boolean {
  return formula ? model === publicId : rates.requests !== undefined;
}
