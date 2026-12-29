import { compileProviderBinding } from "@gateway/ai";
import {
  createMemoryQuotaGuard,
  type SettlementBatcher,
  type SettlementItem,
  type SettlementItemResult,
} from "@gateway/billing";
import {
  createModerationWebhookClient,
  createPiiGuard,
  resolveChannelProvider,
} from "@gateway/providers";
import { createTransport, Lifecycle, verifier, VertexTokens } from "@gateway/runtime";
import {
  compileRatingPlan,
  DEFAULT_CURRENCY_DECIMALS,
  type PriceModifier,
  type RateCard,
} from "@gateway/kernel";
import type { HostedToolDimension } from "@gateway/ai/values";
import type { SQL } from "bun";
import { createApiKeyUsageTracker } from "../api-key-usage-tracker.ts";
import type { ApiKeyCache, AuthenticatedApiKey } from "../auth.ts";
import { loadGatewayConfig } from "../config.ts";
import type { GatewayDeps } from "../inference/types.ts";
import { createGatewayMetrics } from "../metrics.ts";
import { backfillCardCeilings, type ModelPricingMeta } from "../pricing.ts";
import { createRequestLogWriter } from "../request-log-writer.ts";
import { GatewayRouter } from "../routing.ts";
import { createRequestBodyBudget } from "../inference/request-body.ts";
import { createSubsidyBudgetTracker } from "../subsidy.ts";
import type {
  CatalogChannel,
  CatalogChannelKey,
  CatalogModel,
  CatalogModelRoute,
  GatewaySnapshot,
  SnapshotStore,
} from "../snapshot.ts";

export const NO_OVERDRAFT_ROW = {
  org_overdraft_limit_atoms: null,
  org_matured_topup_atoms: "0",
  org_charged_back: false,
};

export const CACHE_SETTINGS = {
  reservationCacheMode: "shadow",
  reservationCacheRecoverHits: 5,
  overdraft: {
    limitAtomsByCurrency: new Map<string, bigint>(),
    topupRatioBps: 2_000,
    topupHoldDays: 7,
    dailyNewDebtLimitUsdAtoms: 20_000_000_000n,
  },
} as const;

export const TEST_KEYRING = "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const TEST_KEY_PEPPER = "remediation-pepper";
export const TEST_RAW_KEY = "sk-test-rem-key";
export const TEST_KEY_HASH = verifier(TEST_RAW_KEY, TEST_KEY_PEPPER);

