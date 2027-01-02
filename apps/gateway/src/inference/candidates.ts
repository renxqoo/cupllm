import { conversationSeed } from "@gateway/ai";
import type { Operation } from "@gateway/ai/values";
import { GatewayError } from "@gateway/contracts";
import type { AuthenticatedApiKey } from "../auth.ts";
import type { FilePin } from "../provider-files.ts";
import {
  resolveModelSuffix,
  type DispatchCandidate,
  type GatewayRouter,
  type ParsedRoutingRequest,
} from "../routing.ts";
import type { ServiceCall } from "../services/call.ts";
import type { CatalogModel, GatewaySnapshot } from "../snapshot.ts";
import { resolveActiveFallbackSubsidy } from "../subsidy.ts";

type SelectionInput = {
  readonly router: GatewayRouter;
  readonly snapshot: GatewaySnapshot;
  readonly operation: Operation;
  readonly isStream: boolean;
  readonly routing: ParsedRoutingRequest;
  readonly filePin: FilePin | undefined;
};

export function candidatesForModel(
  input: SelectionInput & {
    readonly model: CatalogModel;
    readonly ignorePreferences?: boolean;
    readonly readConversation?: () => string | undefined;
  },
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
    get conversation() {
      return input.readConversation?.();
    },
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
    readonly body: Record<string, unknown>;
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
  let identity: string | null | undefined = snapshot.settings.sessionKeyAffinityEnabled
    ? undefined
    : null;
  const readConversation = () => {
    if (identity === undefined) {
      const seed = conversationSeed(operation, input.body);
      identity =
        seed === undefined
          ? null
          : new Bun.CryptoHasher("sha256")
              .update(`${apiKey.organizationId}\n${seed}`)
              .digest("hex");
    }
    return identity ?? undefined;
  };
  const select = (model: CatalogModel, ignorePreferences = false) =>
    candidatesForModel({ ...input, model, ignorePreferences, readConversation });
  const candidates = models.flatMap((model) => select(model));
  if (candidates.length > 0) return candidates;
  const routes = snapshot.routesByModelId.get(primaryModel.id) ?? [];
  if (filePin && !routes.some(({ channelId }) => channelId === filePin.channelId))
    throw new GatewayError(
      400,
      "file_model_mismatch",
      `The referenced file is stored with a provider that does not serve ${primaryModel.publicId}. Upload it again with this model`,
    );
  if (routing.hasRequestProviderPrefs && models.some((model) => select(model, true).length > 0))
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

export function collectCandidateModels(candidates: readonly DispatchCandidate[]): CatalogModel[] {
  if (candidates.length === 1) return [candidates[0]!.model];
  return [
    ...new Map(candidates.map((candidate) => [candidate.model.id, candidate.model])).values(),
  ];
}

export function resolveNominalPrimaryCandidate(
  input: SelectionInput & {
    readonly primaryModel: CatalogModel;
    readonly candidates: readonly DispatchCandidate[];
  },
): DispatchCandidate {
  const { router, snapshot, primaryModel, operation, isStream, routing, filePin, candidates } =
    input;
  const fallbackPrimary = candidates[0]!;
  const primaryRoutes = snapshot.routesByModelId.get(primaryModel.id) ?? [];
  if (
    filePin ||
    primaryRoutes.length <= 1 ||
    primaryRoutes.every((route) => router.hasHealthyKey(route.channel))
  )
    return fallbackPrimary;
  const nominalPrimary = router.selectNominalPrimaryCandidate({
    model: primaryModel,
    routes: primaryRoutes,
    pricingPlan: snapshot.pricingPlan,
    currencyDecimals: snapshot.currencyDecimals,
    operation,
    isStream,
    strategy: routing.strategy,
    providerPrefs: routing.providerPrefs,
  });
  if (
    nominalPrimary &&
    nominalPrimary.route.id !== fallbackPrimary.route.id &&
    !router.hasHealthyKey(nominalPrimary.route.channel)
  ) {
    return nominalPrimary;
  }
  return fallbackPrimary;
}

export function filterAdmittedCandidates(input: {
  readonly candidates: readonly DispatchCandidate[];
  readonly admittedModelIds: ReadonlySet<string>;
  readonly primaryCandidate: DispatchCandidate;
  readonly organizationId: string;
}): DispatchCandidate[] {
  const { candidates, admittedModelIds, primaryCandidate, organizationId } = input;
  return candidates.filter(
    (candidate) =>
      admittedModelIds.has(candidate.model.id) ||
      (candidate.route.id !== primaryCandidate.route.id &&
        resolveActiveFallbackSubsidy(primaryCandidate.route, candidate.route, organizationId) !==
          null),
  );
}
