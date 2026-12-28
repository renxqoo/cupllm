import type { PricingSnapshotSummary } from "@gateway/db";
import type { SQL } from "bun";
import * as B from "./types.ts";

const MAX_SNAPSHOT_CACHE_SIZE = 8_192;
const SNAPSHOT_PROMOTE_THRESHOLD = MAX_SNAPSHOT_CACHE_SIZE >> 1;
const MAX_FAST_DIGEST_CACHE_SIZE = 8_192;
const FAST_DIGEST_PROMOTE_THRESHOLD = MAX_FAST_DIGEST_CACHE_SIZE >> 1;
const snapshotCacheByDb = new WeakMap<SQL, Map<string, number>>();
const fastDigestCache = new Map<
  string,
  { readonly digestHex: string; readonly canonical: string }
>();

function getCache(db: SQL): Map<string, number> {
  let cache = snapshotCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    snapshotCacheByDb.set(db, cache);
  }
  return cache;
}

function hasControlSep(value: string): boolean {
  return value.includes("\x1f") || value.includes("\x1e") || value.includes("\x00");
}

function tryBuildFastKey(snap: PricingSnapshotSummary): string | null {
  let rc: string | undefined;
  let sc: string | undefined;
  let fx: string | undefined;
  let tier: number | undefined;
  let mods: string[] | undefined;
  for (const key in snap) {
    if (!Object.prototype.hasOwnProperty.call(snap, key)) continue;
    const val = snap[key];
    if (val === undefined) continue;
    if (key === "rc") {
      if (typeof val !== "string" || hasControlSep(val)) return null;
      rc = val;
    } else if (key === "sc") {
      if (typeof val !== "string" || hasControlSep(val)) return null;
      sc = val;
    } else if (key === "fx") {
      if (typeof val !== "string" || hasControlSep(val)) return null;
      fx = val;
    } else if (key === "tier") {
      if (typeof val !== "number" || !Number.isFinite(val)) return null;
      tier = val;
    } else if (key === "mods") {
      if (!Array.isArray(val)) return null;
      for (let j = 0; j < val.length; j++) {
        const entry = val[j];
        if (typeof entry !== "string" || hasControlSep(entry)) return null;
      }
      mods = val as string[];
    } else {
      return null;
    }
  }
  const tierPart = tier === undefined ? "\x00" : tier === 0 ? "0" : String(tier);
  const modsPart = mods === undefined ? "\x00" : `${mods.length}\x1e${mods.join("\x1e")}`;
  return `${rc ?? "\x00"}\x1f${sc ?? "\x00"}\x1f${fx ?? "\x00"}\x1f${tierPart}\x1f${modsPart}`;
}

function resolveSnapshotDigest(snap: PricingSnapshotSummary): {
  readonly digestHex: string;
  readonly canonical: string;
} {
  const fastKey = tryBuildFastKey(snap);
  if (fastKey !== null) {
    const hit = fastDigestCache.get(fastKey);
    if (hit !== undefined) {
      if (fastDigestCache.size >= FAST_DIGEST_PROMOTE_THRESHOLD) {
        fastDigestCache.delete(fastKey);
        fastDigestCache.set(fastKey, hit);
      }
      return hit;
    }
    const canonical = stableJson(snap);
    const entry = { digestHex: B.sha256Hex(canonical), canonical };
    if (fastDigestCache.size >= MAX_FAST_DIGEST_CACHE_SIZE) {
      const oldest = fastDigestCache.keys().next().value;
      if (oldest !== undefined) fastDigestCache.delete(oldest);
    }
    fastDigestCache.set(fastKey, entry);
    return entry;
  }
  const canonical = stableJson(snap);
  return { digestHex: B.sha256Hex(canonical), canonical };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort(B.cmpAsc);
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${stableJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export type PreparedPricingSnapshots = {
  readonly itemDigests: readonly (string | null)[];
  readonly resolved: Map<string, number>;
  readonly missing: Map<string, string>;
};

export function preparePricingSnapshots(
  db: SQL,
  items: readonly B.SettlementItem[],
): PreparedPricingSnapshots {
  const cache = getCache(db);
  const itemDigests: (string | null)[] = Array.from({ length: items.length }, () => null);
  const resolved = new Map<string, number>();
  const missing = new Map<string, string>();
  for (let i = 0; i < items.length; i++) {
    const snap: PricingSnapshotSummary | null | undefined = items[i]!.pricingSnapshot;
    if (!snap) continue;
    const { digestHex, canonical } = resolveSnapshotDigest(snap);
    itemDigests[i] = digestHex;
    const cached = cache.get(digestHex);
    if (cached !== undefined) {
      if (cache.size >= SNAPSHOT_PROMOTE_THRESHOLD) {
        cache.delete(digestHex);
        cache.set(digestHex, cached);
      }
      resolved.set(digestHex, cached);
    } else if (!missing.has(digestHex)) {
      missing.set(digestHex, canonical);
    }
  }
  return { itemDigests, resolved, missing };
}

export async function resolveMissingPricingSnapshotsInTx(
  tx: SQL,
  missing: ReadonlyMap<string, string>,
  resolved: Map<string, number>,
): Promise<[string, number][]> {
  if (missing.size === 0) return [];
  const entries = [...missing.entries()].sort(([a], [b]) => B.cmpAsc(a, b));
  const digests = entries.map(([d]) => d);
  const jsons = entries.map(([, j]) => j);
  const rows = await tx<{ digest_hex: string; id: number | string }[]>`
    INSERT INTO public.pricing_snapshots (digest, snapshot)
    SELECT decode(v.digest_hex, 'hex'), v.snapshot_txt::jsonb
    FROM UNNEST(${tx.array(digests, "TEXT")}, ${tx.array(jsons, "TEXT")}) AS v(digest_hex, snapshot_txt)
    ON CONFLICT (digest) DO UPDATE
      SET snapshot = public.pricing_snapshots.snapshot
    RETURNING encode(digest, 'hex') AS digest_hex, id
  `;
  const newlyResolved: [string, number][] = [];
  for (const r of rows) {
    const id = B.toNum(r.id, "pricing_snapshot_id");
    resolved.set(r.digest_hex, id);
    newlyResolved.push([r.digest_hex, id]);
  }
  return newlyResolved;
}

export function commitPricingSnapshotCache(
  db: SQL,
  newlyResolved: readonly [string, number][],
): void {
  if (!newlyResolved.length) return;
  const cache = getCache(db);
  for (const [digestHex, id] of newlyResolved) {
    if (cache.has(digestHex)) cache.delete(digestHex);
    cache.set(digestHex, id);
  }
  while (cache.size > MAX_SNAPSHOT_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}
