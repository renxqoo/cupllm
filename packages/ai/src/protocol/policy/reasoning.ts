import { copyExact } from "../wire/json.ts";
import { isPlainObject, optionalObject } from "../../values/errors.ts";
import { type Operation, type Protocol } from "../../values/vocabulary.ts";

export function wireReasoningEffort(
  protocol: Exclude<Protocol, "gemini">,
  body: Record<string, unknown>,
): unknown {
  if (protocol === "chat") return body.reasoning_effort;
  if (protocol === "responses") return optionalObject(body.reasoning).effort;
  return optionalObject(body.output_config).effort;
}

function unset(value: unknown): boolean {
  return value === undefined || value === null;
}

export function defaultReasoningFields(
  body: Record<string, unknown>,
  operation: Operation,
): Record<string, unknown> {
  if (operation === "chat") {
    return unset(body.reasoning_effort) && unset(body.thinking)
      ? { reasoning_effort: "medium" }
      : {};
  }
  if (operation === "responses") {
    if (unset(body.reasoning)) return { reasoning: { effort: "medium" } };
    if (isPlainObject(body.reasoning) && unset(body.reasoning.effort)) {
      return { reasoning: copyExact(body.reasoning, { ...body.reasoning, effort: "medium" }) };
    }
    return {};
  }
  if (operation === "messages") {
    if (!unset(body.thinking)) return {};
    if (unset(body.output_config)) return { output_config: { effort: "medium" } };
    if (isPlainObject(body.output_config) && unset(body.output_config.effort)) {
      return {
        output_config: copyExact(body.output_config, { ...body.output_config, effort: "medium" }),
      };
    }
    return {};
  }
  if (operation === "gemini") {
    const hasCamel = !unset(body.generationConfig);
    const hasSnake = !unset(body.generation_config);
    if (hasCamel && hasSnake) return {};
    if (hasSnake) {
      if (!isPlainObject(body.generation_config)) return {};
      const gen = body.generation_config;
      if (!unset(gen.thinkingConfig) || !unset(gen.thinking_config)) return {};
      return {
        generation_config: copyExact(gen, {
          ...gen,
          thinking_config: { thinking_level: "MEDIUM" },
        }),
      };
    }
    if (hasCamel && !isPlainObject(body.generationConfig)) return {};
    const gen = isPlainObject(body.generationConfig) ? body.generationConfig : {};
    if (!unset(gen.thinkingConfig) || !unset(gen.thinking_config)) return {};
    const nextGen = { ...gen, thinkingConfig: { thinkingLevel: "MEDIUM" } };
    return {
      generationConfig: isPlainObject(body.generationConfig)
        ? copyExact(body.generationConfig, nextGen)
        : nextGen,
    };
  }
  return {};
}
