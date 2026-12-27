import { extractPgCode, extractPgConstraint, isPgContention, isPgUnavailable } from "@gateway/db";
import type { SQL } from "bun";
import { hydrateKeySpend, hydrateMemberAllocation, hydrateOrgBalance } from "./hydration.ts";
import {
  BatchConflictRetryError,
  type ExR,
  exRes,
  ksId,
  maId,
  settleChunkInTx,
} from "./settlement-tx.ts";
import { report } from "./settlement-log.ts";
import {
  claimDueSettlements,
  forgetSettlements,
  RECOVERY_LEASE_MS,
  refuseSettlements,
  saveFinalBatch,
  saveStreamBatch,
} from "./settlement-recovery.ts";
import * as B from "./types.ts";

const REFUSED_RETRY_MS = 3_600_000;
const KEPT_HOLD_TTL_MS = REFUSED_RETRY_MS + 300_000;
const DATABASE_PROBE_MS = 1_000;
const PAID: ReadonlySet<B.SettlementItemResult["status"]> = new Set([
  "COMMITTED",
  "ALREADY_SETTLED",
]);

const mergeOrg = (m: Map<string, B.HydratedOrgBalance>, s: B.HydratedOrgBalance) => {
  const c = m.get(s.organizationId);
  if (
    !c ||
    s.balanceVersion > c.balanceVersion ||
    (s.balanceVersion === c.balanceVersion && s.hydratedAsOfMs > c.hydratedAsOfMs)
  )
    m.set(s.organizationId, s);
};

function failedItem(item: B.SettlementItem, error: unknown): B.SettlementItemResult {
  const databaseDown = isPgUnavailable(error);
  const retryable =
    databaseDown || error instanceof BatchConflictRetryError || isPgContention(error);
  return {
    requestId: item.requestId,
    chargeId: null,
    organizationId: item.organizationId,
    status: "ERROR",
    subDeductedAtoms: 0n,
    grantDeductedAtoms: 0n,
    cashDeductedAtoms: 0n,
    errorCode:
      extractPgCode(error) ?? (error instanceof B.BillingError ? error.code : "SETTLEMENT_ERROR"),
    error: error instanceof Error ? error.message : String(error),
    ...(retryable ? { retryable } : {}),
    ...(databaseDown ? { databaseDown } : {}),
  };
}

const unavailable = (chunk: readonly B.SettlementItem[], error: unknown): B.SettlementResult => ({
  items: chunk.map((item) => failedItem(item, error)),
  orgSnapshots: new Map(),
  keySpendSnapshots: new Map(),
  memberAllocationSnapshots: new Map(),
});

async function resolveSingleError(
  db: SQL,
  item: B.SettlementItem,
  error: unknown,
): Promise<B.SettlementResult> {
  const [orgSnapshots, keySpendSnapshots, memberAllocationSnapshots] = [
    new Map<string, B.HydratedOrgBalance>(),
    new Map<string, B.HydratedKeySpend>(),
    new Map<string, B.HydratedMemberAllocation>(),
  ];
  const [pgCode, pgCon] = [extractPgCode(error), extractPgConstraint(error)];
  const orgSnap = await hydrateOrgBalance(db, item.organizationId).catch(() => null);
  if (orgSnap) orgSnapshots.set(orgSnap.organizationId, orgSnap);
  if (
    error instanceof BatchConflictRetryError ||
    (pgCode === "23505" && (!pgCon || pgCon.includes("request_id")))
  ) {
    const [ex]: ExR[] =
      await db`SELECT request_id, id, (input_tokens + output_tokens + cache_read_tokens + cache_write_5m_tokens + cache_write_1h_tokens)::text AS settled_tokens, sub_deducted_atoms::text, grant_deducted_atoms::text, cash_deducted_atoms::text FROM public.usage_charges WHERE request_id = ${item.requestId}::uuid`;
    if (ex) {
      const ks =
        item.apiKeyId && item.spendWindowKey
          ? await hydrateKeySpend(db, item.apiKeyId, item.spendWindowKey).catch(() => null)
          : null;
      if (ks) keySpendSnapshots.set(ksId(ks.apiKeyId, ks.windowKey), ks);
      const ma = item.memberUserId
        ? await hydrateMemberAllocation(db, item.organizationId, item.memberUserId).catch(
            () => null,
          )
        : null;
      if (ma) memberAllocationSnapshots.set(maId(ma.organizationId, ma.userId), ma);
      return {
        items: [exRes(item, ex)],
        orgSnapshots,
        keySpendSnapshots,
        memberAllocationSnapshots,
      };
    }
  }
  return {
    items: [failedItem(item, error)],
    orgSnapshots,
    keySpendSnapshots,
    memberAllocationSnapshots,
  };
}

