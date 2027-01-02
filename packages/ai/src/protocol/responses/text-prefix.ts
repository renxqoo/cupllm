const HASH_INIT_1 = 0x811c9dc5 | 0;
const HASH_INIT_2 = 0x9e3779b1 | 0;
const HASH_PRIME_1 = 0x01000193;
const HASH_PRIME_2 = 0x85ebca6b;

export type TextHashState = {
  length: number;
  hashed: boolean;
  h1: number;
  h2: number;
};

export function textPrefix(): TextHashState {
  return { length: 0, hashed: false, h1: HASH_INIT_1, h2: HASH_INIT_2 };
}

export function updateTextHash(state: TextHashState, value: string, len = value.length): void {
  let h1 = state.h1;
  let h2 = state.h2;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, HASH_PRIME_1);
    h1 ^= h1 >>> 16;
    h2 = Math.imul((h2 + c + 1) ^ (h2 >>> 13), HASH_PRIME_2);
  }
  state.h1 = h1 | 0;
  state.h2 = h2 | 0;
  state.hashed = true;
  state.length += len;
}

export function continues(value: string, seen: TextHashState): boolean {
  if (!seen.hashed || value.length < seen.length) return false;
  const prefix = textPrefix();
  updateTextHash(prefix, value, seen.length);
  return prefix.h1 === seen.h1 && prefix.h2 === seen.h2;
}
