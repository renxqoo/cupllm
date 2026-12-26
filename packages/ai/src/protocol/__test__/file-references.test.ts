import { describe, expect, test } from "bun:test";
import { collectFileReferences } from "../shared/file-references.ts";

const user = (...content: unknown[]) => ({ messages: [{ role: "user", content }] });
const input = (...content: unknown[]) => ({ input: [{ role: "user", content }] });

describe("references that make a provider read a stored file", () => {
  for (const [name, body, id, readByModel] of [
    [
      "Claude document",
      user({ type: "document", source: { type: "file", file_id: "f1" } }),
      "f1",
      true,
    ],
    [
      "Claude image inside a tool result",
      user({
        type: "tool_result",
        content: [{ type: "image", source: { type: "file", file_id: "f1" } }],
      }),
      "f1",
      true,
    ],
    ["Claude sandbox upload", user({ type: "container_upload", file_id: "f1" }), "f1", false],
    ["Chat file", user({ type: "file", file: { file_id: "f1" } }), "f1", true],
    ["Responses file", input({ type: "input_file", file_id: "f1" }), "f1", true],
    ["Responses image", input({ type: "input_image", file_id: "f1" }), "f1", true],
    [
      "Responses tool output",
      {
        input: [{ type: "function_call_output", output: [{ type: "input_file", file_id: "f1" }] }],
      },
      "f1",
      true,
    ],
    [
      "code interpreter files",
      { tools: [{ type: "code_interpreter", container: { type: "auto", file_ids: ["f1"] } }] },
      "f1",
      false,
    ],
    ["batch input", { input_file_id: "f1" }, "f1", false],
    ["multipart array field", { "file_ids[]": "f1" }, "f1", false],
    [
      "Gemini Files URI",
      {
        contents: [
          {
            parts: [
              {
                fileData: {
                  fileUri: "https://generativelanguage.googleapis.com/v1beta/files/abc?alt=media",
                },
              },
            ],
          },
        ],
      },
      "files/abc",
      true,
    ],
    [
      "Gemini file inside a function response",
      {
        contents: [
          {
            parts: [
              {
                function_response: {
                  parts: [{ file_data: { file_uri: "https://x/v1/files/abc" } }],
                },
              },
            ],
          },
        ],
      },
      "files/abc",
      true,
    ],
  ] as const)
    test(name, () => {
      expect(collectFileReferences(body)).toEqual([{ id, readByModel }]);
    });

  test("a file used in the sandbox and in the prompt counts as read by the model", () => {
    const body = user(
      { type: "document", source: { type: "file", file_id: "f1" } },
      { type: "container_upload", file_id: "f1" },
    );
    expect(collectFileReferences(body)).toEqual([{ id: "f1", readByModel: true }]);
  });
});

describe("a request cannot hide a stored file from the ownership check", () => {
  for (const type of ["tool_use", "server_tool_use", "code_execution_output"])
    test(`a top-level type of ${type}`, () => {
      const body = { type, ...input({ type: "input_file", file_id: "f1" }) };
      expect(collectFileReferences(body)).toEqual([{ id: "f1", readByModel: true }]);
    });

  for (const uri of [
    "https://host.test/v1beta/files/abc",
    "https://host.test/v1beta/%66iles/abc",
    "https://host.test/v1beta/%2566iles/abc",
    "https://host.test/v1beta//files//abc",
    "https://host.test/v1beta/x/../files/abc",
    "https://host.test/V1BETA/FILES/abc",
    "https:\\\\host.test\\v1beta\\files\\abc",
    " https://host.test/v1beta/fi\nles/abc ",
    "https://host.test/v1beta/files/%61bc?alt=media#x",
    "files/abc",
    "/files/abc",
    "//host.test/v1beta/files/abc",
  ])
    test(`the file URI ${JSON.stringify(uri)}`, () => {
      const body = { contents: [{ parts: [{ fileData: { fileUri: uri } }] }] };
      expect(collectFileReferences(body)).toEqual([{ id: "files/abc", readByModel: true }]);
    });
});

test("customer data that merely contains a file_id field is not treated as a reference", () => {
  const data = { file_id: "row-7" };
  expect(
    collectFileReferences({
      metadata: data,
      tools: [{ name: "get", input_schema: { default: data }, input_examples: [data] }],
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "get", input: data }] },
        {
          role: "assistant",
          content: [
            {
              type: "bash_code_execution_tool_result",
              content: { content: [{ type: "bash_code_execution_output", file_id: "old" }] },
            },
          ],
        },
        { role: "user", content: JSON.stringify(data) },
      ],
      input: [
        {
          role: "assistant",
          content: [{ type: "output_text", text: "x", annotations: [{ file_id: "old" }] }],
        },
      ],
      contents: [
        {
          parts: [
            { functionCall: { args: data } },
            { functionResponse: { response: data } },
            { fileData: { fileUri: "https://example.com/files/report.pdf" } },
          ],
        },
      ],
    }),
  ).toEqual([]);
});

test.each(["tool_use", "server_tool_use", "mcp_tool_use"])(
  "property: %s business data never turns into a provider file reference",
  (type) => {
    for (const input of [{ file_id: "business" }, { nested: { file_ids: ["one", "two"] } }]) {
      const body = user(
        { type, input },
        { type: "document", source: { type: "file", file_id: "real" } },
      );
      expect(collectFileReferences(body)).toEqual([{ id: "real", readByModel: true }]);
    }
  },
);

test.each(["files", "v1/files", "prefix/v1beta/files"])(
  "property: Cloud Storage object paths containing %s stay distinct from Gemini Files",
  (path) => {
    const parts = [`gs://bucket/${path}/doc`, "https://upstream.test/v1/files/real"].map(
      (fileUri) => ({ fileData: { fileUri } }),
    );
    expect(collectFileReferences({ contents: [{ parts }] })).toEqual([
      { id: "files/real", readByModel: true },
    ]);
  },
);
