import type { Usage } from "@gateway/ai/values";
import {
  BillingError,
  type SettlementItem,
  type SettlementItemResult,
  type TopUpHoldResult,
} from "@gateway/billing";
import { fastUuidV7, reportSystemEvent, type AsyncTaskRequestPricingContext } from "@gateway/db";
import {
  assertRecordableCost,
  assertRecordableUsage,
  type CompiledSnapshot,
} from "@gateway/kernel";
import type { RequestFailure } from "../error-response.ts";
import type { DispatchCandidate } from "../routing.ts";
import type { SubsidyReservationToken } from "../subsidy.ts";
import { createHoldLedger } from "./accounting/hold-ledger.ts";
import { createRequestValuation, type RequestValuation } from "./accounting/valuation.ts";
import { BILLING_UNAVAILABLE } from "./failures.ts";
import { learnFromTurn } from "./session-input.ts";
import type {
  FailureReleaseInput,
  GatewayDeps,
  RequestContext,
  SettleSuccessInput,
} from "./types.ts";

export type RequestAccounting = {
  readonly isFinalized: boolean;
  readonly coveredAtoms: bigint;
  readonly openStreamMetrics: RequestValuation["openStreamMetrics"];
  isCoveredByHold(input: SettleSuccessInput): boolean;
  growHold(deltaAtoms: bigint, minBalanceAtoms?: bigint): Promise<TopUpHoldResult>;
  getCustomerSnapshot(candidate: DispatchCandidate): CompiledSnapshot | null;
  requestPricingContext(candidate: DispatchCandidate): AsyncTaskRequestPricingContext;
  setSubsidyReservation(token: SubsidyReservationToken | null): void;
  releaseSubsidyReservation(): void;
  estimateCustomerCostAtoms(candidate: DispatchCandidate, usage: Usage): bigint;
  checkpoint(input: SettleSuccessInput): Promise<RequestFailure | undefined>;
  settleSuccess(input: SettleSuccessInput): Promise<{
    chargeId: string | null;
    customerCostAtoms: bigint;
    supplierCostUsdAtoms: bigint;
    subsidyAtoms: bigint;
    usage: Usage;
  }>;
  releaseOnFailure(input: FailureReleaseInput): Promise<void>;
};

async function settledWithin<T>(settlement: Promise<T>, timeoutMs: number): Promise<T | null> {
  const { promise: expired, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), timeoutMs);
  timer.unref();
  try {
    return await Promise.race([settlement, expired]);
  } finally {
    clearTimeout(timer);
  }
}

