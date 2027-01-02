import type { ApiKeySpendWindow } from "@gateway/db";
import { RedisClient } from "bun";
import { BILLING_LUA_SCRIPTS, type BillingLuaScriptName } from "./lua-scripts.ts";
import {
  type LuaRunner,
  type NormalizedReserve,
  type SyncSettleEntry,
  buildReserveBatchArgs,
  buildReserveMultiArgs,
  memberAllocationArgs,
  orgBalanceArgs,
  parseReserveReply,
  runMultiOrgSyncSettleBatch,
  runRenewHoldBatch,
} from "./quota-redis-batch.ts";
import { createRedisSettlementJournal } from "./settlement-journal.ts";
import { SUBSIDY_WINDOW_MS } from "./subsidy-budget.ts";
import * as B from "./types.ts";

export type RedisQuotaGuardOptions = Partial<
  Record<"keyPrefix" | "defaultGwId", string | undefined>
> &
  Partial<Record<"defaultHoldTtlMs" | "connectionTimeoutMs", number | undefined>> & {
    ownsClient?: boolean | undefined;
    onReserveTiming?: ((queueMs: number, roundTripMs: number) => void) | undefined;
  };

const RESERVE_BATCH_MAX = 256;
const RESERVE_COALESCE_MS = 1;
const SYNC_COALESCE_MAX = 512;
const SYNC_COALESCE_MS = 2;
const SWEEP_SLICE_LIMIT = 256;
const SWEEP_MAX_SLICES_PER_ORG = 512;

const toErr = (e: unknown, ctx: string) =>
  e instanceof B.QuotaUnavailableError
    ? e
    : new B.QuotaUnavailableError(`${ctx}: ${e instanceof Error ? e.message : String(e)}`, {
        cause: e,
      });

function asMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = String(raw[i + 1]);
    return out;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>))
    if (v !== null && v !== undefined) out[k] = String(v);
  return out;
}

type SocketChannel = {
  send: (cmd: string, args: readonly (string | number)[]) => Promise<unknown>;
  runLua: LuaRunner;
  evalLua: LuaRunner;
  luaFlag: (
    name: BillingLuaScriptName,
    keys: readonly string[],
    args: readonly (string | number)[],
  ) => Promise<boolean>;
};

