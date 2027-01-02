import { LUA_RL_HELPERS } from "./rate-limit-math.ts";

export function composeLua(...parts: readonly string[]): string {
  return parts.join("\n");
}

export const LUA_TIME_FMT = `local function fmt(n) return n == 0 and '0' or string.format('%.0f', n) end
local function now_ms() local t = redis.call('TIME'); return tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000) end`;

export const LUA_DECR = `local function decr_h(k, f, d)
  if d <= 0 then return end
  local v = redis.call('HINCRBY', k, f, fmt(-d))
  if v < 0 then
    if redis.call('HLEN', k) == 1 then redis.call('DEL', k) else redis.call('HSET', k, f, '0') end
  end
end
local function decr_k(k, d)
  if d <= 0 then return end
  local c = redis.call('DECRBY', k, d)
  if c <= 0 then redis.call('DEL', k) end
end`;

export const LUA_CHUNKS = `local function call_chunks(cmd, key, list, step)
  local n = #list
  if n == 0 then return end
  if n <= step then redis.call(cmd, key, unpack(list)); return end
  for i = 1, n, step do
    local e = i + step - 1
    if e > n then e = n end
    redis.call(cmd, key, unpack(list, i, e))
  end
end
local function hmget_chunks(key, ids)
  local n = #ids
  if n == 0 then return {} end
  if n <= 1000 then return redis.call('HMGET', key, unpack(ids)) end
  local out = {}
  for i = 1, n, 1000 do
    local e = i + 999
    if e > n then e = n end
    local part = redis.call('HMGET', key, unpack(ids, i, e))
    for j = 1, #part do out[i + j - 1] = part[j] end
  end
  return out
end`;

export const LUA_META = `local function parse_meta(m)
  if not m then return nil end
  return string.match(m, '^([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)|([^|]*)$')
end
local function join_meta(...) return table.concat({...}, '|') end`;

export const LUA_RELEASE_SINGLE = `local function rel_meta(p, ok, oid, m, actual_tok, finalizing)
  local a, k, w, _, _, mu, kc, mid, omc, kmc, tb, test, tmask, cw, g = parse_meta(m); if not a then return '', '', '' end
  if finalizing and cw == '0' then return k, w, mu, cw end
  local held = tonumber(a) or 0
  local n = held + (tonumber(g) or 0)
  local wgt = tonumber(cw or '1') or 1
  if wgt < 0 then wgt = 0 end
  decr_h(ok, 'reserved_atoms', held); decr_h(ok, 'overdraft_atoms', n - held); decr_h(ok, 'inflight', wgt)
  if k ~= '' then
    if kc ~= '0' then decr_k(p .. ':conc:key:' .. k, 1) end
    if w ~= '' then decr_h(p .. ':quota:key:' .. k .. ':' .. w, 'reserved_atoms', n) end
  end
  if mid ~= '' and omc == '1' then decr_k(p .. ':conc:om:' .. oid .. ':' .. mid, 1) end
  if k ~= '' and mid ~= '' and kmc == '1' then decr_k(p .. ':conc:km:' .. k .. ':' .. mid, 1) end
  if mu ~= '' then decr_h(p .. ':quota:member:' .. oid .. ':' .. mu, 'reserved_atoms', n) end
  local mask = tonumber(tmask or '0') or 0
  if mask > 0 and tb ~= '' and actual_tok ~= nil and actual_tok >= 0 then
    local est = tonumber(test or '0') or 0
    rl_adj_mask(p, oid, k, mid, tb, actual_tok - est, mask)
  end
  return k, w, mu, cw
end`;