async function settleRecursive(
  db: SQL,
  chunk: readonly B.SettlementItem[],
  retries = 0,
): Promise<B.SettlementResult> {
  try {
    return await settleChunkInTx(db, chunk);
  } catch (error) {
    if (extractPgCode(error) === "40001" && retries < 3)
      return settleRecursive(db, chunk, retries + 1);
    if (isPgUnavailable(error)) return unavailable(chunk, error);
    if (chunk.length === 1)
      return resolveSingleError(db, chunk[0]!, error).catch((e) => unavailable(chunk, e));
    const mid = Math.floor(chunk.length / 2);
    const [left, right] = [
      await settleRecursive(db, chunk.slice(0, mid)),
      await settleRecursive(db, chunk.slice(mid)),
    ];
    for (const s of right.orgSnapshots.values()) mergeOrg(left.orgSnapshots, s);
    for (const [k, s] of right.keySpendSnapshots) {
      const c = left.keySpendSnapshots.get(k);
      if (!c || s.spendVersion > c.spendVersion) left.keySpendSnapshots.set(k, s);
    }
    for (const [k, s] of right.memberAllocationSnapshots) {
      const c = left.memberAllocationSnapshots.get(k);
      if (
        !c ||
        s.allocationVersion > c.allocationVersion ||
        (s.allocationVersion === c.allocationVersion && s.revoked && !c.revoked)
      )
        left.memberAllocationSnapshots.set(k, s);
    }
    return {
      items: [...left.items, ...right.items],
      orgSnapshots: left.orgSnapshots,
      keySpendSnapshots: left.keySpendSnapshots,
      memberAllocationSnapshots: left.memberAllocationSnapshots,
    };
  }
}

export async function settleChargeBatch(
  db: SQL,
  items: readonly B.SettlementItem[],
): Promise<B.SettlementResult> {
  if (!items.length)
    return {
      items: [],
      orgSnapshots: new Map(),
      keySpendSnapshots: new Map(),
      memberAllocationSnapshots: new Map(),
    };
  const seen = new Set<string>();
  const unique = items.filter((i) => !seen.has(i.requestId) && (seen.add(i.requestId), true));
  const res = await settleRecursive(db, unique);
  if (unique.length === items.length) return res;
  const firstUsed = new Set<string>();
  const byReq = new Map(unique.map((u, idx) => [u.requestId, res.items[idx]!]));
  return {
    ...res,
    items: items.map((it) => {
      const r = byReq.get(it.requestId)!;
      if (!firstUsed.has(it.requestId)) {
        firstUsed.add(it.requestId);
        return r;
      }
      return {
        ...r,
        status: r.status === "ERROR" ? ("ERROR" as const) : ("ALREADY_SETTLED" as const),
      };
    }),
  };
}

const billedTokens = (item: B.SettlementItem): bigint =>
  (item.inputTokens ?? 0n) +
  (item.outputTokens ?? 0n) +
  (item.cacheReadTokens ?? 0n) +
  (item.cacheWrite5mTokens ?? 0n) +
  (item.cacheWrite1hTokens ?? 0n);

const keepHolds = (db: SQL, qg: B.QuotaGuard, items: readonly B.SettlementItem[]) =>
  Promise.all(
    items.map((item) =>
      qg
        .keepHold({
          organizationId: item.organizationId,
          requestId: item.requestId,
          apiKeyId: item.apiKeyId,
          spendWindowKey: item.spendWindowKey,
          memberUserId: item.memberUserId,
          holdAtoms: item.customerCostAtoms,
          actualTokens: billedTokens(item),
          ttlMs: KEPT_HOLD_TTL_MS,
        })
        .catch((error: unknown) =>
          report(db, {
            code: "hold_keep_failed",
            error,
            detail: { request_id: item.requestId },
          }),
        ),
    ),
  );