export function createRequestAccounting(deps: GatewayDeps, ctx: RequestContext): RequestAccounting {
  const { apiKey, admitted } = ctx;
  const { requestId } = ctx.decoded;
  const valuation = createRequestValuation(deps, ctx);
  const holdLedger = createHoldLedger({
    deps,
    ctx,
    getCustomerSnapshot: valuation.getCustomerSnapshot,
    estimateCustomerCostAtoms: valuation.estimateCustomerCostAtoms,
  });

  let finalized = false;
  let activeSubsidyToken: SubsidyReservationToken | null = null;
  let streamRecorded = false;
  let charge: Pick<SettlementItem, "id" | "createdAt"> | undefined;

  const resolveChargeIdentity = (
    chargeId: string | undefined,
    commit: boolean,
  ): Pick<SettlementItem, "id" | "createdAt"> => {
    charge ??= {
      id: chargeId ?? fastUuidV7(),
      ...(commit ? {} : { createdAt: new Date().toISOString() }),
    };
    return charge;
  };

  const releaseHold = () =>
    deps.quotaGuard.releaseHold(apiKey.organizationId, requestId).catch(() => undefined);

  const recoveryOwnsHold = (result: SettlementItemResult) =>
    result.recoveryPending ||
    (streamRecorded &&
      (result.errorCode === "settlement_claimed" || result.errorCode === BILLING_UNAVAILABLE.code));

  const finishLater = async (
    settlement: Promise<SettlementItemResult>,
    item: SettlementItem,
    recordMetric: boolean,
    isDurable: () => boolean,
  ): Promise<void> => {
    try {
      const result = await settlement;
      if (recordMetric) deps.metrics.recordSettlementBatch(result.status !== "ERROR");
      if (result.status === "ERROR") {
        if (!recoveryOwnsHold(result) && !isDurable()) {
          await releaseHold();
        }
        reportSystemEvent(deps.db, {
          service: "gateway",
          code: "settlement_lost",
          subject: apiKey.organizationId,
          error: result.error ?? result.errorCode ?? "Settlement failed",
          detail: {
            request_id: requestId,
            error_code: result.errorCode ?? "SETTLEMENT_ERROR",
            customer_cost_atoms: item.customerCostAtoms,
          },
        });
      }
    } catch (error) {
      if (recordMetric) deps.metrics.recordSettlementBatch(false);
      if (!streamRecorded && !isDurable()) {
        await releaseHold();
      }
      reportSystemEvent(deps.db, {
        service: "gateway",
        code: "settlement_lost",
        subject: apiKey.organizationId,
        error,
        detail: {
          request_id: requestId,
          customer_cost_atoms: item.customerCostAtoms,
        },
      });
    } finally {
      admitted.stopRenew();
    }
  };

  return {
    get isFinalized() {
      return finalized;
    },

    get coveredAtoms() {
      return holdLedger.coveredAtoms;
    },

    isCoveredByHold(input) {
      if (finalized || input.responseBody !== undefined) return false;
      const customerSnap = valuation.getCustomerSnapshot(input.candidate);
      if (!customerSnap) return true;
      if (customerSnap.card.formula) return false;
      const usage = valuation.resolveAcceptedUsage(input);
      try {
        assertRecordableUsage(usage);
        const costAtoms = valuation.estimateCustomerCostAtoms(input.candidate, usage);
        assertRecordableCost("CUSTOMER", costAtoms);
        return holdLedger.isCovered(costAtoms, input, usage);
      } catch {
        return false;
      }
    },

    growHold: holdLedger.growHold,
    getCustomerSnapshot: valuation.getCustomerSnapshot,
    requestPricingContext: valuation.requestPricingContext,
    openStreamMetrics: valuation.openStreamMetrics,
    estimateCustomerCostAtoms: valuation.estimateCustomerCostAtoms,

    setSubsidyReservation(token: SubsidyReservationToken | null) {
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
      }
      activeSubsidyToken = token;
    },

    releaseSubsidyReservation() {
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
        activeSubsidyToken = null;
      }
    },

    async checkpoint(input) {
      if (finalized) return undefined;
      const { item, price, usage } = await valuation.buildCharge({
        answer: { ...input, errorCode: "gateway_interrupted" },
        reservedToken: activeSubsidyToken,
        commit: false,
        resolveChargeIdentity,
      });
      if (finalized) return undefined;
      const baseCostAtoms = price.errors ? undefined : price.customerCostAtoms + price.subsidyAtoms;
      const [recorded, fundingFailure] = await Promise.all([
        deps.settlementBatcher.checkpoint(item).catch(() => false),
        holdLedger
          .coverCost(price.customerCostAtoms, input, usage, baseCostAtoms)
          .catch(() => BILLING_UNAVAILABLE),
      ]);
      if (!recorded) return BILLING_UNAVAILABLE;
      streamRecorded = true;
      if (!fundingFailure && !finalized)
        await holdLedger
          .releaseUnusedInput(input, usage, price.customerCostAtoms, activeSubsidyToken !== null)
          .catch(() => undefined);
      return fundingFailure;
    },

    async settleSuccess(input: SettleSuccessInput) {
      if (finalized) {
        return {
          chargeId: null,
          customerCostAtoms: 0n,
          supplierCostUsdAtoms: 0n,
          subsidyAtoms: 0n,
          usage: input.usage,
        };
      }
      finalized = true;
      const reservedToken = activeSubsidyToken;
      activeSubsidyToken = null;
      let subsidySettled = false;
      let metricRecorded = false;
      let pending = false;
      let preserveHold = false;
      let durablyRecorded = false;
      try {
        const { item, price, supplier, usage } = await valuation.buildCharge({
          answer: input,
          reservedToken,
          commit: true,
          resolveChargeIdentity,
        });
        subsidySettled = price.subsidySettled;
        if (admitted.session && usage === input.usage)
          learnFromTurn(deps, ctx, { ...input, session: admitted.session });
        const { customerCostAtoms, subsidyAtoms } = price;

        const costs = {
          customerCostAtoms,
          supplierCostUsdAtoms: supplier.supplierCostUsdAtoms,
          subsidyAtoms,
          usage,
        };
        const canDeliverAsync =
          typeof deps.settlementBatcher.acceptsAsyncDelivery === "function" &&
          deps.settlementBatcher.acceptsAsyncDelivery();
        const submitStarted = performance.now();
        const durable = Promise.withResolvers<null>();
        const settlement = deps.settlementBatcher.submit(
          item,
          () => {
            durablyRecorded = true;
            durable.resolve(null);
          },
          streamRecorded ? "stream" : undefined,
        );
        const deliverOnReceipt = canDeliverAsync || ctx.decoded.isStream;
        const result = deliverOnReceipt
          ? await Promise.race([settlement, durable.promise])
          : ((await settledWithin(settlement, deps.config.settlementTimeoutMs)) ??
            (await Promise.race([settlement, durable.promise])));
        if (durablyRecorded || (result && result.status !== "ERROR" && !recoveryOwnsHold(result)))
          deps.metrics.recordPhase("settlement_receipt", performance.now() - submitStarted);
        if (!result) {
          pending = true;
          if (!deliverOnReceipt) deps.metrics.recordSettlementBatch(false);
          metricRecorded = true;
          const completion = finishLater(settlement, item, deliverOnReceipt, () => durablyRecorded);
          if (!canDeliverAsync && ctx.decoded.isStream)
            ctx.handoffStreamLifecycle(completion, "settlement");
          deps.trackPendingSettlement?.(completion);
          return { chargeId: item.id ?? null, ...costs };
        }
        metricRecorded = true;
        deps.metrics.recordSettlementBatch(result.status !== "ERROR");
        if (recoveryOwnsHold(result)) {
          preserveHold = true;
          throw new BillingError(
            BILLING_UNAVAILABLE.code,
            BILLING_UNAVAILABLE.message,
            BILLING_UNAVAILABLE.status,
          );
        }
        if (result.status === "ERROR") {
          throw new BillingError(
            BILLING_UNAVAILABLE.code,
            BILLING_UNAVAILABLE.message,
            BILLING_UNAVAILABLE.status,
            { cause: result.error ?? result.errorCode ?? "SETTLEMENT_ERROR" },
          );
        }
        return { chargeId: result.chargeId ?? item.id ?? null, ...costs };
      } catch (error) {
        if (!metricRecorded) deps.metrics.recordSettlementBatch(false);
        if (!pending && !preserveHold && !durablyRecorded && !streamRecorded) await releaseHold();
        if (error instanceof BillingError) throw error;
        throw new BillingError(
          BILLING_UNAVAILABLE.code,
          BILLING_UNAVAILABLE.message,
          BILLING_UNAVAILABLE.status,
          { cause: error },
        );
      } finally {
        if (reservedToken && !subsidySettled) {
          void deps.subsidyTracker.release(reservedToken);
        }
        if (!pending) admitted.stopRenew();
      }
    },

    async releaseOnFailure(input: FailureReleaseInput) {
      if (finalized) return;
      finalized = true;
      if (activeSubsidyToken) {
        void deps.subsidyTracker.release(activeSubsidyToken);
        activeSubsidyToken = null;
      }
      try {
        if (streamRecorded) return;
        const shouldLogRow =
          input.recordErrorCharge === true || deps.config.requestLogMode === "all";
        if (shouldLogRow) {
          const item = valuation.buildErrorChargeItem(input);
          const recorded = await settledWithin(
            deps.settlementBatcher.submit(item),
            deps.config.settlementTimeoutMs,
          ).catch(() => null);
          if (!recorded) await releaseHold();
        } else {
          await releaseHold();
        }
      } finally {
        admitted.stopRenew();
      }
    },
  };
}