export const LUA_RELEASE_MANY = `local function rel_many(p, ok, oid, metas, actual_toks)
  local tot_a, tot_g, tot_c, kc_map, omc_map, kmc_map, kw_map, mu_map, tpm_map = 0, 0, 0, {}, {}, {}, {}, {}, {}
  for i = 1, #metas do
    local a, k, w, _, _, mu, kc, mid, omc, kmc, tb, test, tmask, cw, g = parse_meta(metas[i])
    if a then
      local held = tonumber(a) or 0
      local n = held + (tonumber(g) or 0)
      local wgt = tonumber(cw or '1') or 1
      if wgt < 0 then wgt = 0 end
      tot_a = tot_a + held; tot_g = tot_g + n - held; tot_c = tot_c + wgt
      if k ~= '' then
        if kc ~= '0' then kc_map[k] = (kc_map[k] or 0) + 1 end
        if w ~= '' then local kw = k .. ':' .. w; kw_map[kw] = (kw_map[kw] or 0) + n end
      end
      if mid ~= '' and omc == '1' then omc_map[mid] = (omc_map[mid] or 0) + 1 end
      if k ~= '' and mid ~= '' and kmc == '1' then local km = k .. ':' .. mid; kmc_map[km] = (kmc_map[km] or 0) + 1 end
      if mu ~= '' then mu_map[mu] = (mu_map[mu] or 0) + n end
      local mask = tonumber(tmask or '0') or 0
      local atok = actual_toks and actual_toks[i] or 0
      if mask > 0 and tb ~= '' and atok >= 0 then
        local d = atok - (tonumber(test or '0') or 0)
        if d ~= 0 then
          if mask % 2 == 1 then local tk = p .. ':rl:tpm:org:' .. oid .. ':' .. tb; tpm_map[tk] = (tpm_map[tk] or 0) + d end
          if math.floor(mask / 2) % 2 == 1 and k ~= '' then local tk = p .. ':rl:tpm:' .. k .. ':' .. tb; tpm_map[tk] = (tpm_map[tk] or 0) + d end
          if math.floor(mask / 4) % 2 == 1 and mid ~= '' then local tk = p .. ':rl:tpm:om:' .. oid .. ':' .. mid .. ':' .. tb; tpm_map[tk] = (tpm_map[tk] or 0) + d end
          if math.floor(mask / 8) % 2 == 1 and k ~= '' and mid ~= '' then local tk = p .. ':rl:tpm:km:' .. k .. ':' .. mid .. ':' .. tb; tpm_map[tk] = (tpm_map[tk] or 0) + d end
        end
      end
    end
  end
  decr_h(ok, 'reserved_atoms', tot_a); decr_h(ok, 'overdraft_atoms', tot_g); decr_h(ok, 'inflight', tot_c)
  for k, d in pairs(kc_map) do decr_k(p .. ':conc:key:' .. k, d) end
  for mid, d in pairs(omc_map) do decr_k(p .. ':conc:om:' .. oid .. ':' .. mid, d) end
  for km, d in pairs(kmc_map) do decr_k(p .. ':conc:km:' .. km, d) end
  for kw, d in pairs(kw_map) do decr_h(p .. ':quota:key:' .. kw, 'reserved_atoms', d) end
  for mu, d in pairs(mu_map) do decr_h(p .. ':quota:member:' .. oid .. ':' .. mu, 'reserved_atoms', d) end
  for tk, d in pairs(tpm_map) do rl_adj_key(tk, d) end
end`;

export const LUA_SWEEP = `local function sweep_expired(p, ok, hmk, hek, aok, oid, now, limit)
  local expired = redis.call('ZRANGEBYSCORE', hek, '-inf', now, 'LIMIT', 0, limit)
  if #expired == 0 then return 0, 0 end
  local pending = p .. ':settlements:pending'
  local ids = {}
  for _, rid in ipairs(expired) do
    if redis.call('HEXISTS', pending, rid) == 1 then
      redis.call('ZADD', hek, now + 30000, rid)
    else
      ids[#ids + 1] = rid
    end
  end
  local metas = hmget_chunks(hmk, ids)
  call_chunks('ZREM', hek, ids, 1000)
  call_chunks('HDEL', hmk, ids, 1000)
  rel_many(p, ok, oid, metas)
  if redis.call('HLEN', hmk) == 0 then redis.call('SREM', aok, oid) end
  return #ids, #expired >= limit and 1 or 0
end`;

export const LUA_HYDRATE_TOTALS = `local function held_totals(hmk, kid, wk, uid)
  local reserved, over, inflight = 0, 0, 0
  if hmk and hmk ~= '' then
    for _, m in ipairs(redis.call('HVALS', hmk)) do
      local a, k, w, _, _, mu, _, _, _, _, _, _, _, weight, gap = parse_meta(m)
      if a and (not kid or (k == kid and w == wk)) and (not uid or mu == uid) then
        reserved = reserved + tonumber(a)
        over = over + tonumber(gap)
        inflight = inflight + tonumber(weight)
      end
    end
  end
  if kid or uid then return fmt(reserved + over) end
  return fmt(reserved), fmt(over), fmt(inflight)
end`;

export const LUA_UPD_ORG = `local function upd_org(ok, av, ver, asof, frz, nexp, hmk, pending)
  local c = redis.call('HMGET', ok, 'balance_version', 'hydrated_as_of_ms', 'avail_atoms', 'frozen_debt', 'next_expiry_ms', 'recheck')
  if c[1] == false then
    local held, gap, count = held_totals(hmk)
    if pending == '1' then
      redis.call('HSET', ok, 'avail_atoms', av, 'reserved_atoms', held, 'overdraft_atoms', gap, 'balance_version', fmt(ver), 'hydrated_as_of_ms', fmt(asof), 'frozen_debt', frz, 'next_expiry_ms', nexp, 'inflight', count, 'recheck', '1')
    else
      redis.call('HSET', ok, 'avail_atoms', av, 'reserved_atoms', held, 'overdraft_atoms', gap, 'balance_version', fmt(ver), 'hydrated_as_of_ms', fmt(asof), 'frozen_debt', frz, 'next_expiry_ms', nexp, 'inflight', count)
    end
    return 1, '-1', '-1', '', '', ''
  end
  local p_ov, p_oa, p_av, p_frz, p_nexp = c[1] or '-1', c[2] or '-1', c[3] or '', c[4] or '0', c[5] or '0'
  local cv, ca = tonumber(p_ov), tonumber(p_oa)
  local at_least_cur = ver > cv or (ver == cv and asof >= ca)
  local strictly_newer = ver > cv or (ver == cv and asof > ca)
  local need_clear_recheck = pending == '0' and c[6] == '1' and at_least_cur
  if ver == cv and c[3] == av and c[4] == frz and c[5] == nexp and not need_clear_recheck then
    return 0, p_ov, p_oa, p_av, p_frz, p_nexp
  end
  if not strictly_newer and not need_clear_recheck then
    return 0, p_ov, p_oa, p_av, p_frz, p_nexp
  end
  if need_clear_recheck then redis.call('HDEL', ok, 'recheck') end
  redis.call('HSET', ok, 'avail_atoms', av, 'balance_version', fmt(ver), 'hydrated_as_of_ms', fmt(asof), 'frozen_debt', frz, 'next_expiry_ms', nexp)
  return 1, p_ov, p_oa, p_av, p_frz, p_nexp
end`;

