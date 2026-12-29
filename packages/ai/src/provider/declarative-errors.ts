import { ModelError, isPlainObject, optionalObject } from "../values/errors.ts";
import { isNamedStreamFailure, reportsError } from "../protocol/wire/finish.ts";
import type { Usage } from "../values/vocabulary.ts";
import { readUsageQuantity, validateUsageObject } from "../protocol/usage/usage.ts";
import { retainInputEvidence } from "../protocol/usage/input.ts";
import type { ErrorMatchRule, ProviderErrorDiagnostics, UsageAliasRule } from "./config.ts";
import type { ProviderHealthScope, ProviderRetryKind } from "../values/vocabulary.ts";
import { assertSafeFieldPath } from "./guards.ts";
import { getAtPath, literalAtPath, matchesResolvedField } from "./declarative-paths.ts";

const QUOTA_DEPLETED_PATTERN =
  /\b(?:insufficient_quota|quota_exceeded|billing_hard_limit|credit_balance|credit balance is too low|exceeded your current quota|spending limit|insufficient balance|account balance)\b/i;

const AUTH_FAILURE_PATTERN =
  /\b(?:invalid_api_key|authentication_error|invalid_x_api_key|api_key_invalid|expired_api_key|unauthorized|permission_error)\b/i;

export function classifyUpstreamErrorSubcode(
  status: number,
  body: unknown,
): "upstream_quota_depleted" | "auth_error" | "rate_limited_429" | null {
  if (status === 402) return "upstream_quota_depleted";
  const root = optionalObject(body);
  const errObj = optionalObject(root.error ?? root);
  const combined = [
    typeof errObj.code === "string" ? errObj.code : "",
    typeof errObj.type === "string" ? errObj.type : "",
    typeof errObj.status === "string" ? errObj.status : "",
    typeof errObj.message === "string" ? errObj.message : "",
    typeof root.message === "string" ? root.message : "",
  ]
    .filter(Boolean)
    .join(" ");
  if (combined && QUOTA_DEPLETED_PATTERN.test(combined)) {
    return "upstream_quota_depleted";
  }
  if (status === 401 || (status === 403 && (!combined || AUTH_FAILURE_PATTERN.test(combined)))) {
    return "auth_error";
  }
  if (status === 429) return "rate_limited_429";
  return null;
}

export type MatchedProviderError = {
  retry_kind: ProviderRetryKind;
  health_scope?: ProviderHealthScope;
  code?: string | number;
  execution?: "NOT_EXECUTED";
  rule_index?: number;
  message?: string;
  retry_after_ms?: number;
};

export function mergeErrorDiagnostics(
  base: ProviderErrorDiagnostics | undefined,
  override: ProviderErrorDiagnostics | undefined,
): ProviderErrorDiagnostics | undefined {
  if (!base || !override) return override ?? base;
  const merged = { ...base, ...override };
  if (override.code_path && override.code_path !== base.code_path) {
    if (!override.ok_values) delete merged.ok_values;
    if (!override.summaries) delete merged.summaries;
  }
  return merged;
}

export function classifyProviderResponseError(
  status: number,
  body: unknown,
  event?: string,
): MatchedProviderError | null {
  if (!isPlainObject(body)) return null;
  const failed = isNamedStreamFailure(event) || isNamedStreamFailure(body.type);
  const reported = reportsError(body.error) ? body.error : undefined;
  const responseError = optionalObject(body.response).error;
  const rawError =
    reported ?? (failed ? (reportsError(responseError) ? responseError : body) : undefined);
  const error =
    typeof rawError === "string"
      ? { message: rawError }
      : isPlainObject(rawError)
        ? rawError
        : undefined;
  if (!error) return null;
  const classificationBody = rawError === body.error && isPlainObject(rawError) ? body : { error };
  if (classifyUpstreamErrorSubcode(status, classificationBody) === "upstream_quota_depleted")
    return { retry_kind: "quota_depleted" };
  const code = typeof error.code === "string" ? error.code : "";
  const kind = typeof error.type === "string" ? error.type : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (
    status < 300 &&
    ([code, kind].some((value) =>
      ["invalid_api_key", "authentication_error", "expired_api_key", "permission_error"].includes(
        value,
      ),
    ) ||
      (typeof rawError === "string" && AUTH_FAILURE_PATTERN.test(message)))
  )
    return { retry_kind: "auth_error" };
  if (
    (status < 300 || status === 400 || status === 404 || status === 422) &&
    [
      "model_not_found",
      "model_unavailable",
      "unsupported_model",
      "operation_not_supported",
    ].includes(code)
  )
    return { retry_kind: "model_unavailable" };
  return null;
}

export function providerErrorStatus(kind: ProviderRetryKind): 400 | 429 | 502 {
  return kind === "client_error" ? 400 : kind === "rate_limit" ? 429 : 502;
}

export class UpstreamStreamError extends ModelError {
  constructor(
    readonly provider: MatchedProviderError,
    fallbackMessage: string,
  ) {
    super(
      providerErrorStatus(provider.retry_kind),
      "upstream_stream_error",
      provider.message ?? fallbackMessage,
    );
    this.name = "UpstreamStreamError";
  }
}

