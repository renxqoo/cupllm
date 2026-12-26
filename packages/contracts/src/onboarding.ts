import { z } from "zod";
import { normalizedEmailSchema } from "./auth.ts";
import { positiveAtomsSchema } from "./billing.ts";

export const orgProviderSortSchema = z.enum(["default", "price", "latency", "throughput"]);

export const upsertOrgRoutingPreferencesInputSchema = z
  .object({
    default_provider_sort: orgProviderSortSchema.default("default"),
    allowed_providers: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
    ignored_providers: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
    fallback_models: z.array(z.string().trim().min(1).max(150)).max(16).default([]),
    zdr_only: z.boolean().default(false),
    playground_presets: z.record(z.string().min(1).max(64), z.unknown()).default({}),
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
    allocated_atoms: positiveAtomsSchema,
    expires_at: z.iso.datetime({ offset: true }).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const updateMemberAllocationInputSchema = z
  .object({
    allocated_atoms: positiveAtomsSchema.optional(),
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
