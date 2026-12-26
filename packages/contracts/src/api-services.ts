import { z } from "zod";
import { modelDefaultRpmLimitSchema } from "./risk-control.ts";

export const apiServiceMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const slugSchema = z
  .string()
  .trim()
  .max(40)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "Use lowercase letters, digits, and hyphens");

const endpointPathSchema = z
  .string()
  .trim()
  .max(90)
  .regex(
    /^(?:\/(?:[A-Za-z0-9._~:@$,+-]+|\{[A-Za-z][A-Za-z0-9_]*\}))+$/,
    "Use a path such as /company/{id}",
  )
  .refine(
    (path) => !path.split("/").some((segment) => segment === "." || segment === ".."),
    "Relative segments are not allowed",
  );

const nameSchema = z.string().trim().min(1).max(50);
const descriptionSchema = z.string().trim().max(2000);

const serviceChannelsSchema = z
  .array(
    z
      .object({
        channel_id: z.uuid(),
        priority: z.number().int().min(0).max(100_000).default(100),
        weight: z.number().int().min(0).max(100_000).default(100),
      })
      .strict(),
  )
  .max(50)
  .refine(
    (channels) => new Set(channels.map((item) => item.channel_id)).size === channels.length,
    "Channels must be distinct",
  );

export type ApiServiceChannel = z.infer<typeof serviceChannelsSchema>[number];

const atLeastOneField = [
  (input: object) => Object.keys(input).length > 0,
  { message: "At least one field must be provided" },
] as const;

export const createApiServiceInputSchema = z
  .object({
    slug: slugSchema,
    name: nameSchema,
    description: descriptionSchema.default(""),
    enabled: z.boolean().default(true),
    channels: serviceChannelsSchema.default([]),
  })
  .strict();

export const updateApiServiceInputSchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    enabled: z.boolean().optional(),
    channels: serviceChannelsSchema.optional(),
  })
  .strict()
  .refine(...atLeastOneField);

export const createApiServiceEndpointInputSchema = z
  .object({
    method: z.enum(apiServiceMethods),
    path: endpointPathSchema,
    description: descriptionSchema.default(""),
    retry_safe: z.boolean().default(false),
    enabled: z.boolean().default(true),
    default_rpm_limit: modelDefaultRpmLimitSchema.default(null),
  })
  .strict();

export const updateApiServiceEndpointInputSchema = z
  .object({
    description: descriptionSchema.optional(),
    retry_safe: z.boolean().optional(),
    enabled: z.boolean().optional(),
    default_rpm_limit: modelDefaultRpmLimitSchema.optional(),
  })
  .strict()
  .refine(...atLeastOneField);

export const apiServiceTrialInputSchema = z
  .object({
    api_key: z.string().trim().min(1).max(256),
    service: slugSchema,
    method: z.enum(apiServiceMethods),
    path: z.string().startsWith("/").max(2000),
    query: z.string().max(4000).default(""),
    content_type: z.string().trim().min(1).max(200).default("application/json"),
    body: z.string().max(1_000_000).default(""),
  })
  .strict();

export type ApiServicePrice = {
  readonly currency: string;
  readonly per_call: string | null;
  readonly formula: string | null;
  readonly unit_label: string | null;
};

export type ApiServiceEndpointView = {
  readonly model_id: string;
  readonly public_id: string;
  readonly method: string;
  readonly path: string;
  readonly description: string;
  readonly retry_safe: boolean;
  readonly enabled: boolean;
  readonly default_rpm_limit: number | null;
  readonly prices: readonly ApiServicePrice[];
};

export type ApiServiceView = {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly created_at: string;
  readonly channels: readonly {
    readonly channel_id: string;
    readonly priority: number;
    readonly weight: number;
  }[];
  readonly endpoints: readonly ApiServiceEndpointView[];
};

export type CustomerApiServiceEndpointView = Pick<
  ApiServiceEndpointView,
  "model_id" | "public_id" | "method" | "path" | "description" | "default_rpm_limit" | "prices"
>;

export type CustomerApiServiceView = Pick<ApiServiceView, "slug" | "name" | "description"> & {
  readonly endpoints: readonly CustomerApiServiceEndpointView[];
};
