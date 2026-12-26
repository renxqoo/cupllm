import { createHmac } from "node:crypto";
import { validateCidr } from "./ip.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

export function parseIntInRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new TypeError(`Invalid boolean value: ${raw}`);
}

export function parseCsvList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function parseCidrList(raw: string | undefined): string[] {
  return parseCsvList(raw).map((entry) => validateCidr(entry));
}

export function resolveAlertSigningSecret(env: Environment): string {
  const explicit = env.ALERT_SIGNING_SECRET?.trim();
  if (explicit) return explicit;
  const keyPepper = env.KEY_PEPPER?.trim();
  const production = env.NODE_ENV?.trim().toLowerCase() === "production";
  if (!keyPepper && production && !parseBool(env.INSECURE_LOCAL_DEV, false)) {
    throw new Error("ALERT_SIGNING_SECRET or KEY_PEPPER is required in production");
  }
  return createHmac("sha256", keyPepper || "stg-local-dev-alert-key")
    .update("alert-signing-v1")
    .digest("hex");
}
