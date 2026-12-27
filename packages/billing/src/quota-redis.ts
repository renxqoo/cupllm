import type { ApiKeySpendWindow } from "@gateway/db";
import { RedisClient } from "bun";
import { BILLING_LUA_SCRIPTS, type BillingLuaScriptName } from "./lua-scripts.ts";
import {
  type NormalizedReserve,
  buildReserveBatchArgs,
  buildSingleSyncArgs,
  memberAllocationArgs,
  orgBalanceArgs,
  parseReserveReply,
  parseSingleSyncReply,
  runOrgSyncSettleBatch,
  runRenewHoldBatch,
  validateSyncSettleRequest,
} from "./quota-redis-batch.ts";
import { createRedisSettlementJournal } from "./settlement-journal.ts";
import { SUBSIDY_WINDOW_MS } from "./subsidy-budget.ts";
import * as B from "./types.ts";

export type RedisQuotaGuardOptions = Partial<
  Record<"keyPrefix" | "defaultGwId", string | undefined>
> &
  Partial<Record<"defaultHoldTtlMs" | "connectionTimeoutMs", number | undefined>> & {
    ownsClient?: boolean | undefined;
  };

const RESERVE_BATCH_MAX = 64;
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
  runLua: (
    name: BillingLuaScriptName,
    keys: readonly string[],
    args: readonly (string | number)[],
  ) => Promise<unknown>;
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
  const runLua = async (
    name: BillingLuaScriptName,
    keys: readonly string[],
    args: readonly (string | number)[],
  ): Promise<unknown> => {
    const def = BILLING_LUA_SCRIPTS[name];
    try {
      return await send("EVALSHA", [def.sha1, keys.length, ...keys, ...args]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (!msg.includes("NOSCRIPT")) throw toErr(e, name);
      return send("EVAL", [def.source, keys.length, ...keys, ...args]);
    }
  };
  const luaFlag = async (
    name: BillingLuaScriptName,
    keys: readonly string[],
    args: readonly (string | number)[],
  ) => B.toNum(await runLua(name, keys, args), name) === 1;
  return { send, runLua, luaFlag };
}

