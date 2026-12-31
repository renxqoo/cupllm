import { z } from "zod";
import { normalizedEmailSchema } from "./auth.ts";
import { luaSafePositiveAtomsSchema } from "./billing.ts";

const MAX_PLAYGROUND_PRESETS_KEYS = 50;
const MAX_PLAYGROUND_PRESETS_DEPTH = 8;
const MAX_PLAYGROUND_PRESETS_BYTES = 32_768;

function isBoundedPlaygroundPresets(presets: Record<string, unknown>): boolean {
  if (Object.keys(presets).length > MAX_PLAYGROUND_PRESETS_KEYS) return false;
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [
    { value: presets, depth: 0 },
  ];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++nodes > 4096) return false;
    if (current.depth > MAX_PLAYGROUND_PRESETS_DEPTH) return false;
    if (Array.isArray(current.value)) {
      for (let i = 0; i < current.value.length; i++) {
        stack.push({ value: current.value[i], depth: current.depth + 1 });
      }
    } else if (current.value !== null && typeof current.value === "object") {
      for (const entry of Object.values(current.value as Record<string, unknown>)) {
        stack.push({ value: entry, depth: current.depth + 1 });
      }
    }
  }
  try {
    return (
      new TextEncoder().encode(JSON.stringify(presets)).byteLength <= MAX_PLAYGROUND_PRESETS_BYTES
    );
  } catch {
    return false;
  }
}

export const orgProviderSortSchema = z.enum(["default", "price", "latency", "throughput"]);

export const upsertOrgRoutingPreferencesInputSchema = z
  .object({
    default_provider_sort: orgProviderSortSchema.default("default"),
    allowed_providers: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
    ignored_providers: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
    fallback_models: z.array(z.string().trim().min(1).max(150)).max(16).default([]),
    zdr_only: z.boolean().default(false),
    playground_presets: z
      .record(z.string().min(1).max(64), z.unknown())
      .refine(
        isBoundedPlaygroundPresets,
        "playground_presets exceeds maximum key count, depth, or size limits",
      )
      .default({}),
  })
  .strict();

export const orgRoutingPreferencesViewSchema = upsertOrgRoutingPreferencesInputSchema.extend({
  organization_id: z.uuid(),
  updated_at: z.iso.datetime({ offset: true }),
});

export type OrgRoutingPreferencesView = z.infer<typeof orgRoutingPreferencesViewSchema>;

export const upsertOrgBillingProfileInputSchema = z
  .object({
    legal_name: z.string().trim().min(1).max(200),
    tax_id: z.string().trim().min(1).max(64).nullable().optional(),
    billing_email: normalizedEmailSchema.nullable().optional(),
    address_line1: z.string().trim().min(1).max(300).nullable().optional(),
    city: z.string().trim().min(1).max(120).nullable().optional(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable()
      .optional(),
  })
  .strict();

export const orgBillingProfileViewSchema = z
  .object({
    organization_id: z.uuid(),
    legal_name: z.string().max(200),
    tax_id: z.string().max(64).nullable(),
    billing_email: z.string().max(254).nullable(),
    address_line1: z.string().max(300).nullable(),
    city: z.string().max(120).nullable(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .nullable(),
    updated_at: z.iso.datetime({ offset: true }),
  })
  .strict();

export type OrgBillingProfileView = z.infer<typeof orgBillingProfileViewSchema>;

export const createMemberAllocationInputSchema = z
  .object({
    user_id: z.uuid(),
    allocated_atoms: luaSafePositiveAtomsSchema,
    expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const updateMemberAllocationInputSchema = z
  .object({
    allocated_atoms: luaSafePositiveAtomsSchema.optional(),
    expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((input) => Object.keys(input).length > 0, {
    message: "At least one allocation field must be provided",
  });

export const batchMemberAllocationsInputSchema = z
  .object({
    items: z.array(createMemberAllocationInputSchema).min(1).max(200),
  })
  .strict();
