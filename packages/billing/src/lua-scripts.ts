import {
  composeLua,
  LUA_CHUNKS,
  LUA_DECR,
  LUA_HYDRATE_TOTALS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_RELEASE_SINGLE,
  LUA_SWEEP,
  LUA_TIME_FMT,
  LUA_UPD_KEY,
  LUA_UPD_MEMBER,
  LUA_UPD_ORG,
  RENEW_HOLD_BATCH_SCRIPT,
  RESERVE_BATCH_SCRIPT,
  RESERVE_MULTI_SCRIPT,
  SYNC_SETTLE_BATCH_SCRIPT,
  SYNC_SETTLE_MULTI_SCRIPT,
} from "./lua-scripts-batch.ts";
import { LUA_RL_HELPERS } from "./rate-limit-math.ts";

const TOP_UP_HOLD_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_META,
  `local ok, hmk = KEYS[1], KEYS[2]
local p, oid, rid, delta, mbal, ksl = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[6])
local f = redis.call('HMGET', ok, 'avail_atoms', 'reserved_atoms', 'frozen_debt', 'next_expiry_ms', 'recheck')
if f[1] == false or f[5] == '1' then return {'REJECT', 'ORG_UNHYDRATED'} end
local m = redis.call('HGET', hmk, rid)
if not m then return {'REJECT', 'HOLD_NOT_FOUND'} end
local a, k, w, gw, ts, mu, kc, mid, omc, kmc, tb, test, tmask, weight, gap = parse_meta(m)
if not a or weight == '0' then return {'REJECT', 'HOLD_NOT_FOUND'} end
local cur = tonumber(a) or 0
local now = now_ms()
local av, res, frz, nexp = tonumber(f[1] or '0'), tonumber(f[2] or '0'), tonumber(f[3] or '0'), tonumber(f[4] or '0')
if frz == 1 then return {'REJECT', 'FROZEN_DEBT'} end
if nexp > 0 and now >= nexp then return {'REJECT', 'STALE_EXPIRY'} end
if (av - res) < (mbal > delta and mbal or delta) then return {'REJECT', 'INSUFFICIENT_BALANCE'} end
local kqk = ''
if k ~= '' and w ~= '' then
  kqk = p .. ':quota:key:' .. k .. ':' .. w
  local kf = redis.call('HMGET', kqk, 'spent_atoms', 'reserved_atoms')
  if kf[1] == false then return {'REJECT', 'KEY_UNHYDRATED'} end
  if ksl >= 0 and tonumber(kf[1] or '0') + tonumber(kf[2] or '0') + delta > ksl then return {'REJECT', 'KEY_SPEND_LIMIT_EXCEEDED'} end
elseif ksl >= 0 then
  return {'REJECT', 'KEY_UNHYDRATED'}
end
local mqk = ''
if mu ~= '' then
  mqk = p .. ':quota:member:' .. oid .. ':' .. mu
  local mf = redis.call('HMGET', mqk, 'allocated_atoms', 'spent_atoms', 'reserved_atoms', 'expires_at_ms', 'revoked')
  if mf[1] == false then return {'REJECT', 'MEMBER_UNHYDRATED'} end
  local mal, msp, mres, mexp, mrev = tonumber(mf[1] or '0'), tonumber(mf[2] or '0'), tonumber(mf[3] or '0'), tonumber(mf[4] or '0'), tonumber(mf[5] or '0')
  if mrev == 1 or (mexp > 0 and now >= mexp) or (mal - msp - mres) < delta then return {'REJECT', 'MEMBER_ALLOCATION_EXCEEDED'} end
end
if delta <= 0 then return {'OK', fmt(cur)} end
local nh = cur + delta
redis.call('HSET', hmk, rid, join_meta(fmt(nh), k, w, gw, ts, mu, kc, mid, omc, kmc, tb, test, tmask, weight, gap))
redis.call('HINCRBY', ok, 'reserved_atoms', fmt(delta))
if kqk ~= '' then redis.call('HINCRBY', kqk, 'reserved_atoms', fmt(delta)) end
if mqk ~= '' then redis.call('HINCRBY', mqk, 'reserved_atoms', fmt(delta)) end
return {'OK', fmt(nh)}`,
);

