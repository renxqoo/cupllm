export interface Random {
  (): number;
  int(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
  chance(probability: number): boolean;
  times<T>(min: number, max: number, make: (index: number) => T): T[];
  shuffle<T>(items: readonly T[]): T[];
}

export function createRandom(seed: number): Random {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  return Object.assign(next, {
    int,
    pick: <T>(items: readonly T[]): T => {
      if (!items.length) throw new Error("Cannot pick from an empty list");
      return items[int(0, items.length - 1)]!;
    },
    chance: (probability: number) => next() < probability,
    times: <T>(min: number, max: number, make: (index: number) => T): T[] =>
      Array.from({ length: int(min, max) }, (_, index) => make(index)),
    shuffle: <T>(items: readonly T[]): T[] => {
      const result = [...items];
      for (let index = result.length - 1; index > 0; index--) {
        const other = int(0, index);
        [result[index], result[other]] = [result[other]!, result[index]!];
      }
      return result;
    },
  });
}

export async function forEachSeed(
  seeds: number,
  check: (random: Random, seed: number) => void | Promise<void>,
): Promise<void> {
  for (let seed = 1; seed <= seeds; seed++) {
    try {
      await check(createRandom(seed), seed);
    } catch (error) {
      throw new Error(`Property failed for seed ${seed}: ${String(error)}`, { cause: error });
    }
  }
}
