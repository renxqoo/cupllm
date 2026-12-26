import { isPlainObject, optionalObject, text } from "../../values/errors.ts";
import type { CodeRun, GeneratedFile } from "../ir/output-details.ts";
import { readCodeOutputFiles } from "../shared/generated-files.ts";
import { parseProviderJson, stringifyExact } from "../wire/json.ts";
import { convertedCallId } from "./search.ts";

type JsonObject = Record<string, unknown>;

export const codeExecutionName = "code_execution";

const callNames = new Set([codeExecutionName, "bash_code_execution", "text_editor_code_execution"]);
const resultType = /^(?:bash_|text_editor_)?code_execution_tool_result$/;

export function isCodeExecutionTool(type: unknown): boolean {
  return /^code_execution(?:_\d{8})?$/.test(String(type));
}

export function isServerToolBlock({ type }: JsonObject): boolean {
  return (
    type === "server_tool_use" || (type !== "tool_result" && String(type).endsWith("_tool_result"))
  );
}

export function isCodeExecutionCall(block: JsonObject): boolean {
  return block.type === "server_tool_use" && callNames.has(String(block.name));
}

export function isCodeExecutionResult(block: JsonObject): boolean {
  return resultType.test(String(block.type));
}

function readResult(raw: unknown): Pick<CodeRun, "output" | "failed"> {
  const result = optionalObject(raw);
  const { stdout, stderr, content, lines, error_code: error, return_code: code } = result;
  const output = [
    stdout,
    stderr,
    content,
    Array.isArray(lines) ? lines.join("\n") : undefined,
    error,
  ].filter((value) => typeof value === "string" && value);
  const failed = typeof error === "string" || (typeof code === "number" && code !== 0);
  return { output: output.join("\n"), ...(failed ? { failed } : {}) };
}

export class MessagesCodeRuns {
  private readonly pending = new Map<string, CodeRun>();

  call(block: JsonObject, input: string | undefined): void {
    const { id, name } = block;
    const parsed = input ? parseProviderJson(input) : block.input;
    const args = isPlainObject(parsed) ? parsed : {};
    const key = text(id);
    this.pending.set(key, {
      id: key,
      language: name === codeExecutionName ? "python" : "other",
      code:
        name === codeExecutionName
          ? text(args.code)
          : name === "bash_code_execution"
            ? text(args.command)
            : stringifyExact(args),
    });
  }

  files(block: JsonObject): GeneratedFile[] {
    const { content } = optionalObject(block.content);
    return readCodeOutputFiles(content, text(block.tool_use_id));
  }

  result(block: JsonObject): CodeRun[] {
    const key = text(block.tool_use_id);
    const run = this.pending.get(key);
    if (!run) return [];
    this.pending.delete(key);
    return [{ ...run, ...readResult(block.content) }];
  }

  unanswered(): CodeRun[] {
    const runs = [...this.pending.values()];
    this.pending.clear();
    return runs;
  }
}

export function messagesFileBlocks(files: readonly GeneratedFile[]): [JsonObject, JsonObject] {
  const call = convertedCallId(files[0]!.id);
  return [
    { type: "server_tool_use", id: call, name: "bash_code_execution", input: { command: "" } },
    {
      type: "bash_code_execution_tool_result",
      tool_use_id: call,
      content: {
        type: "bash_code_execution_result",
        stdout: "",
        stderr: "",
        return_code: 0,
        content: files.map(({ id, container }) => ({
          type: "bash_code_execution_output",
          file_id: id,
          container_id: container,
        })),
      },
    },
  ];
}

export function messagesCodeBlocks({ id, language, code, output, failed }: CodeRun): JsonObject[] {
  const call = convertedCallId(id);
  const python = language === "python";
  const kind = python ? "code_execution" : "bash_code_execution";
  return [
    {
      type: "server_tool_use",
      id: call,
      name: kind,
      input: python ? { code } : { command: code },
    },
    ...(output === undefined
      ? []
      : [
          {
            type: `${kind}_tool_result`,
            tool_use_id: call,
            content: {
              type: `${kind}_result`,
              stdout: failed ? "" : output,
              stderr: failed ? output : "",
              return_code: failed ? 1 : 0,
              content: [],
            },
          },
        ]),
  ];
}