const SHRINK_HOLD_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_DECR,
  LUA_META,
  `local ok, hmk = KEYS[1], KEYS[2]
local p, oid, rid, target = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
local m = redis.call('HGET', hmk, rid)
local a, k, w, gw, ts, mu, kc, mid, omc, kmc, tb, test, tmask, weight, gap = parse_meta(m)
if not a or weight == '0' then return {} end
local cur, over = tonumber(a) or 0, tonumber(gap) or 0
local covered = cur + over
if target >= covered then return {fmt(cur), fmt(over)} end
local held = math.min(cur, target)
local left = target - held
redis.call('HSET', hmk, rid, join_meta(fmt(held), k, w, gw, ts, mu, kc, mid, omc, kmc, tb, test, tmask, weight, fmt(left)))
decr_h(ok, 'reserved_atoms', cur - held)
decr_h(ok, 'overdraft_atoms', over - left)
if k ~= '' and w ~= '' then decr_h(p .. ':quota:key:' .. k .. ':' .. w, 'reserved_atoms', covered - target) end
if mu ~= '' then decr_h(p .. ':quota:member:' .. oid .. ':' .. mu, 'reserved_atoms', covered - target) end
return {fmt(held), fmt(left)}`,
);

const CHECKPOINT_BATCH_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_META,
  `local prefix, expiry, results = ARGV[1], now_ms() + tonumber(ARGV[2]), {}
for i = 3, #ARGV, 4 do
  local org, rid, owner, raw = ARGV[i], ARGV[i+1], ARGV[i+2], ARGV[i+3]
  local previous = redis.call('HGET', KEYS[1], rid)
  local writable = not previous
  if previous then
    if string.sub(previous, 1, 11) == '{"stream":"' then
      local s = string.match(previous, '^{"stream":"([^"\\\\]+)",')
      if s ~= nil then
        writable = s == owner
      else
        local ok, entry = pcall(cjson.decode, previous)
        writable = ok and type(entry) == 'table' and entry.stream == owner
      end
    elseif string.find(previous, '"stream"', 1, true) then
      local ok, entry = pcall(cjson.decode, previous)
      writable = ok and type(entry) == 'table' and entry.stream == owner
    else
      writable = false
    end
  end
  local hmk = prefix .. ':holds:meta:' .. org
  local a, k, w, gw, ts, mu, kc, mid, omc, kmc, tb, est, mask, weight, gap = parse_meta(redis.call('HGET', hmk, rid))
  if writable and a and weight ~= '0' then
    if gw ~= '' then
      redis.call('HSET', hmk, rid, join_meta(a, k, w, '', ts, mu, kc, mid, omc, kmc, tb, est, mask, weight, gap))
    end
    redis.call('ZADD', prefix .. ':holds:exp:' .. org, 'GT', expiry, rid)
    redis.call('HSET', KEYS[1], rid, raw)
    results[#results+1] = 1
  else
    results[#results+1] = 0
  end
end
return results`,
);

