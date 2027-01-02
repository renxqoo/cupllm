type Phase =
  | "authentication"
  | "decode_route"
  | "admission"
  | "reserve_queue"
  | "reserve_redis"
  | "first_output"
  | "settlement_receipt"
  | "stream_finalize"
  | "wallet_queue"
  | "wallet_tx";

export type GatewayMetrics = {
  recordPhase(phase: Phase, ms: number): void;
  recordRequest(operation: string, status: number, durationMs: number): void;
  recordTtft(ttftMs: number): void;
  incrementActiveStreams(): void;
  decrementActiveStreams(): void;
  recordFailover(reason: string): void;
  recordOutputAdaptation(channelId: string): void;
  recordSettlementBatch(succeeded: boolean): void;
  recordUnpricedCharge(side: "customer" | "supplier"): void;
  recordUsageConflict(channelId: string): void;
  recordSessionInput(outcome: "covered" | "exceeded"): void;
  recordCacheExpectation(outcome: "hit" | "missed"): void;
  setOverdraftSuspended(suspended: boolean): void;
  recordIpAllowlistBlocked(scope: "org" | "api_key"): void;
  recordEdgeIpBlocked(reason: "auth_fail" | "ip_rpm"): void;
  recordRateLimitRejected(scope: string, kind: string): void;
  incrementRequestLogDropped(count?: number): void;
  getRequestLogDropped(): number;
  renderPrometheus(): string;
};

const DURATION_BUCKETS = [
  0.25, 0.5, 1, 2, 3, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 60000,
] as const;

type HistogramState = {
  counts: number[];
  sum: number;
  count: number;
};

function createHistogram(): HistogramState {
  return {
    counts: Array.from({ length: DURATION_BUCKETS.length }, () => 0),
    sum: 0,
    count: 0,
  };
}

function observeHistogram(hist: HistogramState, value: number): void {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  hist.sum += safe;
  hist.count += 1;
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    if (safe <= DURATION_BUCKETS[i]!) {
      hist.counts[i]! += 1;
      break;
    }
  }
}

function renderHistogram(name: string, hist: HistogramState): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; i < DURATION_BUCKETS.length; i++) {
    total += hist.counts[i]!;
    lines.push(`${name}_bucket{le="${DURATION_BUCKETS[i]}"} ${total}`);
  }
  lines.push(`${name}_bucket{le="+Inf"} ${hist.count}`);
  lines.push(`${name}_sum ${hist.sum.toFixed(3)}`);
  lines.push(`${name}_count ${hist.count}`);
  return lines.join("\n");
}

function escapeLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", " ");
}

