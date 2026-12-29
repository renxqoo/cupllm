import type { BillingLuaScriptName } from "./lua-scripts.ts";
import { parseRateLimitPayload } from "./rate-limit-math.ts";
import * as B from "./types.ts";

export type NormalizedReserve = ReturnType<typeof B.normalizeReserveRequest>;

export type LuaRunner = (
  name: BillingLuaScriptName,
  keys: readonly string[],
  args: readonly (string | number)[],
) => Promise<unknown>;

type OrgKeysFn = (orgId: string) => readonly string[];

export function orgBalanceArgs(b: B.HydratedOrgBalance): string[] {
  return [
    `${b.exactAvailAtoms}`,
    `${b.balanceVersion}`,
    `${B.assertNonNegFiniteMs(b.hydratedAsOfMs, "hydratedAsOfMs")}`,
    b.frozenDebt ? "1" : "0",
    `${B.assertNonNegFiniteMs(b.nextExpiryMs, "nextExpiryMs")}`,
  ];
}

export function memberAllocationArgs(m: B.HydratedMemberAllocation): string[] {
  return [
    `${m.allocatedAtoms}`,
    `${m.spentAtoms}`,
    `${m.allocationVersion}`,
    `${B.assertNonNegFiniteMs(m.expiresAtMs, "expiresAtMs")}`,
    m.revoked ? "1" : "0",
  ];
}

export function parseReserveReply(reply: unknown, n: NormalizedReserve): B.ReserveResult {
  if (!Array.isArray(reply) || reply.length < 4) {
    throw new B.QuotaUnavailableError("Invalid reservation result");
  }
  const [st, det] = [String(reply[0]), String(reply[1] ?? "")];
  const [nowMs, configEpoch] = [B.toNum(reply[2], "nowMs"), B.toNum(reply[3], "ep")];
  if (st === "OK") {
    const lease = n.toLease(
      det || null,
      nowMs,
      configEpoch,
      B.toBigInt(reply[4], "balanceVersion"),
      B.toBigInt(reply[6], "overdraftAtoms"),
    );
    const rateLimit = parseRateLimitPayload(reply[5], false);
    return rateLimit
      ? { status: "OK", nowMs, configEpoch, lease, rateLimit }
      : { status: "OK", nowMs, configEpoch, lease };
  }
  if (st === "CACHE_MISS" || st === "STALE_EXPIRY") return { status: st, nowMs, configEpoch };
  if (st === "KEY_CACHE_MISS") return { status: st, windowKey: det, nowMs, configEpoch };
  if (st === "MEMBER_CACHE_MISS") return { status: st, memberUserId: det, nowMs, configEpoch };
  const rateLimit = parseRateLimitPayload(reply[5], true);
  return rateLimit
    ? { status: "REJECT", reason: det as B.ReserveRejectReason, nowMs, configEpoch, rateLimit }
    : { status: "REJECT", reason: det as B.ReserveRejectReason, nowMs, configEpoch };
}

function parseSingleSyncReply(raw: unknown, hasMember: boolean): B.SyncSettleResult {
  const a = Array.isArray(raw) ? raw : [];
  const base: B.SyncSettleResult = {
    released: B.toNum(a[0] ?? 0, "r") === 1,
    orgUpdated: B.toNum(a[1] ?? 0, "o") === 1,
    keyUpdated: B.toNum(a[2] ?? 0, "k") === 1,
  };
  if (hasMember) base.memberUpdated = B.toNum(a[3] ?? 0, "m") === 1;
  return base;
}

function buildSingleSyncArgs(prefix: string, req: B.SyncSettleRequest): string[] {
  const ks = req.keySpend ?? null;
  const ma = req.memberAllocation ?? null;
  const ka = ks
    ? [
        ks.apiKeyId,
        ks.windowKey,
        `${ks.spentAtoms}`,
        `${ks.spendVersion}`,
        `${B.resolveWindowExpireSec(ks.windowKey, req.keySpendWindow)}`,
      ]
    : ["", "", "0", "-1", "0"];
  const mArgs = ma ? [ma.userId, ...memberAllocationArgs(ma)] : ["", "0", "0", "-1", "0", "0"];
  const atokArg = req.actualTokens !== undefined ? `${req.actualTokens}` : "-1";
  return [
    prefix,
    req.organizationId,
    req.requestId,
    ...orgBalanceArgs(req.orgBalance),
    ...ka,
    ...mArgs,
    atokArg,
  ];
}