const RECORD_FINAL_BATCH_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_META,
  LUA_RELEASE_SINGLE,
  `local pk = KEYS[1]
local p, aok, ttl, skip_pending = ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4] == '1'
local now = now_ms()
for i = 5, #ARGV, 5 do
  local oid, rid, raw, amt, atok = ARGV[i], ARGV[i + 1], ARGV[i + 2], tonumber(ARGV[i + 3]) or 0, tonumber(ARGV[i + 4]) or 0
  if not skip_pending then redis.call('HSET', pk, rid, raw) end
  local ok, hmk, hek = p .. ':quota:org:' .. oid, p .. ':holds:meta:' .. oid, p .. ':holds:exp:' .. oid
  local m = redis.call('HGET', hmk, rid)
  if m then
    local a, mk, mw, _, _, mmu, _, _, _, _, _, _, _, weight = parse_meta(m)
    if a and weight ~= '0' and redis.call('HDEL', hmk, rid) == 1 then
      rel_meta(p, ok, oid, m, atok)
      if amt > 0 then
        local org_exists = redis.call('HEXISTS', ok, 'balance_version') == 1
        local kqk = (mk ~= '' and mw ~= '') and (p .. ':quota:key:' .. mk .. ':' .. mw) or ''
        local key_exists = kqk ~= '' and redis.call('EXISTS', kqk) == 1
        local mqk = mmu ~= '' and (p .. ':quota:member:' .. oid .. ':' .. mmu) or ''
        local mem_exists = mqk ~= '' and redis.call('EXISTS', mqk) == 1
        redis.call('HSET', hmk, rid, join_meta(fmt(amt), mk, mw, '', fmt(now), mmu, '0', '', '0', '0', '', '0', '0', '0', '0'))
        redis.call('ZADD', hek, 'GT', now + ttl, rid)
        redis.call('SADD', aok, oid)
        if org_exists then redis.call('HINCRBY', ok, 'reserved_atoms', fmt(amt)) end
        if key_exists then redis.call('HINCRBY', kqk, 'reserved_atoms', fmt(amt)) end
        if mem_exists then redis.call('HINCRBY', mqk, 'reserved_atoms', fmt(amt)) end
      else
        redis.call('ZREM', hek, rid)
        if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, oid) end
      end
    elseif a and weight == '0' then
      redis.call('ZADD', hek, 'GT', now + ttl, rid)
    end
  end
end
return 1`,
);

const CLAIM_SETTLEMENTS_SCRIPT = `
local results = {}
for i = 1, #ARGV, 3 do
  local id, current, sealed = ARGV[i], ARGV[i+1], ARGV[i+2]
  if redis.call('HGET', KEYS[1], id) == current then
    if sealed ~= current then redis.call('HSET', KEYS[1], id, sealed) end
    results[#results+1] = 1
  else
    results[#results+1] = 0
  end
end
return results`;

const RELEASE_HOLD_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_META,
  LUA_RELEASE_SINGLE,
  `local ok, hmk, hek, aok = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local m, rel = redis.call('HGET', hmk, ARGV[3]), 0; redis.call('ZREM', hek, ARGV[3])
if m and redis.call('HDEL', hmk, ARGV[3]) == 1 then rel_meta(ARGV[1], ok, ARGV[2], m, 0); rel = 1 end
if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, ARGV[2]) end
return rel`,
);

const KEEP_HOLD_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_META,
  LUA_RELEASE_SINGLE,
  `local ok, hmk, hek, aok = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local p, oid, rid, amt = ARGV[1], ARGV[2], ARGV[3], tonumber(ARGV[4])
local ttl, atok, k, w, mu = tonumber(ARGV[5]), tonumber(ARGV[6]), ARGV[7], ARGV[8], ARGV[9]
local m = redis.call('HGET', hmk, rid)
if m and redis.call('HDEL', hmk, rid) == 1 then rel_meta(p, ok, oid, m, atok) end
local org_exists = redis.call('HEXISTS', ok, 'balance_version') == 1
if amt <= 0 and not org_exists then
  redis.call('ZREM', hek, rid)
  if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, oid) end
  return 0
end
local now = now_ms()
local kqk = (k ~= '' and w ~= '') and (p .. ':quota:key:' .. k .. ':' .. w) or ''
local key_exists = kqk ~= '' and redis.call('EXISTS', kqk) == 1
local mqk = mu ~= '' and (p .. ':quota:member:' .. oid .. ':' .. mu) or ''
local mem_exists = mqk ~= '' and redis.call('EXISTS', mqk) == 1
redis.call('HSET', hmk, rid, join_meta(fmt(amt), k, w, '', fmt(now), mu, '0', '', '0', '0', '', '0', '0', '0', '0'))
redis.call('ZADD', hek, now + ttl, rid)
redis.call('SADD', aok, oid)
if amt > 0 then
  if org_exists then redis.call('HINCRBY', ok, 'reserved_atoms', fmt(amt)) end
  if key_exists then redis.call('HINCRBY', kqk, 'reserved_atoms', fmt(amt)) end
  if mem_exists then redis.call('HINCRBY', mqk, 'reserved_atoms', fmt(amt)) end
end
return 1`,
);

