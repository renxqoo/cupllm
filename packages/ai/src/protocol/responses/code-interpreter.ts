import { optionalObject, text } from "../../values/errors.ts";
import type { CodeRun, GeneratedFile, GeneratedImage } from "../ir/output-details.ts";
import { convertedContainer } from "../shared/generated-files.ts";

type JsonObject = Record<string, unknown>;

export function isConvertedInterpreterCall(value: unknown): boolean {
  const { type, container_id } = optionalObject(value);
  return type === "code_interpreter_call" && text(container_id).startsWith(convertedContainer);
}

export function readInterpreterCall(item: JsonObject): CodeRun {
  const outputs = Array.isArray(item.outputs) ? item.outputs : [];
  const output = outputs
    .map((raw) => {
      const { type, logs, url } = optionalObject(raw);
      return text(type === "image" ? url : logs);
    })
    .filter(Boolean)
    .join("\n");
  return {
    id: text(item.id),
    language: "python",
    code: text(item.code),
    ...(item.status === "completed" || item.status === "failed" || outputs.length
      ? { output }
      : {}),
    ...(item.status === "failed" ? { failed: true } : {}),
  };
}

export function interpreterCall(run: CodeRun, index: number, status?: "in_progress"): JsonObject {
  const { id, code, output, failed } = run;
  return {
    id: `ci_${index}`,
    type: "code_interpreter_call",
    status: status ?? (failed ? "failed" : output === undefined ? "incomplete" : "completed"),
    container_id: convertedContainer + id.replace(/[^A-Za-z0-9]/g, "_"),
    code,
    outputs: status || output === undefined ? null : [{ type: "logs", logs: output }],
  };
}

export function fileCitation(file: GeneratedFile, position: number): JsonObject {
  return {
    type: "container_file_citation",
    container_id: file.container,
    file_id: file.id,
    filename: file.name,
    start_index: position,
    end_index: position,
  };
}

export function imageCall(image: GeneratedImage | undefined, index: number): JsonObject {
  return {
    id: `ig_${index}`,
    type: "image_generation_call",
    status: image ? "completed" : "in_progress",
    result: image?.data ?? null,
    ...(image ? { output_format: image.mime.replace(/^image\//, "") } : {}),
  };
}