function isNewerOrg(a: B.HydratedOrgBalance, b: B.HydratedOrgBalance): boolean {
  return (
    a.balanceVersion > b.balanceVersion ||
    (a.balanceVersion === b.balanceVersion &&
      Math.trunc(a.hydratedAsOfMs) > Math.trunc(b.hydratedAsOfMs))
  );
}

function isNewerMember(a: B.HydratedMemberAllocation, b: B.HydratedMemberAllocation): boolean {
  return (
    a.allocationVersion > b.allocationVersion ||
    (a.allocationVersion === b.allocationVersion && a.revoked && !b.revoked)
  );
}

export type SyncSettleEntry = { readonly idx: number; readonly req: B.SyncSettleRequest };

type PreparedOrgSyncSettle = {
  readonly keyIndex: Map<string, number>;
  readonly memIndex: Map<string, number>;
};

function appendOrgSyncSettleArgs(
  args: string[],
  entries: readonly SyncSettleEntry[],
): PreparedOrgSyncSettle {
  let bestOrg = entries[0]!.req.orgBalance;
  const bestKeys = new Map<string, { ks: B.HydratedKeySpend; expSec: number }>();
  const bestMembers = new Map<string, B.HydratedMemberAllocation>();

  for (const { req } of entries) {
    if (isNewerOrg(req.orgBalance, bestOrg)) bestOrg = req.orgBalance;
    if (req.keySpend) {
      const kk = `${req.keySpend.apiKeyId}\0${req.keySpend.windowKey}`;
      const expSec = B.resolveWindowExpireSec(req.keySpend.windowKey, req.keySpendWindow);
      const cur = bestKeys.get(kk);
      if (!cur || req.keySpend.spendVersion > cur.ks.spendVersion) {
        bestKeys.set(kk, { ks: req.keySpend, expSec });
      }
    }
    if (req.memberAllocation) {
      const uid = req.memberAllocation.userId;
      const cur = bestMembers.get(uid);
      if (!cur || isNewerMember(req.memberAllocation, cur)) {
        bestMembers.set(uid, req.memberAllocation);
      }
    }
  }

  const keyList = [...bestKeys.entries()];
  const keyIndex = new Map(keyList.map(([k], i) => [k, i]));
  const memList = [...bestMembers.entries()];
  const memIndex = new Map(memList.map(([u], i) => [u, i]));

  args.push(...orgBalanceArgs(bestOrg), `${entries.length}`);
  for (let i = 0; i < entries.length; i++) {
    args.push(entries[i]!.req.requestId);
  }
  for (let i = 0; i < entries.length; i++) {
    const atok = entries[i]!.req.actualTokens;
    args.push(atok === undefined ? "-1" : `${atok}`);
  }
  args.push(`${keyList.length}`);
  for (const [, { ks, expSec }] of keyList) {
    args.push(ks.apiKeyId, ks.windowKey, `${ks.spentAtoms}`, `${ks.spendVersion}`, `${expSec}`);
  }
  args.push(`${memList.length}`);
  for (const [, ma] of memList) {
    args.push(ma.userId, ...memberAllocationArgs(ma));
  }

  return { keyIndex, memIndex };
}

