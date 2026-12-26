function firstInCauses(
  error: unknown,
  read: (record: Record<string, unknown>) => string | undefined,
): string | undefined {
  for (
    let current: unknown = error;
    current && typeof current === "object";
    current = (current as { cause?: unknown }).cause
  ) {
    const found = read(current as Record<string, unknown>);
    if (found) return found;
  }
  return undefined;
}

function sqlState(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9A-Z]{5}$/.test(value) ? value : undefined;
}

export function extractPgCode(error: unknown): string | undefined {
  return firstInCauses(error, (record) => sqlState(record.errno) ?? sqlState(record.code));
}

export function extractPgConstraint(error: unknown): string | undefined {
  return firstInCauses(error, ({ constraint }) =>
    typeof constraint === "string" ? constraint : undefined,
  );
}
