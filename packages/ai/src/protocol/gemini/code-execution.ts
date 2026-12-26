import { optionalObject, text } from "../../values/errors.ts";
import type { CodeRun } from "../ir/output-details.ts";

type JsonObject = Record<string, unknown>;

export class GeminiCodeRuns {
  private pending: CodeRun[] = [];

  read(part: JsonObject): CodeRun[] | undefined {
    if (part.executableCode) {
      const { id, language, code } = optionalObject(part.executableCode);
      this.pending.push({
        id: text(id) || crypto.randomUUID(),
        language: language === "PYTHON" ? "python" : "other",
        code: text(code),
      });
      return [];
    }
    if (!part.codeExecutionResult) return undefined;
    const { id, outcome, output } = optionalObject(part.codeExecutionResult);
    const index = id ? this.pending.findIndex((run) => run.id === id) : 0;
    const run = this.pending.splice(Math.max(index, 0), 1)[0];
    if (!run) return [];
    return [
      { ...run, output: text(output), ...(outcome === "OUTCOME_OK" ? {} : { failed: true }) },
    ];
  }

  unanswered(): CodeRun[] {
    return this.pending.splice(0);
  }
}

export function geminiCodeParts({ id, language, code, output, failed }: CodeRun): JsonObject[] {
  return [
    {
      executableCode: {
        id,
        language: language === "python" ? "PYTHON" : "LANGUAGE_UNSPECIFIED",
        code,
      },
    },
    ...(output === undefined
      ? []
      : [
          {
            codeExecutionResult: {
              id,
              outcome: failed ? "OUTCOME_FAILED" : "OUTCOME_OK",
              output,
            },
          },
        ]),
  ];
}