const SYNC_SETTLE_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_META,
  LUA_RELEASE_SINGLE,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_ORG,
  LUA_UPD_KEY,
  LUA_UPD_MEMBER,
  `local ok, hmk, hek, aok = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local p, oid, rid = ARGV[1], ARGV[2], ARGV[3]
local rel, mkid, mwk, mmu = 0, '', '', ''
local atok = tonumber(ARGV[20] or '-1')
if rid ~= '' then
  local m = redis.call('HGET', hmk, rid); redis.call('ZREM', hek, rid)
  if m and redis.call('HDEL', hmk, rid) == 1 then mkid, mwk, mmu = rel_meta(p, ok, oid, m, atok); rel = 1 end
  if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, oid) end
end
local ou = upd_org(ok, ARGV[4], tonumber(ARGV[5]), tonumber(ARGV[6]), ARGV[7], ARGV[8], hmk, '1')
local ku, uk, uw, kver = 0, (ARGV[9] ~= '' and ARGV[9] or mkid), (ARGV[10] ~= '' and ARGV[10] or mwk), tonumber(ARGV[12])
if uk ~= '' and uw ~= '' and kver >= 0 then ku = upd_key(p .. ':quota:key:' .. uk .. ':' .. uw, ARGV[11], kver, tonumber(ARGV[13]), hmk, uk, uw) end
local mu_upd, umu, mver = 0, ((ARGV[14] and ARGV[14] ~= '') and ARGV[14] or mmu), tonumber(ARGV[17] or '-1')
if umu ~= '' and mver >= 0 then mu_upd = upd_member(p .. ':quota:member:' .. oid .. ':' .. umu, ARGV[15], ARGV[16], mver, ARGV[18], ARGV[19], hmk, umu) end
return {rel, ou, ku, mu_upd}`,
);

const HYDRATE_IF_NEWER_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_META,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_ORG,
  `return (upd_org(KEYS[1], ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), ARGV[4], ARGV[5], KEYS[2], ARGV[6]))`,
);

const HYDRATE_KEY_IF_NEWER_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_META,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_KEY,
  `return (upd_key(KEYS[1], ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), KEYS[2], ARGV[4], ARGV[5]))`,
);

const HYDRATE_MEMBER_IF_NEWER_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_META,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_MEMBER,
  `return (upd_member(KEYS[1], ARGV[1], ARGV[2], tonumber(ARGV[3]), ARGV[4], ARGV[5], KEYS[2], ARGV[6]))`,
);

const SWEEP_EXPIRED_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_CHUNKS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_SWEEP,
  `local ok, hmk, hek, aok = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local p, oid, grace = ARGV[1], ARGV[2], tonumber(ARGV[3] or '15000')
local cur = ARGV[4] or '0'
local lim = tonumber(ARGV[5] or '256')
if lim < 1 then lim = 256 end
local now, pend = now_ms(), p .. ':settlements:pending'
local swept, ex_more = sweep_expired(p, ok, hmk, hek, aok, oid, now, lim)
local scan = redis.call('HSCAN', hmk, cur, 'COUNT', lim)
local next_cur, entries = scan[1], scan[2]
local alive, dead_ids, dead_metas = {}, {}, {}
for i = 1, #entries, 2 do
  local rid, m = entries[i], entries[i + 1]
  local _, _, _, gw, ts = parse_meta(m)
  local cr = tonumber(ts) or 0
  if gw and gw ~= '' and (now - cr) >= grace then
    if alive[gw] == nil then alive[gw] = redis.call('EXISTS', p .. ':gw:alive:' .. gw) == 1 end
    if not alive[gw] and redis.call('HEXISTS', pend, rid) == 0 then dead_ids[#dead_ids + 1] = rid; dead_metas[#dead_metas + 1] = m end
  end
end
if #dead_ids > 0 then
  call_chunks('ZREM', hek, dead_ids, 1000)
  call_chunks('HDEL', hmk, dead_ids, 1000)
  rel_many(p, ok, oid, dead_metas)
  swept = swept + #dead_ids
end
if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, oid); redis.call('DEL', hek); next_cur = '0'; ex_more = 0 end
return {swept, next_cur, (next_cur ~= '0' or ex_more == 1) and 1 or 0}`,
);