function parseOrgSyncSettleReply(
  entries: readonly SyncSettleEntry[],
  keyIndex: ReadonlyMap<string, number>,
  memIndex: ReadonlyMap<string, number>,
  reply: readonly unknown[],
  out: Map<number, B.SyncSettleResult>,
): void {
  const curOrgVer = B.toBigInt(reply[0] ?? "-1", "pov");
  const orgState: B.OrgSyncState = {
    ver: curOrgVer,
    asOf: B.toNum(reply[1] ?? "-1", "poa"),
    avail:
      curOrgVer >= 0n && reply[7] !== undefined && String(reply[7]) !== ""
        ? B.toBigInt(reply[7], "pav")
        : null,
    frozen: curOrgVer >= 0n && reply[8] !== undefined ? String(reply[8]) === "1" : false,
    nextExp:
      curOrgVer >= 0n && reply[9] !== undefined && String(reply[9]) !== ""
        ? B.toNum(reply[9], "pnexp")
        : 0,
  };
  const relFlags = Array.isArray(reply[2]) ? reply[2] : [];
  const prevKeyVers = (Array.isArray(reply[3]) ? reply[3] : []).map((v) => B.toBigInt(v, "pkv"));
  const prevMemVers = (Array.isArray(reply[4]) ? reply[4] : []).map((v) => B.toBigInt(v, "pmv"));
  const prevMemRevs = (Array.isArray(reply[5]) ? reply[5] : []).map((v) => B.toNum(v, "pmr") === 1);
  const orgApplied = reply.length >= 7 ? B.toNum(reply[6] ?? 0, "ou") === 1 : true;

  for (let i = 0; i < entries.length; i++) {
    const { idx, req } = entries[i]!;
    const orgUpdated = B.stepOrgSyncUpdated(orgState, req.orgBalance, orgApplied);

    let keyUpdated = false;
    if (req.keySpend) {
      const ki = keyIndex.get(`${req.keySpend.apiKeyId}\0${req.keySpend.windowKey}`)!;
      const prevKv = prevKeyVers[ki] ?? -1n;
      if (prevKv < 0n || req.keySpend.spendVersion > prevKv) {
        keyUpdated = true;
        prevKeyVers[ki] = req.keySpend.spendVersion;
      }
    }

    const res: B.SyncSettleResult = {
      released: B.toNum(relFlags[i] ?? 0, "rel") === 1,
      orgUpdated,
      keyUpdated,
    };
    if (req.memberAllocation) {
      const mi = memIndex.get(req.memberAllocation.userId)!;
      const prevMv = prevMemVers[mi] ?? -1n;
      const prevMr = prevMemRevs[mi] ?? false;
      const memberUpdated =
        prevMv < 0n ||
        req.memberAllocation.allocationVersion > prevMv ||
        (req.memberAllocation.allocationVersion === prevMv &&
          req.memberAllocation.revoked &&
          !prevMr);
      if (memberUpdated) {
        prevMemVers[mi] = req.memberAllocation.allocationVersion;
        prevMemRevs[mi] = req.memberAllocation.revoked;
      }
      res.memberUpdated = memberUpdated;
    }
    out.set(idx, res);
  }
}

export async function runMultiOrgSyncSettleBatch(
  runLua: LuaRunner,
  prefix: string,
  orgKeys: OrgKeysFn,
  activeOrgsKey: string,
  byOrg: ReadonlyMap<string, readonly SyncSettleEntry[]>,
): Promise<Map<number, B.SyncSettleResult>> {
  const out = new Map<number, B.SyncSettleResult>();
  if (byOrg.size === 1) {
    const [orgId, entries] = byOrg.entries().next().value!;
    if (entries.length === 1) {
      const only = entries[0]!;
      const raw = await runLua(
        "SYNC_SETTLE",
        orgKeys(orgId),
        buildSingleSyncArgs(prefix, only.req),
      );
      out.set(only.idx, parseSingleSyncReply(raw, Boolean(only.req.memberAllocation)));
      return out;
    }
    const args: string[] = [prefix, orgId];
    const { keyIndex, memIndex } = appendOrgSyncSettleArgs(args, entries);
    const reply = await runLua("SYNC_SETTLE_BATCH", orgKeys(orgId), args);
    if (!Array.isArray(reply) || reply.length < 6) {
      throw new B.QuotaUnavailableError("Bad SYNC_SETTLE_BATCH reply");
    }
    parseOrgSyncSettleReply(entries, keyIndex, memIndex, reply, out);
    return out;
  }

  const args: string[] = [prefix, `${byOrg.size}`];
  const orgMeta: {
    readonly entries: readonly SyncSettleEntry[];
    readonly keyIndex: Map<string, number>;
    readonly memIndex: Map<string, number>;
  }[] = [];
  for (const [orgId, entries] of byOrg) {
    args.push(orgId);
    const { keyIndex, memIndex } = appendOrgSyncSettleArgs(args, entries);
    orgMeta.push({ entries, keyIndex, memIndex });
  }
  const reply = await runLua("SYNC_SETTLE_MULTI", [activeOrgsKey], args);
  if (!Array.isArray(reply) || reply.length !== orgMeta.length) {
    throw new B.QuotaUnavailableError("Bad SYNC_SETTLE_MULTI reply");
  }
  for (let i = 0; i < orgMeta.length; i++) {
    const sub = reply[i];
    if (!Array.isArray(sub) || sub.length < 6) {
      throw new B.QuotaUnavailableError("Bad SYNC_SETTLE_MULTI org reply");
    }
    const meta = orgMeta[i]!;
    parseOrgSyncSettleReply(meta.entries, meta.keyIndex, meta.memIndex, sub, out);
  }
  return out;
}

