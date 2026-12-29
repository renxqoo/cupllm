export function hasNonEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some(hasNonEmptyValue);
  if (typeof value === "object") return Object.values(value).some(hasNonEmptyValue);
  return false;
}

export function hasExtraPayload(
  record: Record<string, unknown>,
  ignoredKeys: ReadonlySet<string>,
  extraIgnoredKey?: string,
): boolean {
  for (const [key, value] of Object.entries(record)) {
    if (key !== extraIgnoredKey && !ignoredKeys.has(key) && hasNonEmptyValue(value)) return true;
  }
  return false;
}
