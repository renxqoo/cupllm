export type WorkerStatusSnapshot = {
  readonly leader: boolean;
  readonly partition_runway_months: number;
  readonly last_rollup_at: string | null;
  readonly last_sweep_at: string | null;
  readonly last_maintenance_at: string | null;
};

export type WorkerMetrics = {
  getPartitionRunwayMonths(): number;
  setPartitionRunwayMonths(months: number): void;
  recordRollups(processedRows: number): void;
  recordHolds(holdsSwept: number, settlementsRecovered: number, settlementsRefused: number): void;
  recordMaintenance(expiredGrantCount: number, partitionRunwayMonths: number): void;
  recordChannelHealth(keysRecovered: number, channelsAutoDisabled: number): void;
  recordAsyncTasks(tasksPolled: number, tasksRefunded: number): void;
  recordAlertsAndMail(webhooksDelivered: number, mailJobsSent: number): void;
  recordUsageMonitor(findingsCreated: number): void;
  recordPricingSync(updatedModels: number): void;
  status(leader: boolean): WorkerStatusSnapshot;
  formatPrometheus(leader: boolean): string;
};

export function createWorkerMetrics(): WorkerMetrics {
  let partitionRunwayMonths = 0;
  let orphanHoldsSweptTotal = 0;
  let settlementsRecoveredTotal = 0;
  let settlementsRefusedTotal = 0;
  let rollupRowsProcessedTotal = 0;
  let expiredGrantsTotal = 0;
  let softBudgetDisablesTotal = 0;
  let recoveredKeysTotal = 0;
  let pricingSyncUpdatesTotal = 0;
  let asyncTasksPolledTotal = 0;
  let asyncTasksRefundedTotal = 0;
  let alertsDeliveredTotal = 0;
  let mailJobsSentTotal = 0;
  let usageMonitorFindingsTotal = 0;
  let lastRollupAt: string | null = null;
  let lastSweepAt: string | null = null;
  let lastMaintenanceAt: string | null = null;

  return {
    getPartitionRunwayMonths: () => partitionRunwayMonths,

    setPartitionRunwayMonths(months: number) {
      partitionRunwayMonths = months;
    },

    recordRollups(processedRows: number) {
      rollupRowsProcessedTotal += processedRows;
      lastRollupAt = new Date().toISOString();
    },

    recordHolds(holdsSwept: number, settlementsRecovered: number, settlementsRefused: number) {
      orphanHoldsSweptTotal += holdsSwept;
      settlementsRecoveredTotal += settlementsRecovered;
      settlementsRefusedTotal += settlementsRefused;
      lastSweepAt = new Date().toISOString();
    },

    recordMaintenance(expiredGrantCount: number, runwayMonths: number) {
      expiredGrantsTotal += expiredGrantCount;
      partitionRunwayMonths = runwayMonths;
      lastMaintenanceAt = new Date().toISOString();
    },

    recordChannelHealth(keysRecovered: number, channelsAutoDisabled: number) {
      recoveredKeysTotal += keysRecovered;
      softBudgetDisablesTotal += channelsAutoDisabled;
    },

    recordAsyncTasks(tasksPolled: number, tasksRefunded: number) {
      asyncTasksPolledTotal += tasksPolled;
      asyncTasksRefundedTotal += tasksRefunded;
    },

    recordAlertsAndMail(webhooksDelivered: number, mailJobsSent: number) {
      alertsDeliveredTotal += webhooksDelivered;
      mailJobsSentTotal += mailJobsSent;
    },

    recordUsageMonitor(findingsCreated: number) {
      usageMonitorFindingsTotal += findingsCreated;
    },

    recordPricingSync(updatedModels: number) {
      pricingSyncUpdatesTotal += updatedModels;
    },

    status: (leader: boolean) => ({
      leader,
      partition_runway_months: partitionRunwayMonths,
      last_rollup_at: lastRollupAt,
      last_sweep_at: lastSweepAt,
      last_maintenance_at: lastMaintenanceAt,
    }),

    formatPrometheus: (leader: boolean) =>
      [
        `stg_worker_is_leader ${leader ? 1 : 0}`,
        `stg_worker_partition_runway_months ${partitionRunwayMonths}`,
        `stg_worker_orphan_holds_swept_total ${orphanHoldsSweptTotal}`,
        `stg_worker_settlements_recovered_total ${settlementsRecoveredTotal}`,
        `stg_worker_settlements_refused_total ${settlementsRefusedTotal}`,
        `stg_worker_rollup_rows_processed_total ${rollupRowsProcessedTotal}`,
        `stg_worker_expired_grants_total ${expiredGrantsTotal}`,
        `stg_worker_soft_budget_disables_total ${softBudgetDisablesTotal}`,
        `stg_worker_recovered_keys_total ${recoveredKeysTotal}`,
        `stg_worker_pricing_sync_updates_total ${pricingSyncUpdatesTotal}`,
        `stg_worker_async_tasks_polled_total ${asyncTasksPolledTotal}`,
        `stg_worker_async_tasks_refunded_total ${asyncTasksRefundedTotal}`,
        `stg_worker_alerts_delivered_total ${alertsDeliveredTotal}`,
        `stg_worker_mail_jobs_sent_total ${mailJobsSentTotal}`,
        `stg_worker_usage_monitor_findings_total ${usageMonitorFindingsTotal}`,
      ].join("\n") + "\n",
  };
}
