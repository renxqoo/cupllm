import type { Usage } from "@gateway/ai/values";
export interface ReservationQuote {
  currency: string;
  amount_atoms: string;
  worst_case_usage: Usage;
  text_input_source?: "wire" | "ceiling" | "tokenizer";
}