export type CompiledErrorMatchRule = {
  readonly rule: ErrorMatchRule;
  readonly singleStatus: number | null;
  readonly statusSet: ReadonlySet<number> | null;
  readonly pathParts: readonly string[];
  readonly messagePathParts: readonly string[] | undefined;
  readonly retryAfterPathParts: readonly string[] | undefined;
  readonly inSet: ReadonlySet<string | number> | undefined;
  readonly compiledRegex: RegExp | null | undefined;
  readonly regexError: unknown;
};

export type CompiledUsageAliasRule = {
  readonly rule: UsageAliasRule;
  readonly parentParts: readonly string[];
  readonly leafKey: string;
};

const EMPTY_COMPILED_ERROR_RULES: readonly CompiledErrorMatchRule[] = Object.freeze([]);
const EMPTY_COMPILED_USAGE_ALIASES: readonly CompiledUsageAliasRule[] = Object.freeze([]);
const compiledErrorRulesCache = new WeakMap<
  readonly ErrorMatchRule[],
  readonly CompiledErrorMatchRule[]
>();
const compiledUsageAliasesCache = new WeakMap<
  readonly UsageAliasRule[],
  readonly CompiledUsageAliasRule[]
>();

export function compileErrorRules(
  rules: readonly ErrorMatchRule[],
): readonly CompiledErrorMatchRule[] {
  if (rules.length === 0) return EMPTY_COMPILED_ERROR_RULES;
  const cached = compiledErrorRulesCache.get(rules);
  if (cached && cached.length === rules.length) return cached;
  const compiled: CompiledErrorMatchRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const statuses = rule.when_http_status;
    let singleStatus: number | null = 200;
    let statusSet: ReadonlySet<number> | null = null;
    if (statuses !== undefined) {
      if (statuses.length === 1) {
        singleStatus = statuses[0]!;
      } else {
        singleStatus = null;
        statusSet = new Set(statuses);
      }
    }
    const pathParts = assertSafeFieldPath(rule.path);
    const messagePathParts = rule.message_path ? assertSafeFieldPath(rule.message_path) : undefined;
    const retryAfterPathParts = rule.retry_after_path
      ? assertSafeFieldPath(rule.retry_after_path)
      : undefined;
    const inSet = rule.in !== undefined ? new Set(rule.in) : undefined;
    let compiledRegex: RegExp | null | undefined;
    let regexError: unknown;
    if (rule.regex !== undefined) {
      if (rule.regex.length <= 128) {
        try {
          compiledRegex = new RegExp(rule.regex);
        } catch (err) {
          compiledRegex = null;
          regexError = err;
        }
      } else {
        compiledRegex = null;
      }
    }
    compiled.push({
      rule,
      singleStatus,
      statusSet,
      pathParts,
      messagePathParts,
      retryAfterPathParts,
      inSet,
      compiledRegex,
      regexError,
    });
  }
  compiledErrorRulesCache.set(rules, compiled);
  return compiled;
}

export function compileUsageAliasRules(
  rules: readonly UsageAliasRule[],
): readonly CompiledUsageAliasRule[] {
  if (rules.length === 0) return EMPTY_COMPILED_USAGE_ALIASES;
  const cached = compiledUsageAliasesCache.get(rules);
  if (cached && cached.length === rules.length) return cached;
  const compiled: CompiledUsageAliasRule[] = [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!;
    const parts = assertSafeFieldPath(rule.source_path);
    const leafKey = parts.pop()!;
    compiled.push({ rule, parentParts: parts, leafKey });
  }
  compiledUsageAliasesCache.set(rules, compiled);
  return compiled;
}

