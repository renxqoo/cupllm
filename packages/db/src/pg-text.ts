export function pgText(value: string, maxLength?: number): string {
  const clean = value.replaceAll("\0", "");
  return (maxLength === undefined ? clean : clean.slice(0, maxLength)).toWellFormed();
}

export function nullablePgText(value: string | null | undefined, maxLength: number): string | null {
  return value ? pgText(value, maxLength) || null : null;
}
