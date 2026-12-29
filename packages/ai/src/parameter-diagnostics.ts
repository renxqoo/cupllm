import { type ConversionMode } from "./protocol/ir/request.ts";
import { isKnownRequestParameter } from "./protocol/policy/fields.ts";
import { StaticProfileValidationError } from "./provider/request-validation.ts";
import { ModelError } from "./values/errors.ts";
import { isConversationalOperation, type Operation, type Protocol } from "./values/vocabulary.ts";

export class ProviderParameterError extends ModelError {
  constructor(
    error: ModelError,
    readonly diagnostic: string,
    readonly relaxableStaticProfile = false,
  ) {
    super(error.status, error.code, error.message, { cause: error });
  }
}

export function isRelaxableStaticProfileError(error: unknown): boolean {
  return error instanceof ProviderParameterError && error.relaxableStaticProfile;
}

export function annotateProviderParameterError(
  error: unknown,
  source: Operation,
  target: Protocol | null,
  revision: string,
  stage: "request_prepare" | "outbound_validation",
  rejectedField?: string,
  extraKnownFields?: readonly string[],
  conversionMode: ConversionMode = "strict",
): unknown {
  if (
    !target ||
    !isConversationalOperation(source) ||
    !(error instanceof ModelError) ||
    error instanceof ProviderParameterError
  )
    return error;
  const field =
    rejectedField ??
    /^(?:Conflicting request parameter |Invalid request parameter |Route model policy cannot accept |Provider request cannot preserve aliased parameter )([A-Za-z0-9_.-]{1,128})$/.exec(
      error.message,
    )?.[1] ??
    (error.message.endsWith("explicit thinking disable") ? "thinking" : undefined);
  if (
    error.code !== "conversion_loss" &&
    error.code !== "unsupported_capability" &&
    !(error.code === "invalid_request" && field)
  )
    return error;
  const root = field?.split(".")[0];
  const safeField =
    root && isKnownRequestParameter(root, extraKnownFields) ? `; field=${root}` : "";
  const relaxableStaticProfile =
    stage === "outbound_validation" &&
    source === target &&
    conversionMode === "compat" &&
    error instanceof StaticProfileValidationError;
  return new ProviderParameterError(
    error,
    `Parameter compatibility; source=${source}; target=${target}; revision=${revision}; stage=${stage}${safeField}`,
    relaxableStaticProfile,
  );
}
