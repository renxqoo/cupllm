import { expect, test } from "bun:test";
import type { DocumentSourceKind, Protocol } from "../../values/vocabulary.ts";
import type { ConversionMode } from "../ir/request.ts";
import { decodeRequest, encodeRequest } from "../convert/request.ts";

type Json = Record<string, unknown>;

const loss = expect.objectContaining({ status: 422, code: "conversion_loss" });
const pdf = "JVBERi0xLjQ=";
const pdfUrl = "https://files.example/report.pdf";
const all: DocumentSourceKind[] = ["data", "url"];

function convert(
  source: Protocol,
  target: Protocol,
  body: Json,
  {
    mode = "compat",
    documentInput = all,
  }: { mode?: ConversionMode; documentInput?: DocumentSourceKind[] } = {},
) {
  const droppedFields: string[] = [];
  const request = decodeRequest(body, source, { mode });
  const payload = encodeRequest(request, target, "m", { mode, droppedFields, documentInput });
  return { payload, droppedFields };
}

const inlineRequests: Record<Protocol, Json> = {
  chat: {
    messages: [
      {
        role: "user",
        content: [
          {
            type: "file",
            file: { filename: "report.pdf", file_data: `data:application/pdf;base64,${pdf}` },
          },
        ],
      },
    ],
  },
  responses: {
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_file",
            filename: "report.pdf",
            file_data: `data:application/pdf;base64,${pdf}`,
          },
        ],
      },
    ],
  },
  messages: {
    max_tokens: 9,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "report.pdf",
            source: { type: "base64", media_type: "application/pdf", data: pdf },
          },
        ],
      },
    ],
  },
  gemini: {
    contents: [
      { role: "user", parts: [{ inlineData: { mimeType: "application/pdf", data: pdf } }] },
    ],
  },
};

function userContent(target: Protocol, payload: Json): unknown {
  const turns = (payload.messages ?? payload.input ?? payload.contents) as Json[];
  expect(turns).toHaveLength(1);
  return turns[0]!.content ?? turns[0]!.parts;
}

function inlineExpected(target: Protocol, title: string | undefined): Json[] {
  const url = `data:application/pdf;base64,${pdf}`;
  switch (target) {
    case "chat":
      return [{ type: "file", file: { filename: title ?? "document.pdf", file_data: url } }];
    case "responses":
      return [{ type: "input_file", filename: title ?? "document.pdf", file_data: url }];
    case "messages":
      return [
        {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: pdf },
          ...(title ? { title } : {}),
        },
      ];
    case "gemini":
      return [
        ...(title ? [{ text: `Document: ${title}` }] : []),
        { inlineData: { mimeType: "application/pdf", data: pdf } },
      ];
  }
}

for (const source of ["chat", "responses", "messages", "gemini"] as const)
  for (const target of ["chat", "responses", "messages", "gemini"] as const)
    if (source !== target)
      test(`symptom: an inline PDF cannot be sent from ${source} to ${target}`, () => {
        const { payload, droppedFields } = convert(source, target, inlineRequests[source], {
          mode: "strict",
        });
        expect(userContent(target, payload)).toEqual(
          inlineExpected(target, source === "gemini" ? undefined : "report.pdf"),
        );
        expect(droppedFields).toEqual([]);
      });

test("symptom: a remote PDF link cannot reach providers that fetch URLs", () => {
  const body = {
    input: [{ role: "user", content: [{ type: "input_file", file_url: pdfUrl }] }],
  };
  expect(userContent("messages", convert("responses", "messages", body).payload)).toEqual([
    { type: "document", source: { type: "url", url: pdfUrl } },
  ]);
  expect(userContent("gemini", convert("responses", "gemini", body).payload)).toEqual([
    { fileData: { mimeType: "application/pdf", fileUri: pdfUrl } },
  ]);
  expect(() => convert("responses", "chat", body)).toThrow(loss);
});

test("a PDF is refused when the provider has not declared that kind of document input", () => {
  expect(() => convert("messages", "chat", inlineRequests.messages, { documentInput: [] })).toThrow(
    loss,
  );
  expect(() =>
    convert("messages", "chat", inlineRequests.messages, { documentInput: ["url"] }),
  ).toThrow(loss);
  convert("messages", "chat", inlineRequests.messages, { documentInput: ["data"] });
});

test("a file stored at one provider is never referenced at another", () => {
  const bodies: [Protocol, Protocol, Json][] = [
    [
      "chat",
      "messages",
      { messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file-1" } }] }] },
    ],
    [
      "responses",
      "messages",
      { input: [{ role: "user", content: [{ type: "input_file", file_id: "file-1" }] }] },
    ],
    [
      "messages",
      "responses",
      {
        max_tokens: 9,
        messages: [
          { role: "user", content: [{ type: "document", source: { type: "file", file_id: "f" } }] },
        ],
      },
    ],
    [
      "gemini",
      "messages",
      {
        contents: [
          {
            role: "user",
            parts: [
              {
                fileData: {
                  mimeType: "application/pdf",
                  fileUri: "https://generativelanguage.googleapis.com/v1beta/files/abc",
                },
              },
            ],
          },
        ],
      },
    ],
  ];
  for (const [source, target, body] of bodies)
    expect(() => convert(source, target, body), source).toThrow(loss);
});

test("symptom: a plain-text document fails on a provider without document input", () => {
  const body = {
    max_tokens: 9,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            title: "Notes",
            source: { type: "text", media_type: "text/plain", data: "alpha" },
          },
          { type: "text", text: "summarise" },
        ],
      },
    ],
  };
  const { payload } = convert("messages", "chat", body, { documentInput: [] });
  expect(userContent("chat", payload)).toEqual([
    { type: "text", text: "Document: Notes\n\nalpha" },
    { type: "text", text: "summarise" },
  ]);
});