export function evaluateCompiledErrorRules(
  httpStatus: number,
  body: unknown,
  compiledRules: readonly CompiledErrorMatchRule[],
  ignoredPath?: string,
): MatchedProviderError | null {
  if (compiledRules.length === 0 || body === null || typeof body !== "object") return null;
  for (let index = 0; index < compiledRules.length; index++) {
    const entry = compiledRules[index]!;
    const { rule, singleStatus, statusSet, pathParts } = entry;
    if (ignoredPath !== undefined && rule.path === ignoredPath) continue;
    if (singleStatus !== null ? httpStatus !== singleStatus : !statusSet!.has(httpStatus)) {
      continue;
    }
    const val = getAtPath(body, pathParts);
    if (val === undefined) continue;
    const exactMatch =
      (rule.equals !== undefined && matchesResolvedField(body, pathParts, val, rule.equals)) ||
      (entry.inSet !== undefined &&
        entry.inSet.has(val as string | number) &&
        matchesResolvedField(body, pathParts, val, val));
    let matched =
      exactMatch ||
      (rule.not_equals !== undefined &&
        val !== null &&
        !matchesResolvedField(body, pathParts, val, rule.not_equals));
    if (!matched && rule.regex !== undefined && typeof val === "string" && val.length <= 4096) {
      if (entry.regexError !== undefined) throw entry.regexError;
      if (entry.compiledRegex !== null && entry.compiledRegex!.test(val)) {
        matched = true;
      }
    }
    if (!matched) continue;
    const msgVal = entry.messagePathParts ? getAtPath(body, entry.messagePathParts) : undefined;
    const raVal = entry.retryAfterPathParts
      ? getAtPath(body, entry.retryAfterPathParts)
      : undefined;
    const rawMs =
      typeof raVal === "number" && Number.isFinite(raVal) && raVal >= 0
        ? Math.round(raVal * 1000)
        : typeof raVal === "string" && /^\d+(?:\.\d+)?$/.test(raVal.trim())
          ? Math.round(Number(raVal.trim()) * 1000)
          : undefined;
    const retryAfterMs = rawMs !== undefined && Number.isFinite(rawMs) ? rawMs : undefined;
    const exactEvidence =
      typeof val !== "number" ||
      (Number.isSafeInteger(val) && literalAtPath(body, pathParts) === undefined);
    const configuredCode = exactMatch || (rule.not_equals !== undefined && typeof val === "number");
    return {
      retry_kind: rule.retry_kind,
      ...(rule.health_scope ? { health_scope: rule.health_scope } : {}),
      ...(configuredCode &&
        exactEvidence &&
        (typeof val === "string" || typeof val === "number") && { code: val }),
      ...(rule.execution === "NOT_EXECUTED" &&
      exactEvidence &&
      rule.regex === undefined &&
      rule.not_equals === undefined &&
      (rule.equals !== undefined || rule.in?.length)
        ? { execution: rule.execution }
        : {}),
      rule_index: index,
      ...(typeof msgVal === "string" && msgVal.length > 0 ? { message: msgVal } : {}),
      ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
    };
  }
  return null;
}

export function evaluateErrorRules(
  httpStatus: number,
  body: unknown,
  rules: readonly ErrorMatchRule[],
  ignoredPath?: string,
): MatchedProviderError | null {
  if (rules.length === 0 || body === null || typeof body !== "object") return null;
  return evaluateCompiledErrorRules(httpStatus, body, compileErrorRules(rules), ignoredPath);
}

function extractCompiledUsageAliases(
  body: unknown,
  compiledRules: readonly CompiledUsageAliasRule[],
): Record<string, string> | null {
  if (compiledRules.length === 0 || body === null || typeof body !== "object") return null;
  let out: Record<string, string> | null = null;
  for (let i = 0; i < compiledRules.length; i++) {
    const { rule, parentParts, leafKey } = compiledRules[i]!;
    const parent = parentParts.length === 0 ? body : getAtPath(body, parentParts);
    if (
      parent === null ||
      typeof parent !== "object" ||
      Array.isArray(parent) ||
      !Object.hasOwn(parent, leafKey)
    )
      continue;
    const value = readUsageQuantity(parent as Record<string, unknown>, leafKey, rule.target);
    if (value === undefined) continue;
    if (out === null) out = {};
    if (out[rule.target] !== undefined && out[rule.target] !== value) {
      throw new ModelError(
        502,
        "usage_alias_conflict",
        `Provider usage alias conflict on ${rule.target}`,
      );
    }
    out[rule.target] = value;
  }
  return out;
}

export function extractUsageAliases(
  body: unknown,
  rules: readonly UsageAliasRule[],
): Record<string, string> | null {
  if (rules.length === 0 || body === null || typeof body !== "object") return null;
  return extractCompiledUsageAliases(body, compileUsageAliasRules(rules));
}

export function mergeUsageWithCompiledAliases(
  baseUsage: Usage | undefined,
  rawBody: Record<string, unknown>,
  compiledRules: readonly CompiledUsageAliasRule[],
): Usage | undefined {
  if (compiledRules.length === 0) return baseUsage;
  const aliasRaw = extractCompiledUsageAliases(rawBody, compiledRules);
  if (!aliasRaw) return baseUsage;
  return mergeUsageSources(baseUsage, validateUsageObject(aliasRaw));
}

export function mergeUsageWithAliases(
  baseUsage: Usage | undefined,
  rawBody: Record<string, unknown>,
  aliasRules: readonly UsageAliasRule[],
): Usage | undefined {
  if (aliasRules.length === 0) return baseUsage;
  const aliasRaw = extractUsageAliases(rawBody, aliasRules);
  if (!aliasRaw) return baseUsage;
  return mergeUsageSources(baseUsage, validateUsageObject(aliasRaw));
}

export function mergeUsageSources(baseUsage?: Usage, aliasUsage?: Usage): Usage | undefined {
  if (!aliasUsage) return baseUsage;
  if (!baseUsage) return aliasUsage;
  const merged: Record<string, string> = { ...(baseUsage as Record<string, string>) };
  for (const [k, v] of Object.entries(aliasUsage)) {
    if (v === undefined) continue;
    if (merged[k] !== undefined && merged[k] !== v) {
      throw new ModelError(502, "usage_alias_conflict", `Provider usage alias conflict on ${k}`);
    }
    merged[k] = v;
  }
  return retainInputEvidence(baseUsage, validateUsageObject(merged));
}
