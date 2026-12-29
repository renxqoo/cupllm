import { z } from "zod";

export type SystemEventSeverity = "ERROR" | "WARNING";

export const SYSTEM_EVENT_SEVERITY = {
  api_key_usage_flush_failed: "WARNING",
  async_task_calibration_failed: "ERROR",
  async_task_refund_failed: "ERROR",
  async_task_supplier_cost_unavailable: "WARNING",
  background_response_failed: "ERROR",
  channel_key_cooldown_persist_failed: "WARNING",
  channel_key_decrypt_failed: "ERROR",
  charge_unpriced: "ERROR",
  generated_file_register_failed: "ERROR",
  heartbeat_failed: "WARNING",
  hold_keep_failed: "WARNING",
  overdraft_suspended: "WARNING",
  readyz_db_error: "ERROR",
  reconcile_failed: "WARNING",
  redis_sync_failed: "WARNING",
  request_log_dropped: "WARNING",
  request_log_flush_failed: "WARNING",
  response_events_failed: "WARNING",
  response_heartbeat_failed: "WARNING",
  response_store_failed: "ERROR",
  settlement_deferred: "WARNING",
  settlement_lost: "ERROR",
  settlement_recovery_failed: "ERROR",
  settlement_refused: "ERROR",
  settlement_retry: "WARNING",
  settlement_unreadable: "ERROR",
  signup_bonus_sync_failed: "WARNING",
  snapshot_reload_failed: "ERROR",
  soft_budget_fx_missing: "ERROR",
  spend_spike_threshold_fx_missing: "WARNING",
  stream_checkpoint_retry: "WARNING",
  stream_settlement_failed: "ERROR",
  unhandled_error: "ERROR",
  worker_job_failed: "ERROR",
} as const satisfies Record<string, SystemEventSeverity>;

export type SystemEventCode = keyof typeof SYSTEM_EVENT_SEVERITY;
export type SystemEventService = "gateway" | "worker" | "console-api" | "billing";

export type SystemEventView = {
  readonly id: string;
  readonly service: SystemEventService;
  readonly code: SystemEventCode;
  readonly severity: SystemEventSeverity;
  readonly subject: string;
  readonly message: string | null;
  readonly detail: Record<string, unknown>;
  readonly occurrences: number;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  readonly resolved_at: string | null;
  readonly resolved_by_user_id: string | null;
};

export const systemEventsQuerySchema = z
  .object({
    status: z.enum(["OPEN", "RESOLVED"]).optional(),
    service: z.enum(["gateway", "worker", "console-api", "billing"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    before_last_seen_at: z.iso.datetime({ offset: true }).optional(),
    before_id: z.uuid().optional(),
  })
  .strict()
  .refine(
    (query) => (query.before_last_seen_at === undefined) === (query.before_id === undefined),
    {
      message: "before_last_seen_at and before_id must be provided together",
    },
  );
