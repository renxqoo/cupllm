import { expect, test } from "bun:test";
import type { RequestNotice } from "@gateway/contracts";
import { keepsRequestLog } from "../request-log-writer.ts";

const answered = (notices: RequestNotice[], http_status = 200) => ({
  http_status,
  error_code: null,
  notices,
});

test.each([
  ["an ordinary answer", "errors_only", answered([]), false],
  ["a failed request", "errors_only", answered([], 502), true],
  ["a repaired answer", "errors_only", answered([{ code: "repaired_event" }]), true],
  [
    "an answer that only dropped request fields",
    "errors_only",
    answered([{ code: "request_fields_dropped", detail: "seed" }]),
    false,
  ],
  ["a repaired answer with logging off", "off", answered([{ code: "repaired_event" }]), false],
  ["an ordinary answer with full logging", "full", answered([]), true],
] as const)("%s in mode %s", (_name, mode, entry, kept) => {
  expect(keepsRequestLog(mode, { ...entry, notices: [...entry.notices] })).toBe(kept);
});