export const LUA_UPD_KEY = `local function upd_key(kk, sp, ver, exp, hmk, kid, wk)
  local c = redis.call('HMGET', kk, 'spend_version', 'spent_atoms')
  if c[1] == false then
    redis.call('HSET', kk, 'spent_atoms', sp, 'reserved_atoms', held_totals(hmk, kid, wk), 'spend_version', fmt(ver))
    if exp > 0 then redis.call('EXPIREAT', kk, exp) end
    return 1, '-1'
  end
  local cur = c[1]
  local cv = tonumber(cur)
  if ver == cv and c[2] == sp then
    return 0, cur
  end
  if ver > cv then
    redis.call('HSET', kk, 'spent_atoms', sp, 'spend_version', fmt(ver))
    if exp > 0 then redis.call('EXPIREAT', kk, exp) end
    return 1, cur
  end
  return 0, cur
end`;

export const LUA_UPD_MEMBER = `local function upd_member(mk, al, sp, ver, exp, rev, hmk, uid)
  local cur = redis.call('HMGET', mk, 'allocation_version', 'revoked', 'allocated_atoms', 'spent_atoms', 'expires_at_ms')
  if cur[1] == false then
    redis.call('HSET', mk, 'allocated_atoms', al, 'spent_atoms', sp, 'reserved_atoms', held_totals(hmk, nil, nil, uid), 'allocation_version', fmt(ver), 'expires_at_ms', exp, 'revoked', rev)
    return 1, '-1', '0'
  end
  local p_mv, p_mr = cur[1] or '-1', cur[2] or '0'
  local cv, crev = tonumber(p_mv), tonumber(p_mr)
  if ver == cv and p_mr == rev and cur[3] == al and cur[4] == sp and cur[5] == exp then
    return 0, p_mv, p_mr
  end
  if ver > cv or (ver == cv and tonumber(rev) == 1 and crev == 0) then
    redis.call('HSET', mk, 'allocated_atoms', al, 'spent_atoms', sp, 'allocation_version', fmt(ver), 'expires_at_ms', exp, 'revoked', rev)
    return 1, p_mv, p_mr
  end
  return 0, p_mv, p_mr
end`;

const LUA_DATE_HELPERS = `local function ymd(ds)
  local z = ds + 719468; local era = math.floor(z / 146097); local doe = z - era * 146097
  local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
  local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
  local mp = math.floor((5 * doy + 2) / 153); local m = mp < 10 and (mp + 3) or (mp - 9)
  return yoe + era * 400 + (m <= 2 and 1 or 0), m, doy - math.floor((153 * mp + 2) / 5) + 1
end
local function ymd_days(y, m, d)
  if m <= 2 then y = y - 1 end; local era = math.floor(y / 400); local yoe = y - era * 400
  local doy = math.floor((153 * (m > 2 and (m - 3) or (m + 9)) + 2) / 5) + d - 1
  return era * 146097 + yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy - 719468
end`;

