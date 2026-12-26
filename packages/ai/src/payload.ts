import { type InputMeasurement } from "./input-measurement.ts";
import { type ThinkingDisplay, type ToolNames } from "./protocol/ir/request.ts";
import { type ResponsesToolBindings } from "./protocol/ir/request.ts";
import { type MergedProviderOverrides } from "./provider/request-config.ts";
import { type DeclarativeProvider } from "./provider/resolved.ts";
import { type ProviderStreamFraming } from "./provider/stream-framing.ts";
import { type ProviderTokenCountPlan } from "./provider/token-count.ts";
import { type Operation, type Protocol, type UsageDialect } from "./values/vocabulary.ts";

export const multipartPaths = {
  transcription: "/v1/audio/transcriptions",
  translation: "/v1/audio/translations",
  image_edits: "/v1/images/edits",
  files: "/v1/files",
} as const;

export function isMultipartOperation(
  operation: Operation,
): operation is keyof typeof multipartPaths {
  return Object.hasOwn(multipartPaths, operation);
}

export type PreparedUpstreamRequest = {
  url: URL;
  headers: Headers | Record<string, string>;
  headersValidated?: boolean;
  body: string | Uint8Array;
  outputLimit?: string | undefined;
  candidates?: number | undefined;
  inputMeasurement?: InputMeasurement;
  tokenCount?: ProviderTokenCountPlan;
  upstreamProtocol: Protocol | null;
  usageDialect: UsageDialect;
  streamFraming: ProviderStreamFraming;
  resolvedProvider: DeclarativeProvider;
  mergedOverrides: MergedProviderOverrides;
  droppedFields: string[];
  parameterAliases?: { source: string; target: string }[];
  eagerInputTools?: ReadonlySet<string>;
  responsesToolBindings?: ResponsesToolBindings;
  toolNames?: ToolNames;
  thinkingDisplay?: ThinkingDisplay;
  audioFormat?: string;
};

export async function encodeMultipart(
  sourceEntries: readonly [string, string | File][],
  upstreamModel: string | undefined,
): Promise<{ contentType: string; bytes: Uint8Array }> {
  const form = new FormData();
  if (upstreamModel !== undefined) form.append("model", upstreamModel);
  for (const [key, value] of sourceEntries) if (key !== "model") form.append(key, value);
  const tmp = new Response(form);
  const contentType = tmp.headers.get("content-type") ?? "multipart/form-data";
  const bytes = new Uint8Array(await tmp.arrayBuffer());
  return { contentType, bytes };
}