export function makeGatewayUnitFixture(opts: {
  upstreamBaseUrl: string;
  channelName?: string;
  preset?: string;
  piiMode?: "off" | "redact" | "block";
  moderationUrl?: string;
  maxBodyBytes?: number;
  maxInFlightBodyBytes?: number;
  settlementTimeoutMs?: number;
  batcher?: SettlementBatcher;
  secondUpstreamBaseUrl?: string;
  secondPreset?: string;
  operationCap?: string[];
  modelPublicId?: string;
  conversionMode?: "strict" | "compat";
  requestPolicy?: Parameters<typeof compileProviderBinding>[1]["requestPolicy"];
  retryPolicy?: CatalogModelRoute["retryPolicy"];
  secondRetryPolicy?: CatalogModelRoute["retryPolicy"];
  toolRates?: Partial<Record<HostedToolDimension, string>>;
  customerModifiers?: readonly PriceModifier[];
  customerCard?: Partial<RateCard>;
  errorRules?: readonly {
    path: string;
    equals: string;
    retry_kind: "client_error" | "rate_limit" | "retryable";
    message_path?: string;
  }[];
}) {
  const modelPublicId = opts.modelPublicId ?? "gpt-4o";
  const model: CatalogModel = {
    id: "01960000-0000-7000-8000-000000000001",
    publicId: modelPublicId,
    displayName: modelPublicId,
    providerFamily: "openai",
    capabilities: opts.operationCap ?? ["chat", "audio"],
    allowedOperations: [],
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    enabled: true,
  };
  const toolRates = Object.fromEntries(
    Object.entries(opts.toolRates ?? {}).map(([dimension, numerator]) => [
      dimension,
      { numerator, denominator: "1" },
    ]),
  );
  const pricingPlan = compileRatingPlan({
    rateCards: [
      backfillCardCeilings(
        {
          id: "01960000-0000-7000-8000-000000000002",
          side: "SUPPLIER",
          currency: "USD",
          basis: "PROVIDER_USAGE",
          model: model.publicId,
          operation: "*",
          rates: {
            input_tokens: { numerator: "1000", denominator: "1" },
            output_tokens: { numerator: "2000", denominator: "1" },
            ...toolRates,
          },
          ceilings: {},
        },
        model,
      ),
      backfillCardCeilings(
        {
          id: "01960000-0000-7000-8000-000000000003",
          side: "CUSTOMER",
          currency: "USD",
          basis: "PROVIDER_USAGE",
          model: model.publicId,
          operation: "*",
          rates: {
            input_tokens: { numerator: "2000", denominator: "1" },
            output_tokens: { numerator: "4000", denominator: "1" },
            ...toolRates,
          },
          ceilings: {},
          ...opts.customerCard,
        },
        model,
      ),
    ],
    ...(opts.customerModifiers ? { modifiers: opts.customerModifiers } : {}),
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
  });
  const pricingMeta: ModelPricingMeta = {
    modelId: model.id,
    rateCardIds: ["01960000-0000-7000-8000-000000000002", "01960000-0000-7000-8000-000000000003"],
    sourceDigests: ["a".repeat(64), "b".repeat(64)],
  };

  const makeRoute = (
    id: string,
    chId: string,
    name: string,
    baseUrl: string,
    priority: number,
    preset = opts.preset ?? "openai",
    retryPolicy?: CatalogModelRoute["retryPolicy"],
  ) => {
    const resolved = resolveChannelProvider(preset, { base_url: baseUrl })!;
    const key: CatalogChannelKey = {
      id: `${chId}-key`,
      channelId: chId,
      label: "k1",
      secret: "sk-up-secret",
      secretHint: "...cret",
      weight: 100,
      enabled: true,
      cooldownUntilMs: 0,
      consecutiveFailures: 0,
      lastErrorCode: null,
    };
    const channel: CatalogChannel = {
      id: chId,
      name,
      providerPreset: preset,
      baseUrl: resolved.baseUrl,
      routingPolicy: {},
      costMultiplierBps: 10_000,
      softBudgetUsdAtoms: null,
      softBudgetWindow: null,
      priority,
      weight: 100,
      enabled: true,
      autoDisabledReason: null,
      runtimeOverride: null,
      keys: [key],
      resolvedProvider: resolved,
    };
    const requestPolicy = {
      conversion_mode: opts.conversionMode ?? ("compat" as const),
      ...opts.requestPolicy,
    };
    const binding = compileProviderBinding(resolved.provider, {
      baseUrl: channel.baseUrl,
      upstreamModel: model.publicId,
      channelAdapterConfig: undefined,
      routeAdapterOverrides: opts.errorRules ? { error_rules: [...opts.errorRules] } : undefined,
      requestPolicy,
    });
    const route: CatalogModelRoute = {
      id,
      modelId: model.id,
      channelId: chId,
      upstreamModelId: model.publicId,
      priority,
      weight: 100,
      operations: [],
      requestPolicy,
      retryPolicy,
      fallbackSubsidyPolicy: null,
      enabled: true,
      channel,
      binding,
    };
    return { channel, route };
  };

  const r1 = makeRoute(
    "01960000-0000-7000-8000-000000000011",
    "01960000-0000-7000-8000-000000000021",
    opts.channelName ?? "ch-primary",
    opts.upstreamBaseUrl,
    100,
    opts.preset ?? "openai",
    opts.retryPolicy,
  );
  const channelsById = new Map<string, CatalogChannel>([[r1.channel.id, r1.channel]]);
  const routes: CatalogModelRoute[] = [r1.route];
  if (opts.secondUpstreamBaseUrl) {
    const r2 = makeRoute(
      "01960000-0000-7000-8000-000000000012",
      "01960000-0000-7000-8000-000000000022",
      "ch-backup",
      opts.secondUpstreamBaseUrl,
      50,
      opts.secondPreset,
      opts.secondRetryPolicy,
    );
    channelsById.set(r2.channel.id, r2.channel);
    routes.push(r2.route);
  }

  const snapshot: GatewaySnapshot = {
    loadedAtMs: Date.now(),
    configEpoch: 1,
    overdraftSuspended: true,
    settings: {
      defaultSettlementCurrency: "USD",
      globalMinBalanceUsdAtoms: 0n,
      globalMinBalanceCnyAtoms: null,
      globalMinBalancePointsAtoms: 0n,
      reservationOutputCapTokens: null,
      reservationInputSafetyBps: 10_000,
      reservationOutputSegmentTokens: 1_024,
      reservationSessionEvidenceMode: "shadow",
      ...CACHE_SETTINGS,
      reservationMinOutputTokens: 16,
      unpaidOrgMaxConcurrency: 3,
      unpaidOrgStrictInput: true,
      sessionKeyAffinityEnabled: true,
    },
    modelsByPublicId: new Map([[model.publicId, model]]),
    servicesBySlug: new Map(),
    modelsById: new Map([[model.id, model]]),
    channelsById,
    routesByModelId: new Map([[model.id, routes]]),
    routingPrefsByOrgId: new Map(),
    pricingPlan,
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
    pricingMetaByModelId: new Map([[model.id, pricingMeta]]),
  };

  const apiKeyRecord: AuthenticatedApiKey = {
    id: "01960000-0000-7000-8000-000000000031",
    organizationId: "01960000-0000-7000-8000-000000000041",
    memberUserId: null,
    memberSuspended: false,
    customerGroupId: null,
    keyHash: TEST_KEY_HASH,
    keyPrefix: "sk-test-",
    name: "rem-key",
    allowedModels: null,
    tags: [],
    rpmLimit: null,
    tpmLimit: null,
    maxConcurrency: null,
    spendLimitAtoms: null,
    spendLimitWindow: null,
    enabled: true,
    expiresAtMs: null,
    orgSettlementCurrency: "USD",
    orgMinBalanceAtoms: 0n,
    orgMaxConcurrency: 100,
    orgDisabled: false,
    orgHasPaid: true,
    orgOverdraft: { limitAtoms: null, maturedTopupAtoms: 0n, chargedBack: false },
  };

  const quotaGuard = createMemoryQuotaGuard({ defaultGwId: "gw-test" });
  void quotaGuard.syncBalance({
    organizationId: apiKeyRecord.organizationId,
    currency: "USD",
    cashAtoms: 10_000_000_000n,
    grantAtoms: 0n,
    subscriptionAtoms: 0n,
    exactAvailAtoms: 10_000_000_000n,
    balanceVersion: 1n,
    hydratedAsOfMs: Date.now(),
    frozenDebt: false,
    nextExpiryMs: 0,
  });

  const defaultBatcher: SettlementBatcher = {
    submit: async (item: SettlementItem): Promise<SettlementItemResult> => {
      await quotaGuard.releaseHold(item.organizationId, item.requestId);
      return {
        requestId: item.requestId,
        chargeId: "01960000-0000-7000-8000-000000000099",
        organizationId: item.organizationId,
        status: "COMMITTED",
        subDeductedAtoms: 0n,
        grantDeductedAtoms: 0n,
        cashDeductedAtoms: item.customerCostAtoms,
      };
    },
    databaseReady: async () => true,
    checkpoint: async () => true,
    drain: async () => undefined,
  };

  const config = loadGatewayConfig({
    DATABASE_URL: "postgres://u:p@127.0.0.1:5432/db",
    REDIS_URL: "redis://127.0.0.1:1",
    ENCRYPTION_KEYS: TEST_KEYRING,
    KEY_PEPPER: TEST_KEY_PEPPER,
    ALLOW_PRIVATE_UPSTREAM: "1",
    PII_GUARD_MODE: opts.piiMode ?? "off",
    ...(opts.maxBodyBytes === undefined ? {} : { MAX_BODY_BYTES: String(opts.maxBodyBytes) }),
    ...(opts.maxInFlightBodyBytes === undefined
      ? {}
      : { MAX_IN_FLIGHT_BODY_BYTES: String(opts.maxInFlightBodyBytes) }),
    SETTLEMENT_TIMEOUT_MS: String(opts.settlementTimeoutMs ?? 5_000),
    ...(opts.moderationUrl ? { MODERATION_WEBHOOK_URL: opts.moderationUrl } : {}),
  });

  const apiKeyCache: ApiKeyCache = {
    get: async (h) => (h === TEST_KEY_HASH ? apiKeyRecord : null),
    invalidate: () => undefined,
    clear: () => undefined,
  };
  const snapshotStore: SnapshotStore = {
    get: () => snapshot,
    reload: async () => snapshot,
    notifyEpoch: () => undefined,
    start: async () => undefined,
    close: async () => undefined,
  };
  const transport = createTransport(32);
  const moderationWebhook = opts.moderationUrl
    ? createModerationWebhookClient({
        url: opts.moderationUrl,
        allowPrivate: true,
        timeoutMs: 2_000,
        failurePolicy: "fail_closed",
      })
    : null;

  const metrics = createGatewayMetrics();
  const db = Object.assign(async () => [], {
    array: (values: unknown[]) => values,
    json: (value: unknown) => value,
  }) as unknown as SQL;
  const nowMs = () => Date.now();
  const requestLogWriter = createRequestLogWriter({
    db,
    mode: "off",
    metrics,
  });
  const apiKeyUsageTracker = createApiKeyUsageTracker(db, { nowMs });
  const subsidyTracker = createSubsidyBudgetTracker(quotaGuard);

  const deps: GatewayDeps = {
    bodyBudget: createRequestBodyBudget(config.maxInFlightBodyBytes),
    db,
    quotaGuard,
    settlementBatcher: opts.batcher ?? defaultBatcher,
    snapshotStore,
    apiKeyCache,
    apiKeyUsageTracker,
    router: new GatewayRouter(),
    metrics,
    transport,
    vertexTokens: new VertexTokens(),
    lifecycle: new Lifecycle(100),
    piiGuard: createPiiGuard({ mode: config.piiGuardMode }),
    moderationWebhook,
    requestLogWriter,
    subsidyTracker,
    sessionEvidence: {
      findLatest: async () => null,
      record: async () => {},
      recordCacheOutcome: async () => {},
      close: () => {},
    },
    config,
    nowMs,
  };

  return {
    deps,
    apiKeyRecord,
    model,
    snapshot,
    quotaGuard,
    close: () => {
      moderationWebhook?.close();
      transport.close();
    },
  };
}