export async function runRenewHoldBatch(
  runLua: LuaRunner,
  prefix: string,
  items: readonly B.RenewHoldItem[],
  defTtl: number,
): Promise<boolean[]> {
  if (!items.length) return [];
  const byOrg = new Map<string, { idx: number; reqId: string; ttlMs: number }[]>();
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    B.assertNoPipe(it.orgId, "orgId");
    B.assertNoPipe(it.requestId, "requestId");
    const ttlMs = B.assertPositiveTtlMs(it.ttlMs ?? defTtl, "ttlMs");
    let list = byOrg.get(it.orgId);
    if (!list) {
      list = [];
      byOrg.set(it.orgId, list);
    }
    list.push({ idx: i, reqId: it.requestId, ttlMs });
  }
  const results = Array.from<boolean>({ length: items.length }).fill(false);
  const tasks: Promise<void>[] = [];
  for (const [orgId, list] of byOrg) {
    const keys = [`${prefix}:holds:meta:${orgId}`, `${prefix}:holds:exp:${orgId}`];
    for (let off = 0; off < list.length; off += 512) {
      const slice = list.slice(off, off + 512);
      const args: string[] = [];
      for (const entry of slice) {
        args.push(entry.reqId, `${entry.ttlMs}`);
      }
      tasks.push(
        runLua("RENEW_HOLD_BATCH", keys, args).then((raw) => {
          const arr = Array.isArray(raw) ? raw : [];
          for (let j = 0; j < slice.length; j++) {
            results[slice[j]!.idx] = B.toNum(arr[j] ?? 0, "rn") === 1;
          }
        }),
      );
    }
  }
  await Promise.all(tasks);
  return results;
}

function pushReserveItemArgs(
  args: string[],
  prefix: string,
  req: B.ReserveRequest,
  n: NormalizedReserve,
): void {
  args.push(
    n.requestId,
    n.apiKeyId,
    n.gwId,
    `${n.maxEst}`,
    `${n.minBal}`,
    `${n.ttlMs}`,
    `${n.orgMaxConc}`,
    `${n.keyMaxConc}`,
    `${n.rpmLimit}`,
    `${n.tpmLimit}`,
    `${n.estTokens}`,
    `${n.spendLimit ?? -1n}`,
    n.explicitWindowKey ? n.windowKey : "",
    `${n.explicitWindowKey ? n.winExpSec : 0}`,
    n.spendWindow ?? "",
    n.memberUserId,
    req.keyHash ? `${prefix}:key:revoked:${req.keyHash}` : "",
    n.modelId,
    `${n.orgRpmLimit}`,
    `${n.orgTpmLimit}`,
    `${n.orgModelMaxConc}`,
    `${n.orgModelRpmLimit}`,
    `${n.orgModelTpmLimit}`,
    `${n.keyModelMaxConc}`,
    `${n.keyModelRpmLimit}`,
    `${n.keyModelTpmLimit}`,
    `${n.overdraft}`,
    `${n.overdraftLimit}`,
  );
}

export function buildReserveBatchArgs(
  prefix: string,
  orgId: string,
  items: readonly { req: B.ReserveRequest; n: NormalizedReserve }[],
): string[] {
  const args: string[] = [prefix, orgId, `${items.length}`];
  for (const { req, n } of items) pushReserveItemArgs(args, prefix, req, n);
  return args;
}

export function buildReserveMultiArgs<T extends { req: B.ReserveRequest; n: NormalizedReserve }>(
  prefix: string,
  byOrg: ReadonlyMap<string, readonly T[]>,
): { readonly ordered: T[]; readonly args: string[] } {
  const ordered: T[] = [];
  const args: string[] = [prefix, `${byOrg.size}`];
  for (const [orgId, items] of byOrg) {
    args.push(orgId, `${items.length}`);
    for (let i = 0; i < items.length; i++) {
      const entry = items[i]!;
      ordered.push(entry);
      pushReserveItemArgs(args, prefix, entry.req, entry.n);
    }
  }
  return { ordered, args };
}
