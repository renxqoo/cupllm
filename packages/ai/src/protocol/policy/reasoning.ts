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

export function defaultReasoningFields(
  body: Record<string, unknown>,
  operation: Operation,
): Record<string, unknown> {
  if (operation === "chat") {
    return body.reasoning_effort === undefined && body.thinking === undefined
      ? { reasoning_effort: "medium" }
      : {};
  }
  if (operation === "responses") {
    if (body.reasoning === undefined) return { reasoning: { effort: "medium" } };
    if (isPlainObject(body.reasoning) && body.reasoning.effort === undefined) {
      return { reasoning: copyExact(body.reasoning, { ...body.reasoning, effort: "medium" }) };
    }
    return {};
  }
  if (operation === "messages") {
    if (body.thinking !== undefined) return {};
    if (body.output_config === undefined) return { output_config: { effort: "medium" } };
    if (isPlainObject(body.output_config) && body.output_config.effort === undefined) {
      return {
        output_config: copyExact(body.output_config, { ...body.output_config, effort: "medium" }),
      };
    }
    return {};
  }
  if (operation === "gemini") {
    const hasCamel = body.generationConfig !== undefined;
    const hasSnake = body.generation_config !== undefined;
    if (hasCamel && hasSnake) return {};
    if (hasSnake) {
      if (!isPlainObject(body.generation_config)) return {};
      const gen = body.generation_config;
      if (gen.thinkingConfig !== undefined || gen.thinking_config !== undefined) return {};
      return {
        generation_config: copyExact(gen, {
          ...gen,
          thinking_config: { thinking_level: "MEDIUM" },
        }),
      };
    }
    if (hasCamel && !isPlainObject(body.generationConfig)) return {};
    const gen = isPlainObject(body.generationConfig) ? body.generationConfig : {};
    if (gen.thinkingConfig !== undefined || gen.thinking_config !== undefined) return {};
    const nextGen = { ...gen, thinkingConfig: { thinkingLevel: "MEDIUM" } };
    return {
      generationConfig: isPlainObject(body.generationConfig)
        ? copyExact(body.generationConfig, nextGen)
        : nextGen,
    };
  }
  return {};
}
