function hasCredentialShape(value: string): boolean {
  return /^(?:sk(?:_[A-Za-z0-9_-]{43}|-[A-Za-z0-9_-]{20,})$|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9_-]+$|sess[_-][A-Za-z0-9_-]{20,}$|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.|Bearer[:_-]|gh[pousr]_|github_pat_|xox[baprs]-|(?:AKIA|ASIA)[A-Z0-9]{16}$|AIza[A-Za-z0-9_-]{35}$)/i.test(
    value,
  );
}

export function safeProviderIdentifier(value: unknown, maxLength = 128): string | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return typeof value === "string" &&
    value.length <= maxLength &&
    /^[A-Za-z0-9_.:/-]+$/.test(value) &&
    !value.includes("://") &&
    !hasCredentialShape(value)
    ? value
    : undefined;
}