const LUA_RESERVE_ORG = `local STRIDE = 28
local now, ep = now_ms(), tonumber(redis.call('GET', ek) or '0')
local now_s, ep_s = fmt(now), fmt(ep)
local b, elapsed = math.floor(now / 60000), now % 60000
local bs, pbs = fmt(b), fmt(b - 1)
local ds = math.floor(now / 86400000)
local cy, cmo, cdy = ymd(ds)
local daily_wk, daily_exp = string.format('%04d-%02d-%02d', cy, cmo, cdy), (ds + 3) * 86400
local monthly_wk, monthly_exp = string.format('%04d-%02d', cy, cmo), (ymd_days(cmo == 12 and (cy + 1) or cy, cmo == 12 and 1 or (cmo + 1), 1) + 2) * 86400
local rev_c, out, no_keys = {}, {}, {}
local function reserve_org(oid, ok, hmk, hek, count, arg_base, out_base, no_hmk, no_hek, sadd_list)
  if not no_hek then
    sweep_expired(p, ok, hmk, hek, aok, oid, now, 64)
  end
  local f = redis.call('HMGET', ok, 'avail_atoms', 'reserved_atoms', 'balance_version', 'frozen_debt', 'next_expiry_ms', 'inflight', 'overdraft_atoms', 'recheck')
  if f[1] == false or f[8] == '1' then
    for i = 1, count do
      local rk = ARGV[arg_base + (i - 1) * STRIDE + 17]
      if rk ~= '' then
        if rev_c[rk] == nil then rev_c[rk] = redis.call('EXISTS', rk) == 1 end
        if rev_c[rk] then out[out_base + i] = {'REJECT', 'KEY_REVOKED', now_s, ep_s, '0'} else out[out_base + i] = {'CACHE_MISS', '', now_s, ep_s, '0'} end
      else
        out[out_base + i] = {'CACHE_MISS', '', now_s, ep_s, '0'}
      end
    end
    return
  end
  local av, res, ver, frz, nexp, inf = tonumber(f[1] or '0'), tonumber(f[2] or '0'), tonumber(f[3] or '0'), tonumber(f[4] or '0'), tonumber(f[5] or '0'), tonumber(f[6] or '0')
  local over, d_over = tonumber(f[7] or '0'), 0
  local ver_s = fmt(ver)
  if frz == 1 or (nexp > 0 and now >= nexp) then
    for i = 1, count do
      local rk = ARGV[arg_base + (i - 1) * STRIDE + 17]
      local is_rev = false
      if rk ~= '' then
        if rev_c[rk] == nil then rev_c[rk] = redis.call('EXISTS', rk) == 1 end
        is_rev = rev_c[rk]
      end
      if is_rev then out[out_base + i] = {'REJECT', 'KEY_REVOKED', now_s, ep_s, '0'}
      elseif frz == 1 then out[out_base + i] = {'REJECT', 'FROZEN_DEBT', now_s, ep_s, ver_s}
      else out[out_base + i] = {'STALE_EXPIRY', '', now_s, ep_s, ver_s} end
    end
    return
  end
  local existing_holds
  if not no_hmk then
    local rids = {}
    for i = 1, count do rids[i] = ARGV[arg_base + (i - 1) * STRIDE + 1] end
    existing_holds = hmget_chunks(hmk, rids)
  end
  local batch_rids = {}
  local conc_cur, conc_del = {}, {}
  local rl_prev, rl_cur, rl_del = {}, {}, {}
  local kq_spent, kq_res, kq_miss, kq_del, kq_exp = {}, {}, {}, {}, {}
  local mq_al, mq_sp, mq_res, mq_exp, mq_rev, mq_miss, mq_del = {}, {}, {}, {}, {}, {}, {}
  local d_res, d_inf = 0, 0
  local hset_args, zadd_args = {}, {}
  local function get_conc(k)
    if conc_cur[k] == nil then conc_cur[k] = tonumber(redis.call('GET', k) or '0') end
    return conc_cur[k] + (conc_del[k] or 0)
  end
  local function eval_rl(kp, delta, lim)
    if rl_cur[kp] == nil then
      rl_prev[kp] = tonumber(redis.call('GET', kp .. ':' .. pbs) or '0')
      rl_cur[kp] = tonumber(redis.call('GET', kp .. ':' .. bs) or '0')
    end
    return rl_eval(rl_prev[kp], rl_cur[kp] + (rl_del[kp] or 0), delta, lim, elapsed)
  end
  for i = 1, count do
    local base = arg_base + (i - 1) * STRIDE
    local rid, kid, gw = ARGV[base + 1], ARGV[base + 2], ARGV[base + 3]
    local mest, mbal, ttl = tonumber(ARGV[base + 4]), tonumber(ARGV[base + 5]), tonumber(ARGV[base + 6])
    local omc, kmc, rpm = tonumber(ARGV[base + 7]), tonumber(ARGV[base + 8]), tonumber(ARGV[base + 9])
    local tpm, tok, ksl = tonumber(ARGV[base + 10]), tonumber(ARGV[base + 11]), tonumber(ARGV[base + 12])
    local wk, wexp, wm, mu, rk = ARGV[base + 13], tonumber(ARGV[base + 14]), ARGV[base + 15], ARGV[base + 16], ARGV[base + 17]
    local mid = ARGV[base + 18] or ''
    local orpm, otpm = tonumber(ARGV[base + 19] or '0'), tonumber(ARGV[base + 20] or '0')
    local ommc, omrpm, omtpm = tonumber(ARGV[base + 21] or '0'), tonumber(ARGV[base + 22] or '0'), tonumber(ARGV[base + 23] or '0')
    local kmmc, kmrpm, kmtpm = tonumber(ARGV[base + 24] or '0'), tonumber(ARGV[base + 25] or '0'), tonumber(ARGV[base + 26] or '0')
    local gap, gap_max = tonumber(ARGV[base + 27]), tonumber(ARGV[base + 28])
    if gap > 0 and over + d_over + gap > gap_max then gap = 0 end
    local held = mest - gap
    local done = false
    if rk ~= '' then
      if rev_c[rk] == nil then rev_c[rk] = redis.call('EXISTS', rk) == 1 end
      if rev_c[rk] then out[out_base + i] = {'REJECT', 'KEY_REVOKED', now_s, ep_s, '0'}; done = true end
    end
    if not done and ((existing_holds and existing_holds[i] ~= false) or batch_rids[rid]) then
      out[out_base + i] = {'REJECT', 'DUPLICATE_REQUEST', now_s, ep_s, ver_s}; done = true
    end
    local kck = (kid ~= '' and kmc > 0) and (p .. ':conc:key:' .. kid) or ''
    local omck = (mid ~= '' and ommc > 0) and (p .. ':conc:om:' .. oid .. ':' .. mid) or ''
    local kmck = (kid ~= '' and mid ~= '' and kmmc > 0) and (p .. ':conc:km:' .. kid .. ':' .. mid) or ''
    if not done and omc > 0 and (inf + d_inf + 1) > omc then
      out[out_base + i] = {'REJECT', 'ORG_CONCURRENCY_LIMIT', now_s, ep_s, ver_s, 'org|concurrency|' .. fmt(omc) .. '|1000|0|0|0|0|0|0|0'}; done = true
    end
    if not done and kck ~= '' and get_conc(kck) + 1 > kmc then
      out[out_base + i] = {'REJECT', 'KEY_CONCURRENCY_LIMIT', now_s, ep_s, ver_s, 'api_key|concurrency|' .. fmt(kmc) .. '|1000|0|0|0|0|0|0|0'}; done = true
    end
    if not done and omck ~= '' and get_conc(omck) + 1 > ommc then
      out[out_base + i] = {'REJECT', 'ORG_MODEL_CONCURRENCY_LIMIT', now_s, ep_s, ver_s, 'org_model|concurrency|' .. fmt(ommc) .. '|1000|0|0|0|0|0|0|0'}; done = true
    end
    if not done and kmck ~= '' and get_conc(kmck) + 1 > kmmc then
      out[out_base + i] = {'REJECT', 'KEY_MODEL_CONCURRENCY_LIMIT', now_s, ep_s, ver_s, 'key_model|concurrency|' .. fmt(kmmc) .. '|1000|0|0|0|0|0|0|0'}; done = true
    end
    local req_l, req_r, req_t = 0, 0, 0
    local tok_l, tok_r, tok_t = 0, 0, 0
    local rpm_keys, tpm_keys = no_keys, no_keys
    local tmask = 0
    if not done and (orpm > 0 or rpm > 0 or omrpm > 0 or kmrpm > 0) then
      rpm_keys = {}
      local rej_s, rej_l, rej_rt = '', 0, 0
      local checks = {
        {orpm, p .. ':rl:rpm:org:' .. oid, 'org'},
        {kid ~= '' and rpm or 0, p .. ':rl:rpm:' .. kid, 'api_key'},
        {mid ~= '' and omrpm or 0, p .. ':rl:rpm:om:' .. oid .. ':' .. mid, 'org_model'},
        {(kid ~= '' and mid ~= '') and kmrpm or 0, p .. ':rl:rpm:km:' .. kid .. ':' .. mid, 'key_model'},
      }
      for c = 1, 4 do
        local lim, kp, sc = checks[c][1], checks[c][2], checks[c][3]
        if lim > 0 then
          local pass, rem, rst = eval_rl(kp, 1, lim)
          if not pass then
            if rej_s == '' or rst > rej_rt then rej_s, rej_l, rej_rt = sc, lim, rst end
          else
            rpm_keys[#rpm_keys + 1] = kp
            req_l, req_r, req_t = pick_tight(req_l, req_r, req_t, lim, rem, rst)
          end
        end
      end
      if rej_s ~= '' then
        out[out_base + i] = {'REJECT', 'RATE_LIMIT_RPM', now_s, ep_s, ver_s, rej_s .. '|rpm|' .. fmt(rej_l) .. '|' .. fmt(rej_rt) .. '|0|' .. fmt(rej_l) .. '|0|' .. fmt(rej_rt) .. '|0|0|0'}
        done = true
      end
    end
    if not done and (otpm > 0 or tpm > 0 or omtpm > 0 or kmtpm > 0) then
      tpm_keys = {}
      local rej_s, rej_l, rej_rt, rej_sg = '', 0, 0, false
      local tchecks = {
        {otpm, p .. ':rl:tpm:org:' .. oid, 'org', 1},
        {kid ~= '' and tpm or 0, p .. ':rl:tpm:' .. kid, 'api_key', 2},
        {mid ~= '' and omtpm or 0, p .. ':rl:tpm:om:' .. oid .. ':' .. mid, 'org_model', 4},
        {(kid ~= '' and mid ~= '') and kmtpm or 0, p .. ':rl:tpm:km:' .. kid .. ':' .. mid, 'key_model', 8},
      }
      local probe = tok > 0 and tok or 1
      for c = 1, 4 do
        local lim, kp, sc, bit = tchecks[c][1], tchecks[c][2], tchecks[c][3], tchecks[c][4]
        if lim > 0 then
          local pass, rem, rst, sg = eval_rl(kp, probe, lim)
          if not pass then
            if rej_s == '' or rst > rej_rt then rej_s, rej_l, rej_rt, rej_sg = sc, lim, rst, sg end
          else
            tpm_keys[#tpm_keys + 1] = kp
            tmask = tmask + bit
            local eff_rem = tok > 0 and rem or math.min(lim, rem + 1)
            tok_l, tok_r, tok_t = pick_tight(tok_l, tok_r, tok_t, lim, eff_rem, rst)
          end
        end
      end
      if rej_s ~= '' then
        out[out_base + i] = {'REJECT', 'RATE_LIMIT_TPM', now_s, ep_s, ver_s, rej_s .. '|tpm|' .. fmt(rej_l) .. '|' .. fmt(rej_rt) .. '|' .. (rej_sg and '1' or '0') .. '|' .. fmt(req_l) .. '|' .. fmt(req_r) .. '|' .. fmt(req_t) .. '|' .. fmt(rej_l) .. '|0|' .. fmt(rej_rt)}
        done = true
      end
    end
    if not done and (av - (res + d_res)) < (mbal > held and mbal or held) then
      out[out_base + i] = {'REJECT', 'INSUFFICIENT_BALANCE', now_s, ep_s, ver_s}; done = true
    end
    local kqk, mwk = '', ''
    if not done and ksl >= 0 and kid ~= '' then
      if wk == '' then
        if wm == 'LIFETIME' then wk = 'LIFETIME'; wexp = 0
        elseif wm == 'DAILY' then wk = daily_wk; wexp = daily_exp
        elseif wm == 'MONTHLY' then wk = monthly_wk; wexp = monthly_exp end
      end
      kqk = p .. ':quota:key:' .. kid .. ':' .. wk
      if kq_miss[kqk] == nil then
        local kf = redis.call('HMGET', kqk, 'spent_atoms', 'reserved_atoms')
        if kf[1] == false then kq_miss[kqk] = true else kq_miss[kqk] = false; kq_spent[kqk] = tonumber(kf[1] or '0'); kq_res[kqk] = tonumber(kf[2] or '0') end
      end
      if kq_miss[kqk] then
        out[out_base + i] = {'KEY_CACHE_MISS', wk, now_s, ep_s, ver_s}; done = true
      elseif kq_spent[kqk] + kq_res[kqk] + (kq_del[kqk] or 0) + mest > ksl then
        out[out_base + i] = {'REJECT', 'KEY_SPEND_LIMIT_EXCEEDED', now_s, ep_s, ver_s}; done = true
      else
        mwk = wk
      end
    end
    local mqk = ''
    if not done and mu ~= '' then
      mqk = p .. ':quota:member:' .. oid .. ':' .. mu
      if mq_miss[mqk] == nil then
        local mf = redis.call('HMGET', mqk, 'allocated_atoms', 'spent_atoms', 'reserved_atoms', 'expires_at_ms', 'revoked')
        if mf[1] == false then mq_miss[mqk] = true
        else mq_miss[mqk] = false; mq_al[mqk] = tonumber(mf[1] or '0'); mq_sp[mqk] = tonumber(mf[2] or '0'); mq_res[mqk] = tonumber(mf[3] or '0'); mq_exp[mqk] = tonumber(mf[4] or '0'); mq_rev[mqk] = tonumber(mf[5] or '0') end
      end
      if mq_miss[mqk] then
        out[out_base + i] = {'MEMBER_CACHE_MISS', mu, now_s, ep_s, ver_s}; done = true
      elseif mq_rev[mqk] == 1 or (mq_exp[mqk] > 0 and now >= mq_exp[mqk]) or (mq_al[mqk] - mq_sp[mqk] - (mq_res[mqk] + (mq_del[mqk] or 0))) < mest then
        out[out_base + i] = {'REJECT', 'MEMBER_ALLOCATION_EXCEEDED', now_s, ep_s, ver_s}; done = true
      end
    end
    if not done then
      batch_rids[rid] = true
      d_res = d_res + held; d_over = d_over + gap; d_inf = d_inf + 1
      local kc_flag = kck ~= '' and '1' or '0'
      local omc_flag = omck ~= '' and '1' or '0'
      local kmc_flag = kmck ~= '' and '1' or '0'
      local store_mid = (omc_flag == '1' or kmc_flag == '1' or tmask >= 4) and mid or ''
      hset_args[#hset_args + 1] = rid
      hset_args[#hset_args + 1] = join_meta(fmt(held), kid, mwk, gw, now_s, mu, kc_flag, store_mid, omc_flag, kmc_flag, tmask > 0 and bs or '', tmask > 0 and fmt(tok) or '0', fmt(tmask), '1', fmt(gap))
      zadd_args[#zadd_args + 1] = now + ttl
      zadd_args[#zadd_args + 1] = rid
      if kck ~= '' then conc_del[kck] = (conc_del[kck] or 0) + 1 end
      if omck ~= '' then conc_del[omck] = (conc_del[omck] or 0) + 1 end
      if kmck ~= '' then conc_del[kmck] = (conc_del[kmck] or 0) + 1 end
      if kqk ~= '' then kq_del[kqk] = (kq_del[kqk] or 0) + mest; if wexp > 0 then kq_exp[kqk] = wexp end end
      if mqk ~= '' then mq_del[mqk] = (mq_del[mqk] or 0) + mest end
      for r = 1, #rpm_keys do local kp = rpm_keys[r]; rl_del[kp] = (rl_del[kp] or 0) + 1 end
      for t = 1, #tpm_keys do local kp = tpm_keys[t]; rl_del[kp] = (rl_del[kp] or 0) + tok end
      local rl_ok = (req_l > 0 or tok_l > 0) and (fmt(req_l) .. '|' .. fmt(req_r) .. '|' .. fmt(req_t) .. '|' .. fmt(tok_l) .. '|' .. fmt(tok_r) .. '|' .. fmt(tok_t)) or ''
      out[out_base + i] = {'OK', mwk, now_s, ep_s, ver_s, rl_ok, fmt(gap)}
    end
  end
  if d_inf > 0 then
    call_chunks('HSET', hmk, hset_args, 1000)
    call_chunks('ZADD', hek, zadd_args, 1000)
    if inf == 0 then
      if sadd_list then sadd_list[#sadd_list + 1] = oid else redis.call('SADD', aok, oid) end
    end
    if d_res > 0 and d_over > 0 then
      redis.call('HSET', ok, 'reserved_atoms', fmt(res + d_res), 'overdraft_atoms', fmt(over + d_over), 'inflight', fmt(inf + d_inf))
    elseif d_res > 0 then
      redis.call('HSET', ok, 'reserved_atoms', fmt(res + d_res), 'inflight', fmt(inf + d_inf))
    elseif d_over > 0 then
      redis.call('HSET', ok, 'overdraft_atoms', fmt(over + d_over), 'inflight', fmt(inf + d_inf))
    else
      redis.call('HSET', ok, 'inflight', fmt(inf + d_inf))
    end
    for ck, d in pairs(conc_del) do redis.call('INCRBY', ck, d) end
    for kqk, d in pairs(kq_del) do
      if d > 0 then redis.call('HINCRBY', kqk, 'reserved_atoms', fmt(d)) end
      if kq_exp[kqk] and kq_exp[kqk] > 0 then redis.call('EXPIREAT', kqk, kq_exp[kqk]) end
    end
    for mqk, d in pairs(mq_del) do if d > 0 then redis.call('HINCRBY', mqk, 'reserved_atoms', fmt(d)) end end
    for kp, d in pairs(rl_del) do local rk = kp .. ':' .. bs; redis.call('INCRBY', rk, fmt(d)); redis.call('EXPIRE', rk, 125) end
  end
end`;

