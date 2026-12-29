import type { SubsidyBudgetRequest } from "./types.ts";

export const SUBSIDY_WINDOW_MS = 3_600_000;
const PRUNE_EVERY = 256;

export function createMemorySubsidyBudget(): (req: SubsidyBudgetRequest) => bigint {
  const budgets = new Map<string, Map<string, { atMs: number; atoms: bigint }>>();
  let calls = 0;

  const prune = (key: string, nowMs: number) => {
    const entries = budgets.get(key);
    if (!entries) return;
    for (const [id, entry] of entries)
      if (entry.atMs <= nowMs - SUBSIDY_WINDOW_MS) entries.delete(id);
    if (entries.size === 0) budgets.delete(key);
  };

  return (req) => {
    if (++calls % PRUNE_EVERY === 0) for (const key of budgets.keys()) prune(key, req.nowMs);
    prune(req.budgetKey, req.nowMs);
    const entries =
      budgets.get(req.budgetKey) ?? new Map<string, { atMs: number; atoms: bigint }>();
    let used = 0n;
    for (const [id, { atoms }] of entries) if (id !== req.id) used += atoms;
    if (req.amountAtoms === 0n && req.mode !== "CHECK") {
      entries.delete(req.id);
      if (entries.size === 0) budgets.delete(req.budgetKey);
      return 0n;
    }
    const left = req.maxPerHourAtoms - used;
    const cap = left < req.maxPerRequestAtoms ? left : req.maxPerRequestAtoms;
    if (cap <= 0n || req.amountAtoms <= 0n) {
      if (req.mode === "UP_TO") {
        entries.delete(req.id);
        if (entries.size === 0) budgets.delete(req.budgetKey);
      }
      return 0n;
    }
    if (req.mode !== "UP_TO" && req.amountAtoms > cap) return 0n;
    const granted = req.amountAtoms < cap ? req.amountAtoms : cap;
    if (req.mode !== "CHECK") {
      entries.set(req.id, { atMs: req.nowMs, atoms: granted });
      budgets.set(req.budgetKey, entries);
    }
    return granted;
  };
}
