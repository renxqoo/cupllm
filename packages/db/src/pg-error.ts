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
  return typeof value === "string" &&
    !CLIENT_CONNECTION_FAILURE.test(value) &&
    /^[0-9A-Z]{5}$/.test(value)
    ? value
    : undefined;
}

export function extractPgCode(error: unknown): string | undefined {
  return firstInCauses(error, (record) => sqlState(record.errno) ?? sqlState(record.code));
}

const CLIENT_CONNECTION_FAILURE =
  /^(?:ERR_POSTGRES_(?:CONNECTION|IDLE|LIFETIME)_|ECONN|EPIPE$|ETIMEDOUT$)/;

export function isPgUnavailable(error: unknown): boolean {
  const state = extractPgCode(error);
  if (state) return /^(?:08|53|57P|25006)/.test(state);
  return Boolean(
    firstInCauses(error, ({ code }) =>
      typeof code === "string" && CLIENT_CONNECTION_FAILURE.test(code) ? code : undefined,
    ),
  );
}

export function isPgContention(error: unknown): boolean {
  return /^(?:40|55P03|57014)/.test(extractPgCode(error) ?? "");
}

export function extractPgConstraint(error: unknown): string | undefined {
  return firstInCauses(error, ({ constraint }) =>
    typeof constraint === "string" ? constraint : undefined,
  );
}