export const RESERVE_BATCH_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_CHUNKS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_SWEEP,
  LUA_DATE_HELPERS,
  `local ok, hmk, hek, aok, ek = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local p, oid, count = ARGV[1], ARGV[2], tonumber(ARGV[3])`,
  LUA_RESERVE_ORG,
  `reserve_org(oid, ok, hmk, hek, count, 3, 0)
return out`,
);

export const RESERVE_MULTI_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_CHUNKS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_SWEEP,
  LUA_DATE_HELPERS,
  `local aok, ek = KEYS[1], KEYS[2]
local p, org_count = ARGV[1], tonumber(ARGV[2])`,
  LUA_RESERVE_ORG,
  `local pos, out_base = 3, 0
local rk_list, rk_seen, hmk_list, hek_list, sadd_list = {}, {}, {}, {}, {}
local all_no_hmk, all_no_hek = true, true
do
  local scan = 3
  for g = 1, org_count do
    local oid = ARGV[scan]
    local count = tonumber(ARGV[scan + 1])
    hmk_list[g] = p .. ':holds:meta:' .. oid
    hek_list[g] = p .. ':holds:exp:' .. oid
    scan = scan + 2
    for i = 0, count - 1 do
      local rk = ARGV[scan + i * STRIDE + 16]
      if rk ~= '' and not rk_seen[rk] then
        rk_seen[rk] = true
        rk_list[#rk_list + 1] = rk
      end
    end
    scan = scan + count * STRIDE
  end
  if #rk_list > 0 then
    local any_rev = false
    for i = 1, #rk_list, 500 do
      local e = math.min(i + 499, #rk_list)
      if redis.call('EXISTS', unpack(rk_list, i, e)) > 0 then any_rev = true; break end
    end
    if not any_rev then
      for i = 1, #rk_list do rev_c[rk_list[i]] = false end
    end
  end
  for i = 1, org_count, 500 do
    local e = math.min(i + 499, org_count)
    if redis.call('EXISTS', unpack(hmk_list, i, e)) > 0 then all_no_hmk = false; break end
  end
  for i = 1, org_count, 500 do
    local e = math.min(i + 499, org_count)
    if redis.call('EXISTS', unpack(hek_list, i, e)) > 0 then all_no_hek = false; break end
  end
end
for g = 1, org_count do
  local oid = ARGV[pos]
  local count = tonumber(ARGV[pos + 1])
  pos = pos + 2
  reserve_org(oid, p .. ':quota:org:' .. oid, hmk_list[g], hek_list[g], count, pos - 1, out_base, all_no_hmk, all_no_hek, sadd_list)
  pos = pos + count * STRIDE
  out_base = out_base + count
end
if #sadd_list > 0 then call_chunks('SADD', aok, sadd_list, 1000) end
return out`,
);