function createSocketChannel(client: RedisClient, isClosed: () => boolean): SocketChannel {
  let connP: Promise<void> | null = null;
  const send = async (cmd: string, args: readonly (string | number)[]): Promise<unknown> => {
    if (isClosed()) throw new B.QuotaUnavailableError("Redis quota client is closed");
    if (!client.connected) {
      if (!connP)
        connP = client.connect().finally(() => {
          connP = null;
        });
      try {
        await connP;
      } catch (e) {
        throw toErr(e, "Redis connect");
      }
    }
    try {
      return (await client.send(cmd, args)) as unknown;
    } catch (e) {
      throw toErr(e, `Redis ${cmd}`);
    }
  };
  const evalLua: LuaRunner = (name, keys, args) =>
    send("EVAL", [BILLING_LUA_SCRIPTS[name].source, keys.length, ...keys, ...args]);
  const runLua: LuaRunner = async (name, keys, args) => {
    const def = BILLING_LUA_SCRIPTS[name];
    try {
      return await send("EVALSHA", [def.sha1, keys.length, ...keys, ...args]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (!msg.includes("NOSCRIPT")) throw toErr(e, name);
      return evalLua(name, keys, args);
    }
  };
  const luaFlag = async (
    name: BillingLuaScriptName,
    keys: readonly string[],
    args: readonly (string | number)[],
  ) => B.toNum(await runLua(name, keys, args), name) === 1;
  return { send, runLua, evalLua, luaFlag };
}

type PendingReserve = {
  req: B.ReserveRequest;
  n: NormalizedReserve;
  enqueuedAt: number;
  resolve: (r: B.ReserveResult) => void;
  reject: (e: unknown) => void;
};

type PendingSyncBatch = {
  readonly reqs: readonly B.SyncSettleRequest[];
  readonly resolve: (r: B.SyncSettleResult[]) => void;
  readonly reject: (e: unknown) => void;
};

export function createRedisQuotaGuard(
  redisUrlOrClient: string | RedisClient,
  opts?: RedisQuotaGuardOptions,
): B.QuotaGuard {
  const p = opts?.keyPrefix ?? B.DEFAULT_KEY_PREFIX;
  const defTtl = opts?.defaultHoldTtlMs ?? B.DEFAULT_HOLD_TTL_MS;
  const defGw = opts?.defaultGwId ?? "";
  B.assertNoPipe(p, "keyPrefix");
  B.assertNoPipe(defGw, "defaultGwId");
  const owns = opts?.ownsClient ?? typeof redisUrlOrClient === "string";
  const clientOpts = {
    connectionTimeout: opts?.connectionTimeoutMs ?? 2000,
    enableOfflineQueue: false,
    enableAutoPipelining: true,
    autoReconnect: true,
    maxRetries: 2,
  };
  const client =
    typeof redisUrlOrClient === "string"
      ? new RedisClient(redisUrlOrClient, clientOpts)
      : redisUrlOrClient;

  let closed = false;
  const isClosed = () => closed;
  const ch = createSocketChannel(client, isClosed);

  const actK = `${p}:holds:active_orgs`;
  const epK = `${p}:config:epoch`;
  const orgK = (id: string) => [
    `${p}:quota:org:${id}`,
    `${p}:holds:meta:${id}`,
    `${p}:holds:exp:${id}`,
    actK,
  ];

  const onReserveTiming = opts?.onReserveTiming;
  let pendingReserves: PendingReserve[] = [];
  let activeReserves = 0;
  let syncFirst = false;
  let cancelReserveTimer: (() => void) | undefined;

  const scheduleReserves = () => {
    if (cancelReserveTimer || !pendingReserves.length) return;
    if (activeReserves > 0) {
      const timer = setTimeout(flushPending, RESERVE_COALESCE_MS);
      cancelReserveTimer = () => clearTimeout(timer);
      return;
    }
    const immediate = setImmediate(() => {
      if (pendingReserves.length < 2) return flushPending();
      const next = setImmediate(flushPending);
      cancelReserveTimer = () => clearImmediate(next);
    });
    cancelReserveTimer = () => clearImmediate(immediate);
  };

  const reportReserveTimings = (entries: PendingReserve[], sentAt: number) => {
    if (!onReserveTiming) return;
    const roundTripMs = performance.now() - sentAt;
    for (const entry of entries) {
      try {
        onReserveTiming(sentAt - entry.enqueuedAt, roundTripMs);
      } catch {}
    }
  };

  const dispatchReserveSlice = (slice: PendingReserve[], runLua: LuaRunner) => {
    const byOrg = new Map<string, PendingReserve[]>();
    for (let i = 0; i < slice.length; i++) {
      const ent = slice[i]!;
      let list = byOrg.get(ent.n.orgId);
      if (!list) {
        list = [];
        byOrg.set(ent.n.orgId, list);
      }
      list.push(ent);
    }
    let ordered: PendingReserve[];
    let keys: string[];
    let args: string[];
    let scriptLabel: "RESERVE_BATCH" | "RESERVE_MULTI";
    if (byOrg.size === 1) {
      const [orgId, list] = byOrg.entries().next().value!;
      ordered = list;
      scriptLabel = "RESERVE_BATCH";
      keys = [...orgK(orgId), epK];
      args = buildReserveBatchArgs(p, orgId, list);
    } else {
      const built = buildReserveMultiArgs(p, byOrg);
      ordered = built.ordered;
      scriptLabel = "RESERVE_MULTI";
      keys = [actK, epK];
      args = built.args;
    }
    activeReserves += 1;
    const sentAt = onReserveTiming ? performance.now() : 0;
    runLua(scriptLabel, keys, args)
      .then(
        (raw) => {
          reportReserveTimings(slice, sentAt);
          if (!Array.isArray(raw) || raw.length !== ordered.length) {
            const err = new B.QuotaUnavailableError(`Bad ${scriptLabel} reply`);
            for (const ent of ordered) ent.reject(err);
            return;
          }
          for (let i = 0; i < ordered.length; i++) {
            try {
              ordered[i]!.resolve(parseReserveReply(raw[i], ordered[i]!.n));
            } catch (e) {
              ordered[i]!.reject(e);
            }
          }
        },
        (e) => {
          reportReserveTimings(slice, sentAt);
          for (const ent of ordered) ent.reject(e);
        },
      )
      .finally(() => {
        activeReserves -= 1;
        if (!closed && activeReserves === 0 && pendingReserves.length > 0) {
          flushPending();
        }
      });
  };

  const flushReserves = (runLua: LuaRunner) => {
    cancelReserveTimer?.();
    cancelReserveTimer = undefined;
    if (!pendingReserves.length) return;
    const batch = pendingReserves;
    pendingReserves = [];
    for (let off = 0; off < batch.length; off += RESERVE_BATCH_MAX) {
      dispatchReserveSlice(batch.slice(off, off + RESERVE_BATCH_MAX), runLua);
    }
  };

  let pendingSyncs: PendingSyncBatch[] = [];
  let pendingSyncCount = 0;
  let activeSyncs = 0;
  let cancelSyncTimer: (() => void) | undefined;

  const scheduleSyncs = () => {
    if (cancelSyncTimer || !pendingSyncs.length) return;
    if (activeSyncs > 0) {
      const timer = setTimeout(flushPending, SYNC_COALESCE_MS);
      cancelSyncTimer = () => clearTimeout(timer);
    } else {
      const immediate = setImmediate(flushPending);
      cancelSyncTimer = () => clearImmediate(immediate);
    }
  };

  const flushSyncs = (runLua: LuaRunner) => {
    cancelSyncTimer?.();
    cancelSyncTimer = undefined;
    if (!pendingSyncs.length) return;
    const callers = pendingSyncs;
    pendingSyncs = [];
    pendingSyncCount = 0;
    const byOrg = new Map<string, SyncSettleEntry[]>();
    let flatIdx = 0;
    for (let c = 0; c < callers.length; c++) {
      const reqs = callers[c]!.reqs;
      for (let i = 0; i < reqs.length; i++) {
        const req = reqs[i]!;
        let list = byOrg.get(req.organizationId);
        if (!list) {
          list = [];
          byOrg.set(req.organizationId, list);
        }
        list.push({ idx: flatIdx++, req });
      }
    }
    activeSyncs += 1;
    runMultiOrgSyncSettleBatch(runLua, p, orgK, actK, byOrg)
      .then(
        (resolved) => {
          let offset = 0;
          for (const caller of callers) {
            const end = offset + caller.reqs.length;
            caller.resolve(callers.length === 1 ? resolved : resolved.slice(offset, end));
            offset = end;
          }
        },
        (err) => {
          for (const caller of callers) caller.reject(err);
        },
      )
      .finally(() => {
        activeSyncs -= 1;
        if (!closed && activeSyncs === 0 && pendingSyncs.length > 0) {
          flushPending();
        }
      });
  };

  function flushPending() {
    const runLua = pendingReserves.length && pendingSyncCount ? ch.evalLua : ch.runLua;
    if (syncFirst && pendingSyncCount) flushSyncs(runLua);
    if (pendingReserves.length) flushReserves(runLua);
    if (pendingSyncCount) flushSyncs(runLua);
  }

  const syncBalance = async (s: B.HydratedOrgBalance) => {
    B.assertOrgBalance(s);
    return ch.luaFlag(
      "HYDRATE_IF_NEWER",
      [`${p}:quota:org:${s.organizationId}`, `${p}:holds:meta:${s.organizationId}`],
      [...orgBalanceArgs(s), s.hasPendingCharges ? "1" : "0"],
    );
  };

  const syncMemberAllocation = (s: B.HydratedMemberAllocation) => {
    B.assertMemberAllocation(s);
    return ch.luaFlag(
      "HYDRATE_MEMBER_IF_NEWER",
      [`${p}:quota:member:${s.organizationId}:${s.userId}`, `${p}:holds:meta:${s.organizationId}`],
      [...memberAllocationArgs(s), s.userId],
    );
  };

  return {
    async reserve(req: B.ReserveRequest): Promise<B.ReserveResult> {
      if (closed) throw new B.QuotaUnavailableError("Redis quota client is closed");
      const n = B.normalizeReserveRequest(req, defTtl, defGw, req.nowMs ?? Date.now());
      if (pendingReserves.length && pendingSyncCount && !syncFirst) flushPending();
      if (!pendingReserves.length) syncFirst = pendingSyncCount > 0;
      return new Promise<B.ReserveResult>((resolve, reject) => {
        const enqueuedAt = onReserveTiming ? performance.now() : 0;
        pendingReserves.push({ req, n, enqueuedAt, resolve, reject });
        if (pendingReserves.length >= RESERVE_BATCH_MAX) {
          flushPending();
        } else if (pendingReserves.length === 1) {
          scheduleReserves();
        }
      });
    },
    async keepHold(req) {
      B.assertKeepHoldRequest(req);
      return ch.luaFlag("KEEP_HOLD", orgK(req.organizationId), [
        p,
        req.organizationId,
        req.requestId,
        `${req.holdAtoms}`,
        Math.trunc(req.ttlMs),
        `${req.actualTokens}`,
        req.apiKeyId ?? "",
        req.spendWindowKey ?? "",
        req.memberUserId ?? "",
      ]);
    },
    async topUpHold(
      orgId: string,
      requestId: string,
      deltaAtoms: bigint,
      topUpOpts?: B.TopUpHoldOptions,
    ): Promise<B.TopUpHoldResult> {
      B.assertNoPipe(orgId, "orgId");
      B.assertNoPipe(requestId, "requestId");
      B.assertNonNegAtoms(deltaAtoms, "deltaAtoms");
      const minBal = topUpOpts?.minBalanceAtoms ?? 0n;
      B.assertNonNegAtoms(minBal, "minBalanceAtoms");
      if (topUpOpts?.nowMs !== undefined) B.assertNonNegFiniteMs(topUpOpts.nowMs, "nowMs");
      const spendLimit = topUpOpts?.spendLimitAtoms ?? null;
      if (spendLimit !== null) B.assertNonNegAtoms(spendLimit, "spendLimitAtoms");
      const reply = await ch.runLua(
        "TOP_UP_HOLD",
        [`${p}:quota:org:${orgId}`, `${p}:holds:meta:${orgId}`],
        [
          p,
          orgId,
          requestId,
          `${deltaAtoms}`,
          `${minBal}`,
          spendLimit !== null ? `${spendLimit}` : "-1",
        ],
      );
      if (!Array.isArray(reply) || reply.length < 2)
        throw new B.QuotaUnavailableError("Bad TOP_UP_HOLD reply");
      const [st, det] = [String(reply[0]), String(reply[1] ?? "")];
      if (st === "OK") return { status: "OK", newHoldAtoms: B.toBigInt(det, "newHoldAtoms") };
      return { status: "REJECT", reason: det as B.TopUpHoldRejectReason };
    },
    async shrinkHold(orgId, requestId, targetAtoms) {
      B.assertNoPipe(orgId, "orgId");
      B.assertNoPipe(requestId, "requestId");
      B.assertNonNegAtoms(targetAtoms, "targetAtoms");
      const reply = await ch.runLua(
        "SHRINK_HOLD",
        [`${p}:quota:org:${orgId}`, `${p}:holds:meta:${orgId}`],
        [p, orgId, requestId, `${targetAtoms}`],
      );
      if (!Array.isArray(reply)) throw new B.QuotaUnavailableError("Bad SHRINK_HOLD reply");
      if (reply.length === 0) return null;
      return {
        holdAtoms: B.toBigInt(reply[0], "holdAtoms"),
        overdraftAtoms: B.toBigInt(reply[1], "overdraftAtoms"),
      };
    },
    renewHoldBatch: (items) => runRenewHoldBatch(ch.runLua, p, items, defTtl),
    releaseHold: (orgId, reqId) => {
      return ch.luaFlag("RELEASE_HOLD", orgK(orgId), [p, orgId, reqId]);
    },
    async syncSettleBatch(reqs) {
      if (!reqs.length) return [];
      if (closed) throw new B.QuotaUnavailableError("Redis quota client is closed");
      for (let i = 0; i < reqs.length; i++) {
        B.assertSyncSettleRequest(reqs[i]!);
      }
      if (pendingReserves.length && pendingSyncCount && syncFirst) flushPending();
      return new Promise<B.SyncSettleResult[]>((resolve, reject) => {
        pendingSyncs.push({ reqs: reqs.slice(), resolve, reject });
        pendingSyncCount += reqs.length;
        if (pendingSyncCount >= SYNC_COALESCE_MAX) {
          flushPending();
        } else if (pendingSyncs.length === 1) {
          scheduleSyncs();
        }
      });
    },
    syncBalance,
    hydrateKey: (s: B.HydratedKeySpend, win?: ApiKeySpendWindow) => {
      B.assertKeySpend(s);
      return ch.luaFlag(
        "HYDRATE_KEY_IF_NEWER",
        [
          `${p}:quota:key:${s.apiKeyId}:${s.windowKey}`,
          s.organizationId ? `${p}:holds:meta:${s.organizationId}` : "",
        ],
        [
          `${s.spentAtoms}`,
          `${s.spendVersion}`,
          `${B.resolveWindowExpireSec(s.windowKey, win)}`,
          s.apiKeyId,
          s.windowKey,
        ],
      );
    },
    syncMemberAllocation,
    heartbeat: async (gwId, ttlSec = B.DEFAULT_GATEWAY_HEARTBEAT_TTL_SEC) => {
      B.assertNoPipe(gwId, "gwId");
      await ch.send("SET", [`${p}:gw:alive:${gwId}`, "1", "EX", Math.max(1, Math.trunc(ttlSec))]);
    },
    async sweepOrphanHolds(sweepOpts) {
      const raw = await ch.send("SMEMBERS", [actK]);
      const ids = Array.isArray(raw) ? raw.map(String) : [];
      if (!ids.length) return { orgsScanned: 0, holdsSwept: 0 };
      const grace = String(
        Math.max(
          0,
          Math.trunc(sweepOpts?.deadGraceMs ?? B.DEFAULT_GATEWAY_HEARTBEAT_TTL_SEC * 1000),
        ),
      );
      const counts = await Promise.all(
        ids.map(async (id) => {
          let cursor = "0";
          let swept = 0;
          for (let slice = 0; slice < SWEEP_MAX_SLICES_PER_ORG; slice++) {
            const reply = await ch.runLua("SWEEP_EXPIRED", orgK(id), [
              p,
              id,
              grace,
              cursor,
              `${SWEEP_SLICE_LIMIT}`,
            ]);
            if (Array.isArray(reply)) {
              swept += B.toNum(reply[0] ?? 0, "sw");
              cursor = String(reply[1] ?? "0");
              if (B.toNum(reply[2] ?? 0, "more") !== 1) break;
            } else {
              swept += B.toNum(reply ?? 0, "sw");
              break;
            }
          }
          return swept;
        }),
      );
      return {
        orgsScanned: ids.length,
        holdsSwept: counts.reduce<number>((s, c) => s + c, 0),
      };
    },
    settlementJournal: createRedisSettlementJournal(
      (command, args) => {
        flushPending();
        return ch.send(command, args);
      },
      (name, keys, args) => {
        flushPending();
        return ch.runLua(name, keys, args);
      },
      p,
    ),
    applySubsidy: async (req) => {
      const nowMs = B.assertSubsidyRequest(req);
      const key = `${p}:subsidy:${req.budgetKey}`;
      const granted = await ch.runLua(
        "APPLY_SUBSIDY",
        [key, `${key}:amounts`],
        [
          req.mode,
          req.id,
          `${req.amountAtoms}`,
          `${req.maxPerRequestAtoms}`,
          `${req.maxPerHourAtoms}`,
          `${nowMs}`,
          `${SUBSIDY_WINDOW_MS}`,
        ],
      );
      return B.toBigInt(String(granted), "granted");
    },
    publishConfigEpoch: async () => {
      const ep = B.toNum(await ch.send("INCR", [epK]), "ep");
      await ch.send("PUBLISH", [`${p}:config:invalidate`, `${ep}`]).catch(() => undefined);
      return ep;
    },
    getConfigEpoch: async () => {
      const r = await ch.send("GET", [epK]);
      return r === null || r === undefined ? 0 : B.toNum(r, "ep");
    },
    revokeKeyTombstone: async (h, ttlSec) => {
      if (ttlSec !== undefined) {
        if (!Number.isFinite(ttlSec) || ttlSec < 0) {
          throw new B.BillingError("INVALID_ARGUMENT", "ttlSec must be finite and nonnegative");
        }
      }
      await ch.send(
        "SET",
        ttlSec !== undefined && ttlSec > 0
          ? [`${p}:key:revoked:${h}`, "1", "EX", Math.max(1, Math.ceil(ttlSec))]
          : [`${p}:key:revoked:${h}`, "1"],
      );
    },
    clearKeyTombstone: async (h) => {
      await ch.send("DEL", [`${p}:key:revoked:${h}`]);
    },
    async countRequest({ organizationId, apiKeyId, orgRpmLimit, rpmLimit, nowMs }) {
      if (nowMs !== undefined) B.assertNonNegFiniteMs(nowMs, "nowMs");
      const limits = [
        B.assertNonNegLimit(orgRpmLimit, "orgRpmLimit"),
        B.assertNonNegLimit(rpmLimit, "rpmLimit"),
      ];
      if (limits.every((limit) => limit <= 0)) return { allowed: true };
      const args = [p, organizationId, apiKeyId, ...limits.map(String)];
      const reply = await ch.runLua("COUNT_REQUEST", [], args);
      if (!Array.isArray(reply)) throw new B.QuotaUnavailableError("Bad COUNT_REQUEST reply");
      if (reply.length === 0) return { allowed: true };
      const [scope, limit, retryAfterMs] = reply;
      return {
        allowed: false,
        rateLimit: B.requestRateLimit(
          scope === "org" ? "org" : "api_key",
          B.toNum(limit, "limit"),
          B.toNum(retryAfterMs, "retry_after"),
        ),
      };
    },
    isKeyRevoked: async (h) =>
      B.toNum(await ch.send("EXISTS", [`${p}:key:revoked:${h}`]), "rv") === 1,
    async inspectOrgState(orgId) {
      const [h, cnt] = await Promise.all([
        ch.send("HGETALL", [`${p}:quota:org:${orgId}`]),
        ch.send("HLEN", [`${p}:holds:meta:${orgId}`]),
      ]);
      const f = asMap(h);
      if (!Object.keys(f).length) return null;
      const [bi, nm] = [
        (k: string) => B.toBigInt(f[k] ?? "0", k),
        (k: string) => B.toNum(f[k] ?? "0", k),
      ];
      return {
        organizationId: orgId,
        availAtoms: bi("avail_atoms"),
        reservedAtoms: bi("reserved_atoms"),
        overdraftAtoms: bi("overdraft_atoms"),
        balanceVersion: bi("balance_version"),
        hydratedAsOfMs: nm("hydrated_as_of_ms"),
        frozenDebt: f.frozen_debt === "1",
        nextExpiryMs: nm("next_expiry_ms"),
        inflight: nm("inflight"),
        holdsCount: B.toNum(cnt ?? 0, "c"),
      };
    },
    async inspectKeySpend(apiKeyId, windowKey) {
      const f = asMap(await ch.send("HGETALL", [`${p}:quota:key:${apiKeyId}:${windowKey}`]));
      if (!Object.keys(f).length) return null;
      const bi = (k: string) => B.toBigInt(f[k] ?? "0", k);
      return {
        apiKeyId,
        windowKey,
        spentAtoms: bi("spent_atoms"),
        reservedAtoms: bi("reserved_atoms"),
        spendVersion: bi("spend_version"),
      };
    },
    async inspectMemberAllocation(orgId, userId) {
      const f = asMap(await ch.send("HGETALL", [`${p}:quota:member:${orgId}:${userId}`]));
      if (!Object.keys(f).length) return null;
      const bi = (k: string) => B.toBigInt(f[k] ?? "0", k);
      const nm = (k: string) => B.toNum(f[k] ?? "0", k);
      return {
        organizationId: orgId,
        userId,
        allocatedAtoms: bi("allocated_atoms"),
        spentAtoms: bi("spent_atoms"),
        reservedAtoms: bi("reserved_atoms"),
        allocationVersion: bi("allocation_version"),
        expiresAtMs: nm("expires_at_ms"),
        revoked: f.revoked === "1",
      };
    },
    listActiveHoldOrgs: async () => {
      const r = await ch.send("SMEMBERS", [actK]);
      return Array.isArray(r) ? r.map(String).sort() : [];
    },
    ping: async () =>
      ch
        .send("PING", [])
        .then((r) => r === "PONG")
        .catch(() => false),
    close: async () => {
      closed = true;
      cancelReserveTimer?.();
      cancelReserveTimer = undefined;
      for (const entry of pendingReserves) {
        entry.reject(new B.QuotaUnavailableError("Redis quota client is closed"));
      }
      pendingReserves = [];
      cancelSyncTimer?.();
      cancelSyncTimer = undefined;
      for (const caller of pendingSyncs) {
        caller.reject(new B.QuotaUnavailableError("Redis quota client is closed"));
      }
      pendingSyncs = [];
      pendingSyncCount = 0;
      if (owns) {
        client.close();
      }
    },
  };
}