async function syncSettled(
  db: SQL,
  qg: B.QuotaGuard,
  items: readonly B.SettlementItem[],
  results: readonly B.SettlementItemResult[],
  res: B.SettlementResult,
): Promise<boolean> {
  const syncs: B.SyncSettleRequest[] = [];
  const tasks: Promise<unknown>[] = [];
  for (const [i, it] of items.entries()) {
    const itemRes = results[i];
    const orgBalance = res.orgSnapshots.get(it.organizationId);
    if (!orgBalance)
      tasks.push(Promise.resolve().then(() => qg.releaseHold(it.organizationId, it.requestId)));
    else {
      const keyId = it.apiKeyId && it.spendWindowKey ? ksId(it.apiKeyId, it.spendWindowKey) : "";
      const memberAllocation = it.memberUserId
        ? res.memberAllocationSnapshots.get(maId(it.organizationId, it.memberUserId))
        : undefined;
      const committed = itemRes?.status === "COMMITTED";
      syncs.push({
        organizationId: it.organizationId,
        requestId: it.requestId,
        orgBalance,
        keySpend: keyId ? (res.keySpendSnapshots.get(keyId) ?? null) : null,
        actualCostAtoms: committed ? it.customerCostAtoms : 0n,
        actualTokens: itemRes?.settledTokens ?? (committed ? billedTokens(it) : 0n),
        ...(memberAllocation ? { memberAllocation } : {}),
      });
    }
  }
  if (syncs.length) tasks.push(Promise.resolve().then(() => qg.syncSettleBatch(syncs)));
  const outcomes = await Promise.allSettled(tasks);
  for (const outcome of outcomes)
    if (outcome.status === "rejected")
      report(db, { code: "redis_sync_failed", error: outcome.reason });
  return outcomes.every((outcome) => outcome.status === "fulfilled");
}

export type SettlementRecovery = {
  readonly recovered: number;
  readonly refused: number;
};

export async function recoverPendingSettlements(
  db: SQL,
  qg: B.QuotaGuard,
  nowMs = Date.now(),
): Promise<SettlementRecovery> {
  const journal = qg.settlementJournal;
  let recovered = 0;
  let refused = 0;
  if (!journal) return { recovered, refused };
  for await (const items of claimDueSettlements(db, journal, nowMs)) {
    const res = await settleChargeBatch(db, items);
    const at = (match: (r: B.SettlementItemResult) => boolean) =>
      items.filter((_, i) => match(res.items[i]!));
    const done = at((r) => r.status !== "ERROR");
    const rejected = at((r) => r.status === "ERROR" && !r.retryable);
    if (done.length > 0) {
      const results = res.items.filter((r) => r.status !== "ERROR");
      if (!(await syncSettled(db, qg, done, results, res))) break;
      await forgetSettlements(
        db,
        journal,
        done.map((item) => item.requestId),
      );
      recovered += done.length;
    }
    if (rejected.length > 0) {
      await refuseSettlements(db, rejected, nowMs + REFUSED_RETRY_MS);
      await journal.record(rejected, nowMs + REFUSED_RETRY_MS);
      await keepHolds(db, qg, rejected);
      refused += rejected.length;
      for (const [i, item] of items.entries()) {
        const { status, retryable, errorCode, error } = res.items[i]!;
        if (status === "ERROR" && !retryable)
          report(db, {
            code: "settlement_refused",
            subject: item.requestId,
            error,
            detail: { error_code: errorCode, item },
          });
      }
    }
    if (done.length + rejected.length < items.length) break;
  }
  return { recovered, refused };
}

function hashLane(orgId: string, lanes: number): number {
  let h = 2166136261;
  for (let i = 0; i < orgId.length; i++) h = Math.imul(h ^ orgId.charCodeAt(i), 16777619);
  return (h >>> 0) % lanes;
}