export const RENEW_HOLD_BATCH_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_CHUNKS,
  `local hmk, hek = KEYS[1], KEYS[2]
local n = math.floor(#ARGV / 2)
if n == 0 then return {} end
local now = now_ms()
local ids = {}
for i = 1, n do ids[i] = ARGV[2 * i - 1] end
local ex = hmget_chunks(hmk, ids)
local zargs, out = {}, {}
for i = 1, n do
  if ex[i] ~= false then
    zargs[#zargs + 1] = now + tonumber(ARGV[2 * i])
    zargs[#zargs + 1] = ids[i]
    out[i] = 1
  else
    out[i] = 0
  end
end
for i = 1, #zargs, 1000 do redis.call('ZADD', hek, 'GT', unpack(zargs, i, math.min(i + 999, #zargs))) end
return out`,
);

const LUA_SYNC_ORG = `local function sync_org(p, oid, ok, hmk, hek, aok, pos, srem_list)
  local av, ov, oa, frz, nexp = ARGV[pos], tonumber(ARGV[pos + 1]), tonumber(ARGV[pos + 2]), ARGV[pos + 3], ARGV[pos + 4]
  local req_n = tonumber(ARGV[pos + 5])
  local rbase = pos + 5
  local rel_flags, non_idx, non_ids, non_atoks = {}, {}, {}, {}
  for i = 1, req_n do
    rel_flags[i] = 0
    local rid = ARGV[rbase + i]
    local atok = tonumber(ARGV[rbase + req_n + i] or '-1')
    if rid ~= '' then non_idx[#non_idx + 1] = i; non_ids[#non_ids + 1] = rid; non_atoks[#non_atoks + 1] = atok end
  end
  if #non_ids > 0 then
    local metas = hmget_chunks(hmk, non_ids)
    call_chunks('ZREM', hek, non_ids, 1000)
    local seen, del_ids, del_metas, del_atoks = {}, {}, {}, {}
    for i = 1, #non_ids do
      local rid, m = non_ids[i], metas[i]
      if m ~= false and not seen[rid] then
        seen[rid] = true
        del_ids[#del_ids + 1] = rid
        del_metas[#del_metas + 1] = m
        del_atoks[#del_atoks + 1] = non_atoks[i]
        rel_flags[non_idx[i]] = 1
      end
    end
    if #del_ids > 0 then
      call_chunks('HDEL', hmk, del_ids, 1000)
      rel_many(p, ok, oid, del_metas, del_atoks)
      if redis.call('HLEN', hmk) == 0 then
        if srem_list then srem_list[#srem_list + 1] = oid else redis.call('SREM', aok, oid) end
      end
    end
  end
  local org_upd, p_ov, p_oa, p_av, p_frz, p_nexp = upd_org(ok, av, ov, oa, frz, nexp, hmk, '1')
  local cur_pos = rbase + req_n * 2 + 1
  local key_n = tonumber(ARGV[cur_pos] or '0')
  cur_pos = cur_pos + 1
  local prev_kv = {}
  for i = 1, key_n do
    local kid, wk, sp, kv, kexp = ARGV[cur_pos], ARGV[cur_pos + 1], ARGV[cur_pos + 2], tonumber(ARGV[cur_pos + 3]), tonumber(ARGV[cur_pos + 4])
    cur_pos = cur_pos + 5
    local kk = p .. ':quota:key:' .. kid .. ':' .. wk
    local _, pkv = upd_key(kk, sp, kv, kexp, hmk, kid, wk)
    prev_kv[i] = pkv
  end
  local mem_n = tonumber(ARGV[cur_pos] or '0')
  cur_pos = cur_pos + 1
  local prev_mv, prev_mr = {}, {}
  for i = 1, mem_n do
    local uid, al, sp, mv, mexp, mrev = ARGV[cur_pos], ARGV[cur_pos + 1], ARGV[cur_pos + 2], tonumber(ARGV[cur_pos + 3]), ARGV[cur_pos + 4], ARGV[cur_pos + 5]
    cur_pos = cur_pos + 6
    local mk = p .. ':quota:member:' .. oid .. ':' .. uid
    local _, pmv, pmr = upd_member(mk, al, sp, mv, mexp, mrev, hmk, uid)
    prev_mv[i], prev_mr[i] = pmv, pmr
  end
  return {p_ov, p_oa, rel_flags, prev_kv, prev_mv, prev_mr, org_upd, p_av, p_frz, p_nexp}, cur_pos
end`;