type PendingReserve = {
  req: B.ReserveRequest;
  n: NormalizedReserve;
  resolve: (r: B.ReserveResult) => void;
  reject: (e: unknown) => void;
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
  const admitClient =
    typeof redisUrlOrClient === "string"
      ? new RedisClient(redisUrlOrClient, clientOpts)
      : redisUrlOrClient;
  const settleClient =
    typeof redisUrlOrClient === "string"
      ? new RedisClient(redisUrlOrClient, clientOpts)
      : redisUrlOrClient;

  let closed = false;
  const isClosed = () => closed;
  const admitCh = createSocketChannel(admitClient, isClosed);
  const settleCh =
    settleClient === admitClient ? admitCh : createSocketChannel(settleClient, isClosed);

  const actK = `${p}:holds:active_orgs`;
  const epK = `${p}:config:epoch`;
  const orgK = (id: string) => [
    `${p}:quota:org:${id}`,
    `${p}:holds:meta:${id}`,
    `${p}:holds:exp:${id}`,
    actK,
  ];

  const pendingReserves = new Map<
    string,
    { entries: PendingReserve[]; timer: ReturnType<typeof setTimeout> }
  >();

  const flushOrgReserves = (orgId: string, list: PendingReserve[]) => {
    pendingReserves.delete(orgId);
    for (let off = 0; off < list.length; off += RESERVE_BATCH_MAX) {
      const slice = list.slice(off, off + RESERVE_BATCH_MAX);
      const keys = [...orgK(orgId), epK];
      const args = buildReserveBatchArgs(p, orgId, slice);
      admitCh.runLua("RESERVE_BATCH", keys, args).then(
        (raw) => {
          if (!Array.isArray(raw) || raw.length !== slice.length) {
            const err = new B.QuotaUnavailableError("Bad RESERVE_BATCH reply");
            for (const ent of slice) ent.reject(err);
            return;
          }
          for (let i = 0; i < slice.length; i++) {
            try {
              const parsed = parseReserveReply(raw[i], slice[i]!.n);
              slice[i]!.resolve(parsed);
            } catch (e) {
              slice[i]!.reject(e);
            }
          }
        },
        (e) => {
          for (const ent of slice) ent.reject(e);
        },
      );
    }
  };

  const syncBalance = async (s: B.HydratedOrgBalance) => {
    B.assertLuaSafeAtoms(s.exactAvailAtoms, "exactAvailAtoms");
    return settleCh.luaFlag(
      "HYDRATE_IF_NEWER",
      [`${p}:quota:org:${s.organizationId}`, `${p}:holds:meta:${s.organizationId}`],
      [...orgBalanceArgs(s), s.hasPendingCharges ? "1" : "0"],
    );
  };

  return {
    async reserve(req: B.ReserveRequest): Promise<B.ReserveResult> {
      if (closed) throw new B.QuotaUnavailableError("Redis quota client is closed");
      const n = B.normalizeReserveRequest(req, defTtl, defGw, req.nowMs ?? Date.now());
      return new Promise<B.ReserveResult>((resolve, reject) => {
        let group = pendingReserves.get(n.orgId);
        if (!group) {
          const entries: PendingReserve[] = [];
          group = { entries, timer: setTimeout(() => flushOrgReserves(n.orgId, entries), 1) };
          pendingReserves.set(n.orgId, group);
        }
        group.entries.push({ req, n, resolve, reject });
      });
    },
    async keepHold(req) {
      B.assertNoPipe(req.organizationId, "organizationId");
      B.assertNoPipe(req.requestId, "requestId");
      B.assertNonNegAtoms(req.holdAtoms, "holdAtoms");
      return settleCh.luaFlag("KEEP_HOLD", orgK(req.organizationId), [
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
      const spendLimit = topUpOpts?.spendLimitAtoms ?? null;
      if (spendLimit !== null) B.assertNonNegAtoms(spendLimit, "spendLimitAtoms");
      const reply = await settleCh.runLua(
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
      const reply = await settleCh.runLua(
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
    renewHold: (orgId, reqId, ttlMs = defTtl) => {
      return settleCh.luaFlag(
        "RENEW_HOLD",
        [`${p}:holds:meta:${orgId}`, `${p}:holds:exp:${orgId}`],
        [reqId, `${Math.trunc(ttlMs)}`],
      );
    },
    renewHoldBatch: (items) => runRenewHoldBatch(settleCh.runLua, p, items, defTtl),
    releaseHold: (orgId, reqId) => {
      return settleCh.luaFlag("RELEASE_HOLD", orgK(orgId), [p, orgId, reqId]);
    },
    syncSettle: async (req) => {
      validateSyncSettleRequest(req);
      const raw = await settleCh.runLua(
        "SYNC_SETTLE",
        orgK(req.organizationId),
        buildSingleSyncArgs(p, req),
      );
      return parseSingleSyncReply(raw, Boolean(req.memberAllocation));
    },
    async syncSettleBatch(reqs) {
      if (!reqs.length) return [];
      const byOrg = new Map<string, { idx: number; req: B.SyncSettleRequest }[]>();
      for (let i = 0; i < reqs.length; i++) {
        const req = reqs[i]!;
        validateSyncSettleRequest(req);
        let list = byOrg.get(req.organizationId);
        if (!list) {
          list = [];
          byOrg.set(req.organizationId, list);
        }
        list.push({ idx: i, req });
      }
      let firstError: unknown = null;
      let hasError = false;
      const settled = await Promise.allSettled(
        [...byOrg.entries()].map(([orgId, entries]) =>
          runOrgSyncSettleBatch(settleCh.runLua, p, orgK, orgId, entries),
        ),
      );
      const results = Array.from<B.SyncSettleResult>({ length: reqs.length });
      for (const s of settled) {
        if (s.status === "rejected") {
          if (!hasError) {
            firstError = s.reason;
            hasError = true;
          }
        } else {
          for (const [idx, val] of s.value) results[idx] = val;
        }
      }
      if (hasError) throw firstError;
      return results;
    },
    syncBalance,
    hydrateOrg: syncBalance,
    hydrateKey: (s: B.HydratedKeySpend, win?: ApiKeySpendWindow) => {
      B.assertKeySpend(s);
      return settleCh.luaFlag(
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
    hydrateMemberAllocation: (s: B.HydratedMemberAllocation) => {
      B.assertMemberAllocation(s);
      return settleCh.luaFlag(
        "HYDRATE_MEMBER_IF_NEWER",
        [
          `${p}:quota:member:${s.organizationId}:${s.userId}`,
          `${p}:holds:meta:${s.organizationId}`,
        ],
        [...memberAllocationArgs(s), s.userId],
      );
    },
    syncMemberAllocation: (s: B.HydratedMemberAllocation) => {
      B.assertMemberAllocation(s);
      return settleCh.luaFlag(
        "SYNC_MEMBER_ALLOCATION",
        [
          `${p}:quota:member:${s.organizationId}:${s.userId}`,
          `${p}:holds:meta:${s.organizationId}`,
        ],
        [...memberAllocationArgs(s), s.userId],
      );
    },
    heartbeat: async (gwId, ttlSec = B.DEFAULT_GATEWAY_HEARTBEAT_TTL_SEC) => {
      B.assertNoPipe(gwId, "gwId");
      await settleCh.send("SET", [
        `${p}:gw:alive:${gwId}`,
        "1",
        "EX",
        Math.max(1, Math.trunc(ttlSec)),
      ]);
    },
    async sweepOrphanHolds(sweepOpts) {
      const raw = await settleCh.send("SMEMBERS", [actK]);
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
            const reply = await settleCh.runLua("SWEEP_EXPIRED", orgK(id), [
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
    settlementJournal: createRedisSettlementJournal(settleCh.send, settleCh.runLua, p),
    applySubsidy: async (req) => {
      B.assertNonNegAtoms(req.amountAtoms, "amountAtoms");
      const key = `${p}:subsidy:${req.budgetKey}`;
      const granted = await settleCh.runLua(
        "APPLY_SUBSIDY",
        [key, `${key}:amounts`],
        [
          req.mode,
          req.id,
          `${req.amountAtoms}`,
          `${req.maxPerRequestAtoms}`,
          `${req.maxPerHourAtoms}`,
          `${Math.trunc(req.nowMs)}`,
          `${SUBSIDY_WINDOW_MS}`,
        ],
      );
      return B.toBigInt(String(granted), "granted");
    },
    publishConfigEpoch: async () => {
      const ep = B.toNum(await settleCh.send("INCR", [epK]), "ep");
      await settleCh.send("PUBLISH", [`${p}:config:invalidate`, `${ep}`]).catch(() => undefined);
      return ep;
    },
    getConfigEpoch: async () => {
      const r = await admitCh.send("GET", [epK]);
      return r === null || r === undefined ? 0 : B.toNum(r, "ep");
    },
    revokeKeyTombstone: async (h, ttlSec) => {
      await settleCh.send(
        "SET",
        ttlSec !== undefined && ttlSec > 0
          ? [`${p}:key:revoked:${h}`, "1", "EX", Math.trunc(ttlSec)]
          : [`${p}:key:revoked:${h}`, "1"],
      );
    },
    clearKeyTombstone: async (h) => {
      await settleCh.send("DEL", [`${p}:key:revoked:${h}`]);
    },
    async countRequest({ organizationId, apiKeyId, orgRpmLimit, rpmLimit }) {
      const limits = [orgRpmLimit ?? 0, rpmLimit ?? 0].map((limit) => Math.trunc(limit));
      if (limits.every((limit) => limit <= 0)) return { allowed: true };
      const args = [p, organizationId, apiKeyId, ...limits.map(String)];
      const reply = await admitCh.runLua("COUNT_REQUEST", [], args);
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
      B.toNum(await admitCh.send("EXISTS", [`${p}:key:revoked:${h}`]), "rv") === 1,
    async inspectOrgState(orgId) {
      const [h, cnt] = await Promise.all([
        settleCh.send("HGETALL", [`${p}:quota:org:${orgId}`]),
        settleCh.send("HLEN", [`${p}:holds:meta:${orgId}`]),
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
      const f = asMap(await settleCh.send("HGETALL", [`${p}:quota:key:${apiKeyId}:${windowKey}`]));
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
      const f = asMap(await settleCh.send("HGETALL", [`${p}:quota:member:${orgId}:${userId}`]));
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
      const r = await settleCh.send("SMEMBERS", [actK]);
      return Array.isArray(r) ? r.map(String).sort() : [];
    },
    ping: async () =>
      admitCh
        .send("PING", [])
        .then((r) => r === "PONG")
        .catch(() => false),
    close: async () => {
      closed = true;
      for (const { timer, entries } of pendingReserves.values()) {
        clearTimeout(timer);
        for (const entry of entries)
          entry.reject(new B.QuotaUnavailableError("Redis quota client is closed"));
      }
      pendingReserves.clear();
      if (owns) {
        admitClient.close();
        if (settleClient !== admitClient) settleClient.close();
      }
    },
  };
}
