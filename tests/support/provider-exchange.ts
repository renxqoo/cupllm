import {
  compileProviderBinding,
  prepareUpstreamRequest,
  type DeclarativeProvider,
  type RequestSigner,
} from "../../packages/ai/src/index.ts";
import {
  createProviderUnaryBody,
  inspectProviderUnaryResponse,
} from "../../packages/ai/src/provider/unary-response.ts";
import type { Operation } from "../../packages/ai/src/values/index.ts";

type BindingOptions = Parameters<typeof compileProviderBinding>[1];

type ProviderExchange = {
  resolved: DeclarativeProvider;
  baseUrl: string;
  operation: Operation;
  upstreamModel: string;
  stream: boolean;
  clientBody: Record<string, unknown>;
  routeAdapterOverrides?: BindingOptions["routeAdapterOverrides"];
  requestPolicy?: BindingOptions["requestPolicy"];
};

const signer: RequestSigner = {
  staticHeader: () => ({ name: "authorization", value: "Bearer test", valid: true }),
  sign: async () => {},
};

export async function prepareProviderExchange(options: ProviderExchange) {
  let body: Record<string, unknown> = {};
  const request = await prepareUpstreamRequest({
    binding: compileProviderBinding(options.resolved, {
      baseUrl: options.baseUrl,
      upstreamModel: options.upstreamModel,
      channelAdapterConfig: undefined,
      routeAdapterOverrides: options.routeAdapterOverrides,
      requestPolicy: options.requestPolicy,
    }),
    signer,
    operation: options.operation,
    clientBody: options.clientBody,
    isStream: options.stream,
    onPreparedJson: (prepared) => {
      body = prepared;
    },
    signal: new AbortController().signal,
  });
  return { request, body };
}

export async function answerProviderExchange(
  options: ProviderExchange,
  response: { status: number; body: Record<string, unknown> },
) {
  const { request } = await prepareProviderExchange(options);
  const { error } = inspectProviderUnaryResponse(request, response);
  if (error) throw new Error(`Unexpected provider error ${error.retry_kind}`);
  const unary = createProviderUnaryBody(request, response.body, options.clientBody);
  const usage = unary.readUsage(options.operation);
  const model = options.clientBody.model;
  const clientModel = typeof model === "string" ? model : options.upstreamModel;
  return { usage, body: unary.render(options.operation, clientModel, usage).body };
}