export const SYNC_SETTLE_BATCH_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_CHUNKS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_ORG,
  LUA_UPD_KEY,
  LUA_UPD_MEMBER,
  LUA_SYNC_ORG,
  `local res = sync_org(ARGV[1], ARGV[2], KEYS[1], KEYS[2], KEYS[3], KEYS[4], 3)
return res`,
);

export const SYNC_SETTLE_MULTI_SCRIPT = composeLua(
  LUA_TIME_FMT,
  LUA_RL_HELPERS,
  LUA_DECR,
  LUA_CHUNKS,
  LUA_META,
  LUA_RELEASE_MANY,
  LUA_HYDRATE_TOTALS,
  LUA_UPD_ORG,
  LUA_UPD_KEY,
  LUA_UPD_MEMBER,
  LUA_SYNC_ORG,
  `local aok = KEYS[1]
local p, org_count = ARGV[1], tonumber(ARGV[2])
local pos, out, srem_list = 3, {}, {}
for g = 1, org_count do
  local oid = ARGV[pos]
  local res, next_pos = sync_org(p, oid, p .. ':quota:org:' .. oid, p .. ':holds:meta:' .. oid, p .. ':holds:exp:' .. oid, aok, pos + 1, srem_list)
  out[g] = res
  pos = next_pos
end
if #srem_list > 0 then call_chunks('SREM', aok, srem_list, 1000) end
return out`,
);
