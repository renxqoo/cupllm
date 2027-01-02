import { describe, expect, test } from "bun:test";
import { emptyOverrides, frame } from "../../../../../tests/support/provider-stream.ts";
import { createProviderStream, inspectMeteredRequestSignals } from "../../index.ts";
import { conversationItem } from "../responses/stored.ts";
import { extractUsage } from "../usage/usage.ts";
import { publicUsage } from "../usage/public.ts";

type Signals = ReturnType<typeof inspectMeteredRequestSignals>;

const limits = ({ hostedTools, hostedToolLimits }: Signals) => ({
  tools: [...hostedTools].sort(),
  limits: hostedToolLimits,
});
const search = (max_uses?: number) => ({
  type: "web_search_20250305",
  name: "web_search",
  max_uses,
});
const fetchTool = (max_uses?: number) => ({
  type: "web_fetch_20260318",
  name: "web_fetch",
  max_uses,
});

describe("reservation limits", () => {
  test("each Claude tool keeps its own max_uses, and one without a limit stays open", () => {
    const read = (tools: object[]) => limits(inspectMeteredRequestSignals({ tools }, "messages"));
    expect(read([search(3), fetchTool(4)])).toEqual({
      tools: ["web_fetch_calls", "web_search_calls"],
      limits: { perDimension: { web_search_calls: 3, web_fetch_calls: 4 } },
    });
    expect(read([search(3), fetchTool()]).limits).toEqual({
      perDimension: { web_search_calls: 3 },
    });
    expect(read([fetchTool(), fetchTool(2)]).limits).toBeUndefined();
  });

  test("max_tool_calls does not lower the reservation when MCP tools are present", () => {
    const read = (tools: object[]) =>
      limits(inspectMeteredRequestSignals({ tools, max_tool_calls: 2 }, "responses"));
    expect(read([{ type: "web_search" }]).limits).toEqual({ perDimension: {}, total: 2 });
    expect(read([{ type: "web_search" }, { type: "mcp", server_label: "a" }])).toEqual({
      tools: ["mcp_calls", "web_search_calls"],
      limits: undefined,
    });
  });

  test("MCP servers that cannot run need no price, and a malformed list is refused", () => {
    const servers = [{ type: "url", url: "https://mcp.example.com", name: "a" }];
    const read = (body: Record<string, unknown>) => inspectMeteredRequestSignals(body, "messages");
    expect(read({ mcp_servers: servers, tool_choice: { type: "none" } }).hostedTools.size).toBe(0);
    expect(read({ mcp_servers: null }).hostedTools.size).toBe(0);
    expect(read({ mcp_servers: servers }).hostedTools.size).toBe(1);
    expect(read({ mcp_servers: { url: "x" } }).hasUnknownServerTool).toBe(true);
  });
});

test("listing tools and asking for approval are not MCP calls, and a failed call is", () => {
  const usage = { input_tokens: 1, output_tokens: 1 };
  const items = (...output: object[]) => extractUsage({ output, usage }, "openai")?.mcp_calls;
  expect(items({ type: "mcp_list_tools" }, { type: "mcp_approval_request" })).toBeUndefined();
  expect(items({ type: "mcp_call", id: "a", status: "failed" }, { type: "mcp_call" })).toBe("2");
});

test("a call count from an alias must agree with the calls in the answer", () => {
  const read = (mcp_calls: number) =>
    extractUsage(
      { output: [{ type: "mcp_call" }], usage: { input_tokens: 1, mcp_calls } },
      "openai",
    );
  expect(read(1)?.mcp_calls).toBe("1");
  expect(() => read(2)).toThrow(expect.objectContaining({ code: "usage_alias_conflict" }));
});

test("Messages clients see how many pages were fetched", () => {
  const usage = { input_tokens: "1", output_tokens: "1", web_fetch_calls: "2", mcp_calls: "3" };
  expect(publicUsage(usage, "messages").server_tool_use).toEqual({ web_fetch_requests: 2 });
});

test("symptom: a stored MCP approval request loses the ID its answer refers to", () => {
  const request = { type: "mcp_approval_request", id: "mcpr_1", name: "a", arguments: "{}" };
  expect(conversationItem(request)).toEqual(request);
  expect(conversationItem({ type: "mcp_call", id: "mcp_1" })).toEqual({ type: "mcp_call" });
});

test.each([
  ["pages", -1],
  ["search_units", -1],
  ["web_search_calls", -1],
  ["mcp_calls", 99],
] as const)(
  "property: invalid %s erased independent hosted tool charges from Responses streams",
  (field, value) => {
    const calls = [
      { type: "mcp_call", id: "a" },
      { type: "mcp_call", id: "b" },
      { type: "file_search_call", id: "c" },
    ];
    for (const doneOnly of [true, false]) {
      const stream = createProviderStream({
        source: "responses",
        target: "responses",
        model: "public-model",
        usageDialect: "openai",
        overrides: emptyOverrides,
        upstreamStatus: 200,
        includeChatUsage: false,
      });
      if (doneOnly)
        for (const [output_index, item] of calls.entries())
          stream.consume(frame({ type: "response.output_item.done", output_index, item }), true);
      const response = {
        status: "completed",
        output: doneOnly ? [] : calls,
        usage: { input_tokens: 5, output_tokens: 7, [field]: value },
      };
      const { chunks } = stream.consume(frame({ type: "response.completed", response }), true);
      stream.assertComplete();
      const label = doneOnly ? "done events only" : "terminal snapshot only";
      const usage = stream.billingEvidence().usage;
      expect(stream.usageConflict?.code, label).toBe(
        field === "mcp_calls" ? "usage_alias_conflict" : "invalid_upstream_usage",
      );
      expect(usage, label).toEqual({
        input_tokens: "5",
        output_tokens: "7",
        file_search_calls: "1",
        ...(field !== "mcp_calls" && { mcp_calls: "2" }),
      });
      expect(Buffer.concat([...chunks, ...stream.finalize()]).toString(), label).toContain(
        "response.completed",
      );
    }
  },
);
