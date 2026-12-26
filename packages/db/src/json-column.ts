export function readJsonObject(raw: unknown): Record<string, unknown> | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readJsonScalar(raw: unknown): unknown {
  const text = typeof raw === "string" ? raw.trim() : "";
  const encoded =
    (text.startsWith('"') && text.endsWith('"')) || (text.startsWith("{") && text.endsWith("}"));
  if (!encoded) return raw;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return raw;
  }
}