test("a document with unreadable data or an unsupported type is rejected", () => {
  const document = (media_type: string, data: string) => ({
    max_tokens: 9,
    messages: [
      {
        role: "user",
        content: [{ type: "document", source: { type: "base64", media_type, data } }],
      },
    ],
  });
  expect(() => convert("messages", "chat", document("application/zip", pdf))).toThrow(loss);
  expect(() => convert("messages", "chat", document("application/pdf", "%%%"))).toThrow(loss);
  expect(() => convert("messages", "chat", document("text/plain", "/////w=="))).toThrow(loss);
});

test("symptom: a PDF returned by a tool fails instead of reaching the model", () => {
  const body = {
    max_tokens: 9,
    messages: [
      { role: "user", content: "read" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "page 1" },
              {
                type: "document",
                source: { type: "base64", media_type: "application/pdf", data: pdf },
              },
            ],
          },
        ],
      },
    ],
  };
  const responses = convert("messages", "responses", body).payload.input as Json[];
  expect(responses.at(-1)).toEqual({
    type: "function_call_output",
    call_id: "t1",
    output: [
      { type: "input_text", text: "page 1" },
      {
        type: "input_file",
        filename: "document.pdf",
        file_data: `data:application/pdf;base64,${pdf}`,
      },
    ],
  });
  const chat = convert("messages", "chat", body);
  const messages = chat.payload.messages as Json[];
  expect(messages.at(-2)).toEqual({ role: "tool", tool_call_id: "t1", content: "page 1" });
  expect(messages.at(-1)).toMatchObject({
    role: "user",
    content: [{ type: "text" }, { type: "file" }],
  });
  expect(chat.droppedFields).toEqual(["function_call_output.image_role"]);
});

test("symptom: a remote image link fails on Gemini", () => {
  const body = (url: string) => ({
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }],
  });
  for (const [url, mimeType] of [
    ["https://cdn.example/a.png?sig=1", "image/png"],
    ["https://cdn.example/b.JPG", "image/jpeg"],
    ["https://cdn.example/c.webp#x", "image/webp"],
  ])
    expect(
      userContent("gemini", convert("chat", "gemini", body(url!), { mode: "strict" }).payload),
    ).toEqual([{ fileData: { mimeType, fileUri: url } }]);
  expect(() => convert("chat", "gemini", body("file:///etc/passwd"))).toThrow(loss);
});

test("symptom: an image returned by a tool fails on Gemini", () => {
  const body = {
    max_tokens: 9,
    messages: [
      { role: "user", content: "look" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "snap", input: {} }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: [
              { type: "text", text: "captured" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
              },
            ],
          },
        ],
      },
    ],
  };
  const { payload, droppedFields } = convert("messages", "gemini", body);
  const last = (payload.contents as { role: string; parts: Json[] }[]).at(-1)!;
  expect(last.role).toBe("user");
  expect(last.parts).toHaveLength(3);
  expect(last.parts[0]).toEqual({
    functionResponse: { id: "t1", name: "snap", response: { result: "captured" } },
  });
  expect(String(last.parts[1]!.text)).toContain("snap");
  expect(last.parts[2]).toEqual({ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } });
  expect(droppedFields).toEqual(["function_call_output.image_role"]);
  expect(() => convert("messages", "gemini", body, { mode: "strict" })).toThrow(loss);
});

test("symptom: a system message in the middle of a conversation fails on Messages and Gemini", () => {
  const body = {
    messages: [
      { role: "system", content: "base" },
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "system", content: "be brief" },
      { role: "user", content: "c" },
    ],
  };
  const messages = convert("chat", "messages", body);
  expect(messages.payload.system).toBe("base");
  expect(messages.payload.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "a" }] },
    { role: "assistant", content: [{ type: "text", text: "b" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "[System message]\nbe brief" },
        { type: "text", text: "c" },
      ],
    },
  ]);
  expect(messages.droppedFields).toEqual(["message.system_position"]);
  const gemini = convert("chat", "gemini", body);
  expect((gemini.payload.contents as Json[]).at(-1)).toEqual({
    role: "user",
    parts: [{ text: "[System message]\nbe brief" }, { text: "c" }],
  });
  for (const target of ["messages", "gemini"] as const)
    expect(() => convert("chat", target, body, { mode: "strict" })).toThrow(loss);
});

test("a system message between a tool call and its results waits until every result is sent", () => {
  const call = (id: string) => ({ id, type: "function", function: { name: "f", arguments: "{}" } });
  const { payload } = convert("chat", "messages", {
    messages: [
      { role: "user", content: "a" },
      { role: "assistant", content: null, tool_calls: [call("t1"), call("t2")] },
      { role: "system", content: "note" },
      { role: "tool", tool_call_id: "t1", content: "1" },
      { role: "tool", tool_call_id: "t2", content: "2" },
    ],
  });
  const turns = payload.messages as { role: string; content: Json[] }[];
  expect(turns.map((turn) => [turn.role, turn.content.map((part) => part.type)])).toEqual([
    ["user", ["text"]],
    ["assistant", ["tool_use", "tool_use"]],
    ["user", ["tool_result", "tool_result", "text"]],
  ]);
});
