import type { RequestFailure } from "../../../error-response.ts";
import { BILLING_UNAVAILABLE } from "../../failures.ts";
import type { RequestAccounting } from "../../accounting.ts";
import type { GatewayDeps, SettleSuccessInput } from "../../types.ts";

export function createStreamCheckpoints(input: {
  readonly deps: GatewayDeps;
  readonly accounting: RequestAccounting;
  readonly answer: () => SettleSuccessInput;
  readonly stop: (failure: RequestFailure) => void;
}) {
  const { deps, accounting, answer, stop } = input;
  const intervalMs = Math.min(10_000, deps.config.holdRenewIntervalMs);
  let pending: Promise<RequestFailure | undefined> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const write = async (): Promise<RequestFailure | undefined> => {
    try {
      return await accounting.checkpoint(answer());
    } catch {
      return BILLING_UNAVAILABLE;
    }
  };
  const save = async (): Promise<RequestFailure | undefined> => {
    if (pending) {
      const failure = await pending;
      if (failure) return failure;
    }
    if (closed) return BILLING_UNAVAILABLE;
    clearTimeout(timer);
    pending = write();
    const failure = await pending;
    pending = undefined;
    if (!closed && !failure) {
      timer = setTimeout(renew, intervalMs);
      timer.unref();
    }
    return failure;
  };
  const renew = async () => {
    const failure = await save();
    if (failure && !closed) stop(failure);
  };
  return {
    save,
    async close() {
      closed = true;
      clearTimeout(timer);
      await pending;
    },
  };
}