export function createSettlementBatcher(
  db: SQL,
  qg: B.QuotaGuard | null,
  opts?: B.SettlementBatcherOptions,
): B.SettlementBatcher {
  const laneCount = Math.max(1, Math.trunc(opts?.lanes ?? 4));
  const lowMs = Math.max(0, Math.trunc(opts?.lowLoadFlushMs ?? 1));
  const highMs = Math.max(lowMs, Math.trunc(opts?.highLoadFlushMs ?? 3));
  const highThr = Math.max(2, Math.trunc(opts?.highLoadThreshold ?? 16));
  const maxBatch = Math.max(1, Math.trunc(opts?.maxBatchSize ?? 256));
  const retryWindowMs = Math.max(0, Math.trunc(opts?.retryWindowMs ?? 300_000));
  const drainRetryMs = Math.max(0, Math.trunc(opts?.drainRetryMs ?? 5_000));
  const journal = qg?.settlementJournal;
  const journaling = new Set<Promise<void>>();
  let databaseDown = false;
  let probe: Promise<boolean> | null = null;
  let probedAtMs = 0;
  type Ent = {
    item: B.SettlementItem;
    recording: Promise<boolean>;
    onRecorded: (() => void) | undefined;
    attempts: number;
    retryUntilMs: number;
    resolve: (r: B.SettlementItemResult) => void;
    reject: (e: unknown) => void;
  };
  type Lane = {
    q: Ent[];
    retries: Map<Ent, ReturnType<typeof setTimeout>>;
    t: ReturnType<typeof setTimeout> | null;
    highArmed: boolean;
    armedAtMs: number;
    run: Promise<void> | null;
  };
  const lanes: Lane[] = Array.from({ length: laneCount }, () => ({
    q: [],
    retries: new Map(),
    t: null,
    highArmed: false,
    armedAtMs: 0,
    run: null,
  }));

  const stopT = (l: Lane) => {
    if (l.t) {
      clearTimeout(l.t);
      l.t = null;
    }
    l.highArmed = false;
  };
  const armTimer = (l: Lane, delayMs: number, highArmed: boolean) => {
    l.highArmed = highArmed;
    l.t = setTimeout(() => {
      l.t = null;
      l.highArmed = false;
      start(l);
    }, delayMs);
  };
  const schedule = (l: Lane) => {
    if (l.run || !l.q.length) return;
    if (l.q.length >= maxBatch) {
      stopT(l);
      start(l);
    } else if (!l.t) {
      const high = l.q.length >= highThr;
      l.armedAtMs = Date.now();
      armTimer(l, high ? highMs : lowMs, high);
    } else if (!l.highArmed && highMs > lowMs && l.q.length >= highThr) {
      clearTimeout(l.t);
      const elapsed = Date.now() - l.armedAtMs;
      const remaining = Math.max(1, highMs - elapsed);
      armTimer(l, remaining, true);
    }
  };
  const requeue = (l: Lane, e: Ent) => {
    clearTimeout(l.retries.get(e));
    l.retries.delete(e);
    l.q.push(e);
  };
  const retryLater = (l: Lane, e: Ent): boolean => {
    if (Date.now() >= e.retryUntilMs) return false;
    e.attempts += 1;
    const delayMs = Math.min(5_000, 50 * 2 ** Math.min(e.attempts, 7));
    l.retries.set(
      e,
      setTimeout(() => {
        requeue(l, e);
        schedule(l);
      }, delayMs),
    );
    return true;
  };
  const record = async (
    items: readonly B.SettlementItem[],
    delayMs = RECOVERY_LEASE_MS,
  ): Promise<boolean> => {
    if (!journal) return false;
    const due = Date.now() + delayMs;
    try {
      await journal.record(items, due);
    } catch {
      return false;
    }
    try {
      await saveFinalBatch(db, items, due, delayMs === REFUSED_RETRY_MS);
    } catch (error) {
      if (!isPgUnavailable(error)) report(db, { code: "settlement_recovery_failed", error });
    }
    return true;
  };
  const keepRecorded = async (
    entries: readonly Ent[],
    delayMs: number,
  ): Promise<ReadonlySet<Ent>> => {
    const charges = entries.filter((e) => e.item.status === "SETTLED");
    if (charges.length === 0) return new Set();
    const items = charges.map((e) => e.item);
    const renewing = record(items, delayMs);
    const recordedBefore = await Promise.all(charges.map((e) => e.recording));
    const renewed = (await renewing) || (await record(items, delayMs));
    const recorded = charges.filter((_, i) => renewed || recordedBefore[i]);
    for (const [i, e] of charges.entries()) {
      if (!renewed || recordedBefore[i]) continue;
      e.recording = Promise.resolve(true);
      e.onRecorded?.();
    }
    return new Set(recorded);
  };
  const markDatabase = (results: readonly B.SettlementItemResult[]) => {
    databaseDown = results.some((result) => result.databaseDown);
  };
  const probeDatabase = async (): Promise<boolean> => {
    const { promise: expired, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => resolve(false), DATABASE_PROBE_MS);
    const answered = db`SELECT 1`.then(
      () => true,
      () => false,
    );
    const ready = await Promise.race([answered, expired]);
    clearTimeout(timer);
    databaseDown = !ready;
    probedAtMs = Date.now();
    probe = null;
    return ready;
  };
  const track = (work: Promise<void>) => {
    const run = work
      .catch((error: unknown) => report(db, { code: "settlement_recovery_failed", error }))
      .finally(() => journaling.delete(run));
    journaling.add(run);
  };
  function writeQueue<T>(write: (batch: T[]) => Promise<void>) {
    let pending: T[] = [];
    let active = 0;
    let cancel: (() => void) | undefined;
    const flush = () => {
      cancel?.();
      cancel = undefined;
      if (!pending.length) return;
      const batch = pending;
      pending = [];
      active++;
      track(
        write(batch).finally(() => {
          active--;
        }),
      );
    };
    const push = (entry: T) => {
      pending.push(entry);
      if (pending.length >= maxBatch) return flush();
      if (pending.length !== 1) return;
      if (active && highMs > 0) {
        const timer = setTimeout(flush, Math.min(2, highMs));
        cancel = () => clearTimeout(timer);
      } else {
        const immediate = setImmediate(flush);
        cancel = () => clearImmediate(immediate);
      }
    };
    return { push, flush };
  }
  const initialWrites = writeQueue<{
    item: B.SettlementItem;
    resolve: (stored: boolean) => void;
  }>(async (batch) => {
    const stored = await record(batch.map((e) => e.item));
    for (const entry of batch) entry.resolve(stored);
  });
  const recordFinal = (item: B.SettlementItem) =>
    new Promise<boolean>((resolve) => initialWrites.push({ item, resolve }));
  const checkpoints = writeQueue<{
    item: B.SettlementItem;
    final: boolean;
    resolve: (result: boolean | undefined) => void;
  }>(async (batch) => {
    let stored: readonly boolean[] = [];
    try {
      const due = Date.now() + RECOVERY_LEASE_MS;
      const writable = await journal!.writeStreams(batch, due);
      const saved = await saveStreamBatch(
        db,
        batch.filter((_, i) => writable[i]),
        due,
      );
      stored = batch.map((entry, i) => !!writable[i] && saved.has(entry.item.requestId));
    } finally {
      for (const [i, entry] of batch.entries()) entry.resolve(stored[i]);
    }
  });
  const writeStream = (item: B.SettlementItem, final: boolean) =>
    new Promise<boolean | undefined>((resolve) => {
      if (!journal) return resolve(undefined);
      checkpoints.push({ item, final, resolve });
    });
  let cleanup: string[] = [];
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const flushCleanup = () => {
    clearTimeout(cleanupTimer);
    cleanupTimer = undefined;
    if (!journal || !cleanup.length) return;
    const ids = cleanup;
    cleanup = [];
    track(forgetSettlements(db, journal, ids));
  };
  const forget = (entries: readonly Ent[]) => {
    const charges = entries.filter((e) => e.item.status === "SETTLED");
    if (!journal || charges.length === 0) return;
    track(
      Promise.all(charges.map((e) => e.recording)).then(() => {
        for (const { item } of charges) {
          cleanup.push(item.requestId);
          if (cleanup.length >= maxBatch) flushCleanup();
        }
        if (cleanup.length) cleanupTimer ??= setTimeout(flushCleanup, Math.min(highMs, 10));
      }),
    );
  };
  const start = (l: Lane) => {
    if (l.run || !l.q.length) return;
    l.run = (async () => {
      while (l.q.length) {
        const batch = l.q.splice(0, maxBatch);
        try {
          const res = await settleChargeBatch(
            db,
            batch.map((e) => e.item),
          );
          markDatabase(res.items);
          const failing = (retryable: boolean) =>
            batch.filter((_, i) => {
              const result = res.items[i]!;
              return result.status === "ERROR" && Boolean(result.retryable) === retryable;
            });
          const waiting = await keepRecorded(failing(true), RECOVERY_LEASE_MS);
          const refused = await keepRecorded(failing(false), REFUSED_RETRY_MS);
          const done: Ent[] = [];
          const results: B.SettlementItemResult[] = [];
          const kept: Ent[] = [];
          const retried: Ent[] = [];
          for (const [i, e] of batch.entries()) {
            const result = res.items[i]!;
            if (waiting.has(e) && retryLater(l, e)) {
              retried.push(e);
              continue;
            }
            const failure = {
              subject: e.item.requestId,
              error: result.error,
              detail: { error_code: result.errorCode, item: e.item },
            };
            if (waiting.has(e) || refused.has(e)) {
              report(
                db,
                waiting.has(e)
                  ? { ...failure, code: "settlement_deferred", subject: e.item.organizationId }
                  : { ...failure, code: "settlement_refused" },
              );
              kept.push(e);
              continue;
            }
            if (result.status === "ERROR" && e.item.status === "SETTLED")
              report(db, { ...failure, code: "settlement_lost" });
            done.push(e);
            results.push(result);
          }
          if (retried.length > 0) {
            const failure = res.items.find((result) => result.retryable)!;
            report(db, {
              code: "settlement_retry",
              error: failure.error,
              detail: { count: retried.length, error_code: failure.errorCode },
            });
          }
          if (qg) {
            const items = done.map((e) => e.item);
            const held = kept.map((e) => e.item);
            const [synced] = await Promise.all([
              syncSettled(db, qg, items, results, res),
              keepHolds(db, qg, held),
            ]);
            if (synced) forget(done.filter((_, i) => PAID.has(results[i]!.status)));
          }
          for (const [i, e] of done.entries()) e.resolve(results[i]!);
          for (const e of kept) {
            const result = res.items[batch.indexOf(e)]!;
            e.resolve({ ...result, status: "DEFERRED", chargeId: e.item.id ?? null });
          }
        } catch (e) {
          batch.forEach((ent) => ent.reject(e));
        }
      }
    })().finally(() => {
      l.run = null;
      schedule(l);
    });
  };
  return {
    async databaseReady() {
      if (!databaseDown) return true;
      if (!probe && Date.now() - probedAtMs < DATABASE_PROBE_MS) return false;
      probe ??= probeDatabase();
      return probe;
    },
    checkpoint: async (item) => (await writeStream(item, false)) === true,
    async submit(item, onRecorded, source) {
      const dated = { ...item, createdAt: item.createdAt ?? new Date().toISOString() };
      let recording: Promise<boolean>;
      if (source === "stream") {
        const stored = await writeStream(dated, true);
        if (!stored)
          return failedItem(
            dated,
            new B.BillingError(
              stored === false ? "settlement_claimed" : "billing_unavailable",
              "Stream settlement ownership could not be confirmed",
              503,
            ),
          );
        recording = Promise.resolve(true);
      } else {
        recording =
          journal && item.status === "SETTLED" ? recordFinal(dated) : Promise.resolve(false);
      }
      return new Promise<B.SettlementItemResult>((resolve, reject) => {
        const l = lanes[hashLane(item.organizationId, laneCount)]!;
        if (onRecorded)
          void recording.then((stored) => {
            if (stored) onRecorded();
          });
        l.q.push({
          item: dated,
          recording,
          onRecorded,
          attempts: 0,
          retryUntilMs: Date.now() + retryWindowMs,
          resolve,
          reject,
        });
        schedule(l);
      });
    },
    async drain() {
      initialWrites.flush();
      checkpoints.flush();
      const retryUntilMs = Date.now() + drainRetryMs;
      for (;;) {
        const wait: Promise<void>[] = [];
        for (const l of lanes) {
          stopT(l);
          for (const e of l.retries.keys()) {
            e.retryUntilMs = Math.min(e.retryUntilMs, retryUntilMs);
            requeue(l, e);
          }
          start(l);
          if (l.run) wait.push(l.run);
        }
        if (!wait.length) {
          await Promise.all(journaling);
          flushCleanup();
          if (journaling.size || lanes.some((l) => l.q.length || l.run || l.retries.size)) continue;
          return;
        }
        await Promise.all(wait);
        if (lanes.some((l) => l.retries.size > 0)) await Bun.sleep(100);
      }
    },
  };
}