const COUNT_REQUEST_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  `local p, oid, kid = ARGV[1], ARGV[2], ARGV[3]
local now = now_ms()
local b, elapsed = math.floor(now / 60000), now % 60000
local checks = {
  {tonumber(ARGV[4]), p .. ':rl:rpm:org:' .. oid, 'org'},
  {tonumber(ARGV[5]), p .. ':rl:rpm:' .. kid, 'api_key'},
}
local counted, rej_s, rej_l, rej_rt = {}, '', 0, 0
for c = 1, 2 do
  local lim, kp, sc = checks[c][1], checks[c][2], checks[c][3]
  if lim > 0 then
    local prev = tonumber(redis.call('GET', kp .. ':' .. fmt(b - 1)) or '0')
    local cur = tonumber(redis.call('GET', kp .. ':' .. fmt(b)) or '0')
    local pass, _, rst = rl_eval(prev, cur, 1, lim, elapsed)
    if pass then counted[#counted + 1] = kp .. ':' .. fmt(b)
    elseif rej_s == '' or rst > rej_rt then rej_s, rej_l, rej_rt = sc, lim, rst end
  end
end
if rej_s ~= '' then return {rej_s, fmt(rej_l), fmt(rej_rt)} end
for c = 1, #counted do redis.call('INCR', counted[c]); redis.call('EXPIRE', counted[c], 125) end
return {}`,
);

const APPLY_SUBSIDY_SCRIPT = composeLua(
  LUA_TIME_FMT,
  `local zk, amounts = KEYS[1], KEYS[2]
local mode, id, amt = ARGV[1], 'id:' .. ARGV[2], tonumber(ARGV[3])
local preq, phour, now, win = tonumber(ARGV[4]), ARGV[5], tonumber(ARGV[6]), tonumber(ARGV[7])
local old = redis.call('ZRANGEBYSCORE', zk, '-inf', now - win)
for i = 1, #old do
  local expired = redis.call('HGET', amounts, old[i])
  if expired then redis.call('HINCRBY', amounts, 'total', '-' .. expired) end
  redis.call('HDEL', amounts, old[i])
end
if #old > 0 then redis.call('ZREMRANGEBYSCORE', zk, '-inf', now - win) end
local previous = redis.call('HGET', amounts, id)
local total = redis.call('HGET', amounts, 'total')
redis.call('HSET', amounts, 'remaining', phour)
if total and total ~= '0' then redis.call('HINCRBY', amounts, 'remaining', '-' .. total) end
if previous then redis.call('HINCRBY', amounts, 'remaining', previous) end
local remaining = tonumber(redis.call('HGET', amounts, 'remaining'))
redis.call('HDEL', amounts, 'remaining')
local granted = math.max(0, math.min(amt, preq, remaining))
if mode ~= 'UP_TO' and granted < amt then granted = 0 end
if mode ~= 'CHECK' and (mode == 'UP_TO' or granted > 0 or amt == 0) then
  if previous then redis.call('HINCRBY', amounts, 'total', '-' .. previous) end
  if granted > 0 then
    redis.call('ZADD', zk, now, id)
    redis.call('HSET', amounts, id, fmt(granted))
    redis.call('HINCRBY', amounts, 'total', fmt(granted))
  else
    redis.call('ZREM', zk, id)
    redis.call('HDEL', amounts, id)
  end
end
if redis.call('EXISTS', zk) == 0 then redis.call('DEL', amounts); return fmt(granted) end
redis.call('PEXPIRE', amounts, win * 2)
redis.call('PEXPIRE', zk, win * 2)
return fmt(granted)`,
);

