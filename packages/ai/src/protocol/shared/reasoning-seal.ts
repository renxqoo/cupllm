import { createHash } from "node:crypto";

const sealPrefix = "gwrs1_";

export type ReasoningProof = { signature?: string; redacted?: string };

function digest(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("base64url").slice(0, 22);
}

export function sealReasoning(
  text: string,
  { signature, redacted }: { signature?: string | undefined; redacted?: string | undefined },
): string | undefined {
  if (!signature && !redacted) return undefined;
  const payload = redacted ? ["redacted", redacted] : ["signature", signature, digest(text)];
  return sealPrefix + Buffer.from(JSON.stringify(payload)).toString("base64url");
}

export function openReasoningSeal(
  value: unknown,
): ((text: string) => ReasoningProof | undefined) | undefined {
  if (typeof value !== "string" || !value.startsWith(sealPrefix)) return undefined;
  const encoded = value.slice(sealPrefix.length);
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(payload)) return undefined;
  const [kind, data, expected] = payload;
  if (typeof data !== "string" || !data) return undefined;
  if (kind === "redacted") return () => ({ redacted: data });
  if (kind !== "signature" || typeof expected !== "string") return undefined;
  return (text) => (digest(text) === expected ? { signature: data } : undefined);
}