export function createGatewayMetrics(): GatewayMetrics {
  const requests = new Map<string, number>();
  const failovers = new Map<string, number>();
  const unpricedCharges = { customer: 0, supplier: 0 };
  const usageConflicts = new Map<string, number>();
  const outputAdaptations = new Map<string, number>();
  const sessionInputs = { covered: 0, exceeded: 0 };
  const cacheExpectations = { hit: 0, missed: 0 };
  let overdraftSuspended = false;
  const ipAllowlistBlocked = new Map<string, number>();
  const edgeIpBlocked = new Map<string, number>();
  const rateLimitRejected = new Map<string, number>();
  const requestDuration = createHistogram();
  const ttft = createHistogram();
  const phases = new Map<Phase, HistogramState>();
  let activeStreams = 0;
  let settlementBatches = 0;
  let settlementErrors = 0;
  let requestLogDropped = 0;

  return {
    recordRequest(operation, status, durationMs) {
      const key = `${operation}\0${status}`;
      requests.set(key, (requests.get(key) ?? 0) + 1);
      observeHistogram(requestDuration, durationMs);
    },
    recordPhase(phase, ms) {
      let hist = phases.get(phase);
      if (!hist) {
        hist = createHistogram();
        phases.set(phase, hist);
      }
      observeHistogram(hist, ms);
    },
    recordTtft(ttftMs) {
      observeHistogram(ttft, ttftMs);
    },
    incrementActiveStreams() {
      activeStreams += 1;
    },
    decrementActiveStreams() {
      activeStreams = Math.max(0, activeStreams - 1);
    },
    recordFailover(reason) {
      failovers.set(reason, (failovers.get(reason) ?? 0) + 1);
    },
    recordSettlementBatch(succeeded) {
      settlementBatches += 1;
      if (!succeeded) settlementErrors += 1;
    },
    recordUnpricedCharge(side) {
      unpricedCharges[side] += 1;
    },
    recordUsageConflict(channelId) {
      usageConflicts.set(channelId, (usageConflicts.get(channelId) ?? 0) + 1);
    },
    recordOutputAdaptation(channelId) {
      outputAdaptations.set(channelId, (outputAdaptations.get(channelId) ?? 0) + 1);
    },
    recordSessionInput(outcome) {
      sessionInputs[outcome] += 1;
    },
    recordCacheExpectation(outcome) {
      cacheExpectations[outcome] += 1;
    },
    setOverdraftSuspended(suspended) {
      overdraftSuspended = suspended;
    },
    recordIpAllowlistBlocked(scope) {
      ipAllowlistBlocked.set(scope, (ipAllowlistBlocked.get(scope) ?? 0) + 1);
    },
    recordEdgeIpBlocked(reason) {
      edgeIpBlocked.set(reason, (edgeIpBlocked.get(reason) ?? 0) + 1);
    },
    recordRateLimitRejected(scope, kind) {
      const key = `${scope}\0${kind}`;
      rateLimitRejected.set(key, (rateLimitRejected.get(key) ?? 0) + 1);
    },
    incrementRequestLogDropped(count = 1) {
      if (count > 0) requestLogDropped += count;
    },
    getRequestLogDropped() {
      return requestLogDropped;
    },
    renderPrometheus() {
      const lines: string[] = [];
      for (const [key, count] of requests) {
        const sep = key.indexOf("\0");
        const operation = escapeLabel(key.slice(0, sep));
        const status = escapeLabel(key.slice(sep + 1));
        lines.push(
          `stg_gateway_requests_total{operation="${operation}",status="${status}"} ${count}`,
        );
      }
      lines.push(renderHistogram("stg_gateway_request_duration_ms", requestDuration));
      lines.push(renderHistogram("stg_gateway_ttft_ms", ttft));
      for (const [phase, hist] of phases)
        lines.push(renderHistogram("stg_gateway_" + phase + "_ms", hist));
      lines.push(`stg_gateway_active_streams ${activeStreams}`);
      for (const [reason, count] of failovers) {
        lines.push(`stg_gateway_failovers_total{reason="${escapeLabel(reason)}"} ${count}`);
      }
      lines.push(`stg_gateway_settlement_batches_total ${settlementBatches}`);
      lines.push(`stg_gateway_settlement_errors_total ${settlementErrors}`);
      lines.push(`stg_gateway_request_log_dropped_total ${requestLogDropped}`);
      for (const [side, count] of Object.entries(unpricedCharges)) {
        lines.push(`stg_gateway_unpriced_charges_total{side="${side}"} ${count}`);
      }
      for (const [outcome, count] of Object.entries(sessionInputs)) {
        lines.push(`stg_gateway_session_inputs_total{outcome="${outcome}"} ${count}`);
      }
      for (const [outcome, count] of Object.entries(cacheExpectations)) {
        lines.push(`stg_gateway_cache_expectations_total{outcome="${outcome}"} ${count}`);
      }
      lines.push(`stg_gateway_overdraft_suspended ${overdraftSuspended ? 1 : 0}`);
      for (const [channelId, count] of usageConflicts) {
        lines.push(
          `stg_gateway_usage_conflicts_total{channel_id="${escapeLabel(channelId)}"} ${count}`,
        );
      }
      for (const [channelId, count] of outputAdaptations) {
        lines.push(
          `stg_gateway_upstream_output_adaptations_total{channel_id="${escapeLabel(channelId)}"} ${count}`,
        );
      }
      for (const [scope, count] of ipAllowlistBlocked) {
        lines.push(
          `stg_gateway_ip_allowlist_blocked_total{scope="${escapeLabel(scope)}"} ${count}`,
        );
      }
      for (const [reason, count] of edgeIpBlocked) {
        lines.push(`stg_gateway_edge_ip_blocked_total{reason="${escapeLabel(reason)}"} ${count}`);
      }
      for (const [key, count] of rateLimitRejected) {
        const sep = key.indexOf("\0");
        const scope = escapeLabel(key.slice(0, sep));
        const kind = escapeLabel(key.slice(sep + 1));
        lines.push(
          `stg_gateway_rate_limit_rejected_total{scope="${scope}",kind="${kind}"} ${count}`,
        );
      }
      return `${lines.join("\n")}\n`;
    },
  };
}
