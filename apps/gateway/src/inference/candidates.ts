import { conversationSeed } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import type { AuthenticatedApiKey } from "../auth.ts";
import type { ServiceCall } from "../services/call.ts";
import type { FilePin } from "../provider-files.ts";
import {
  resolveModelSuffix,
  type DispatchCandidate,
  type GatewayRouter,
  type ParsedRoutingRequest,
} from "../routing.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";

type SelectionInput = {
  readonly router: GatewayRouter;
  readonly snapshot: GatewaySnapshot;
  readonly operation: Operation;
  readonly isStream: boolean;
  readonly routing: ParsedRoutingRequest;
  readonly filePin: FilePin | undefined;
  readonly conversation?: string | undefined;
};

export function conversationIdentity(input: {
  readonly snapshot: GatewaySnapshot;
  readonly apiKey: AuthenticatedApiKey;
  readonly operation: Operation;
  readonly body: Record<string, unknown>;
}): string | undefined {
  const { snapshot, apiKey, operation, body } = input;
  if (!snapshot.settings.sessionKeyAffinityEnabled) return undefined;
  const seed = conversationSeed(operation, body);
  return seed === undefined
    ? undefined
    : new Bun.CryptoHasher("sha256").update(`${apiKey.organizationId}\n${seed}`).digest("hex");
}

export function candidatesForModel(
  input: SelectionInput & { readonly model: CatalogModel; readonly ignorePreferences?: boolean },
): DispatchCandidate[] {
  const { router, snapshot, model, operation, isStream, routing, filePin } = input;
  const selected = router.selectCandidatesForModel({
    model,
    routes: snapshot.routesByModelId.get(model.id) ?? [],
    pricingPlan: snapshot.pricingPlan,
    currencyDecimals: snapshot.currencyDecimals,
    operation,
    isStream,
    strategy: routing.strategy,
    providerPrefs: input.ignorePreferences ? undefined : routing.providerPrefs,
    conversation: input.conversation,
  });
  return filePin
    ? selected.filter(({ channelKey }) => channelKey.id === filePin.channelKeyId)
    : selected;
}

export function selectDispatchCandidates(
  input: SelectionInput & {
    readonly apiKey: AuthenticatedApiKey;
    readonly primaryModel: CatalogModel;
    readonly service: ServiceCall | undefined;
  },
): DispatchCandidate[] {
  const { snapshot, apiKey, primaryModel, operation, routing, filePin } = input;
  const models = input.service
    ? [primaryModel]
    : [routing.primaryModel, ...routing.fallbackModels].flatMap((name) => {
        const { modelName } = resolveModelSuffix(name, snapshot.modelsByPublicId);
        const model = snapshot.modelsByPublicId.get(modelName);
        const usable =
          model &&
          (apiKey.allowedModels === null || apiKey.allowedModels.includes(model.publicId)) &&
          (model.allowedOperations.length === 0 || model.allowedOperations.includes(operation));
        return usable ? [model] : [];
      });
  const candidates = models.flatMap((model) => candidatesForModel({ ...input, model }));
  if (candidates.length > 0) return candidates;
  const routes = snapshot.routesByModelId.get(primaryModel.id) ?? [];
  if (filePin && !routes.some(({ channelId }) => channelId === filePin.channelId))
    throw new GatewayError(
      400,
      "file_model_mismatch",
      `The referenced file is stored with a provider that does not serve ${primaryModel.publicId}. Upload it again with this model`,
    );
  if (
    routing.hasRequestProviderPrefs &&
    models.some(
      (model) => candidatesForModel({ ...input, model, ignorePreferences: true }).length > 0,
    )
  )
    throw new GatewayError(
      404,
      "no_matching_provider",
      `No available provider matches the requested routing policy for model ${primaryModel.publicId}`,
    );
  throw new GatewayError(
    503,
    "no_healthy_channel",
    `No healthy channel available for model ${primaryModel.publicId}`,
  );
}
