import type { Operation } from "@gateway/ai/values";
import type { AuthenticatedApiKey } from "./auth.ts";
import { startBackgroundResponse } from "./background-responses.ts";
import type { DecodedInferenceRequest, GatewayDeps, StoredTurnPlan } from "./inference/types.ts";
import { registerResponseFiles, registerUploadedFile } from "./provider-files.ts";
import type { DispatchCandidate } from "./routing.ts";
import { attachStoredTurn } from "./stored-responses.ts";

export async function decorateInferenceResponse(input: {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly operation: Operation;
  readonly decoded: DecodedInferenceRequest;
  readonly served: DispatchCandidate | undefined;
  readonly response: Response;
}): Promise<Response> {
  const { deps, apiKey, operation, decoded, served, response: upstreamResponse } = input;
  const owner = served && { deps, apiKey, candidate: served, response: upstreamResponse };
  if (owner && operation === "files") {
    return await registerUploadedFile({
      ...owner,
      entries: decoded.multipartEntries ?? [],
    });
  }
  const response = owner ? await registerResponseFiles(owner) : upstreamResponse;
  if (!decoded.storedTurn) return response;
  return await attachStoredTurn({
    deps,
    apiKey,
    plan: decoded.storedTurn,
    requestInput: decoded.clientBody.input,
    response,
  });
}

export async function launchBackgroundInference(input: {
  readonly deps: GatewayDeps;
  readonly apiKey: AuthenticatedApiKey;
  readonly plan: StoredTurnPlan;
  readonly request: Record<string, unknown>;
  readonly model: string;
  readonly isStream: boolean;
  readonly controller: AbortController;
  readonly track: (done: Promise<void>) => void;
  readonly dispatch: () => Promise<Response>;
  readonly release: (error: unknown) => Promise<void>;
  readonly fail: (error: unknown) => Response;
}): Promise<Response> {
  const { release, fail } = input;
  try {
    return await startBackgroundResponse({
      deps: input.deps,
      apiKey: input.apiKey,
      plan: input.plan,
      request: input.request,
      model: input.model,
      isStream: input.isStream,
      controller: input.controller,
      track: input.track,
      dispatch: () => input.dispatch().catch(fail),
      onStartFailure: async (error) => {
        await release(error);
        fail(error);
      },
    });
  } catch (error) {
    await release(error);
    throw error;
  }
}