export type BillingLuaScriptName =
  | "CHECKPOINT_BATCH"
  | "RECORD_FINAL_BATCH"
  | "CLAIM_SETTLEMENTS"
  | "APPLY_SUBSIDY"
  | "COUNT_REQUEST"
  | "RESERVE_BATCH"
  | "RESERVE_MULTI"
  | "TOP_UP_HOLD"
  | "SHRINK_HOLD"
  | "RENEW_HOLD_BATCH"
  | "RELEASE_HOLD"
  | "KEEP_HOLD"
  | "SYNC_SETTLE"
  | "SYNC_SETTLE_BATCH"
  | "SYNC_SETTLE_MULTI"
  | "HYDRATE_IF_NEWER"
  | "HYDRATE_KEY_IF_NEWER"
  | "HYDRATE_MEMBER_IF_NEWER"
  | "SWEEP_EXPIRED";

export type BillingLuaScriptDef = {
  readonly name: BillingLuaScriptName;
  readonly source: string;
  readonly sha1: string;
};

const mk = (name: BillingLuaScriptName, src: string): BillingLuaScriptDef => {
  const source = src.trim();
  return { name, source, sha1: new Bun.CryptoHasher("sha1").update(source).digest("hex") };
};

export const BILLING_LUA_SCRIPTS: Record<BillingLuaScriptName, BillingLuaScriptDef> = {
  CHECKPOINT_BATCH: mk("CHECKPOINT_BATCH", CHECKPOINT_BATCH_SCRIPT),
  RECORD_FINAL_BATCH: mk("RECORD_FINAL_BATCH", RECORD_FINAL_BATCH_SCRIPT),
  CLAIM_SETTLEMENTS: mk("CLAIM_SETTLEMENTS", CLAIM_SETTLEMENTS_SCRIPT),
  APPLY_SUBSIDY: mk("APPLY_SUBSIDY", APPLY_SUBSIDY_SCRIPT),
  COUNT_REQUEST: mk("COUNT_REQUEST", COUNT_REQUEST_SCRIPT),
  RESERVE_BATCH: mk("RESERVE_BATCH", RESERVE_BATCH_SCRIPT),
  RESERVE_MULTI: mk("RESERVE_MULTI", RESERVE_MULTI_SCRIPT),
  TOP_UP_HOLD: mk("TOP_UP_HOLD", TOP_UP_HOLD_SCRIPT),
  SHRINK_HOLD: mk("SHRINK_HOLD", SHRINK_HOLD_SCRIPT),
  RENEW_HOLD_BATCH: mk("RENEW_HOLD_BATCH", RENEW_HOLD_BATCH_SCRIPT),
  KEEP_HOLD: mk("KEEP_HOLD", KEEP_HOLD_SCRIPT),
  RELEASE_HOLD: mk("RELEASE_HOLD", RELEASE_HOLD_SCRIPT),
  SYNC_SETTLE: mk("SYNC_SETTLE", SYNC_SETTLE_SCRIPT),
  SYNC_SETTLE_BATCH: mk("SYNC_SETTLE_BATCH", SYNC_SETTLE_BATCH_SCRIPT),
  SYNC_SETTLE_MULTI: mk("SYNC_SETTLE_MULTI", SYNC_SETTLE_MULTI_SCRIPT),
  HYDRATE_IF_NEWER: mk("HYDRATE_IF_NEWER", HYDRATE_IF_NEWER_SCRIPT),
  HYDRATE_KEY_IF_NEWER: mk("HYDRATE_KEY_IF_NEWER", HYDRATE_KEY_IF_NEWER_SCRIPT),
  HYDRATE_MEMBER_IF_NEWER: mk("HYDRATE_MEMBER_IF_NEWER", HYDRATE_MEMBER_IF_NEWER_SCRIPT),
  SWEEP_EXPIRED: mk("SWEEP_EXPIRED", SWEEP_EXPIRED_SCRIPT),
};
