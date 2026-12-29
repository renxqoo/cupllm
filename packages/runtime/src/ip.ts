import { BlockList, isIP } from "node:net";
import { GatewayError } from "@gateway/contracts";

const IPV4_MAPPED_PREFIX = 0xffffn;

function strictIpFamily(address: string): 0 | 4 | 6 {
  if (address.includes("%")) return 0;
  return isIP(address) as 0 | 4 | 6;
}

function parseIpv4ToBigInt(address: string): bigint {
  let out = 0n;
  for (const part of address.split(".")) {
    out = (out << 8n) | BigInt(Number(part));
  }
  return out;
}

function parseIpv6ToBigInt(address: string): bigint {
  let normalized = address;
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4ToBigInt(normalized.slice(lastColon + 1));
    const hi = Number((v4 >> 16n) & 0xffffn).toString(16);
    const lo = Number(v4 & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill("0"), ...right];
  let out = 0n;
  for (const group of groups) {
    out = (out << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return out;
}

function formatIpv4FromBigInt(value: bigint): string {
  const n = Number(value & 0xffffffffn);
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  if (strictIpFamily(trimmed) !== 6) return trimmed;
  const value = parseIpv6ToBigInt(trimmed);
  if (value >> 32n === IPV4_MAPPED_PREFIX) {
    return formatIpv4FromBigInt(value);
  }
  return trimmed;
}

export function addressBlock(address: string): string {
  const normalized = normalizeAddress(address);
  if (strictIpFamily(normalized) !== 6) return normalized;
  return `${(parseIpv6ToBigInt(normalized) >> 64n).toString(16)}::/64`;
}

export function validateCidr(value: string): string {
  const trimmed = value.trim();
  const parts = trimmed.split("/");
  const rawAddress = (parts[0] ?? "").trim();
  const rawFamily = strictIpFamily(rawAddress);
  const rawBits = rawFamily === 4 ? 32 : 128;
  const rawPrefix = parts[1] === undefined ? rawBits : Number(parts[1]);
  if (
    !rawFamily ||
    parts.length > 2 ||
    !Number.isInteger(rawPrefix) ||
    rawPrefix < 0 ||
    rawPrefix > rawBits ||
    (parts[1] !== undefined && !/^\d{1,3}$/.test(parts[1]))
  )
    throw new GatewayError(400, "invalid_cidr", "IP ranges require valid IPv4 or IPv6 CIDRs");
  if (rawFamily === 6) {
    const parsed = parseIpv6ToBigInt(rawAddress);
    if (parsed >> 32n === IPV4_MAPPED_PREFIX && rawPrefix >= 96) {
      return `${formatIpv4FromBigInt(parsed)}/${rawPrefix - 96}`;
    }
  }
  return `${rawAddress}/${rawPrefix}`;
}
export function normalizeCidrList(values: readonly string[], maxEntries = 128): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const normalized = validateCidr(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length > maxEntries) {
      throw new GatewayError(
        400,
        "invalid_cidr",
        `IP allowlist cannot exceed ${maxEntries} distinct CIDR entries`,
      );
    }
  }
  return out;
}
type AddressFamily = "ipv4" | "ipv6";
type CidrMatcher = Record<AddressFamily, BlockList>;
type RangeMatcherEntry = {
  readonly matcher: CidrMatcher;
  readonly frozen: boolean;
  readonly snapshot: readonly string[] | null;
};
const familyOf = (address: string): AddressFamily =>
  strictIpFamily(address) === 4 ? "ipv4" : "ipv6";
const matchers = new Map<string, CidrMatcher>();
const rangeMatchers = new WeakMap<readonly string[], RangeMatcherEntry>();

function snapshotMatches(snapshot: readonly string[], ranges: readonly string[]): boolean {
  const len = ranges.length;
  if (snapshot.length !== len) return false;
  for (let i = 0; i < len; i++) {
    if (snapshot[i] !== ranges[i]) return false;
  }
  return true;
}

function resolveCidrMatcher(ranges: readonly string[]): CidrMatcher {
  const cached = rangeMatchers.get(ranges);
  if (cached) {
    if (cached.frozen) return cached.matcher;
    if (cached.snapshot && snapshotMatches(cached.snapshot, ranges)) {
      return cached.matcher;
    }
  }
  const key = ranges.join("\0");
  let matcher = matchers.get(key);
  if (!matcher) {
    matcher = { ipv4: new BlockList(), ipv6: new BlockList() };
    for (let i = 0; i < ranges.length; i++) {
      const [base, prefix] = validateCidr(ranges[i]!).split("/");
      const family = familyOf(base!);
      matcher[family].addSubnet(base!, Number(prefix), family);
    }
    if (matchers.size > 10000) matchers.clear();
    matchers.set(key, matcher);
  }
  const frozen = Object.isFrozen(ranges);
  rangeMatchers.set(ranges, {
    matcher,
    frozen,
    snapshot: frozen ? null : [...ranges],
  });
  return matcher;
}

export function inCidrs(address: string, ranges: readonly string[]): boolean {
  if (ranges.length === 0) return false;
  const len = address.length;
  let normalized =
    len > 0 && (address.charCodeAt(0) <= 32 || address.charCodeAt(len - 1) <= 32)
      ? address.trim()
      : address;
  let fam = strictIpFamily(normalized);
  if (fam === 0) return false;
  if (fam === 6) {
    const value = parseIpv6ToBigInt(normalized);
    if (value >> 32n === IPV4_MAPPED_PREFIX) {
      normalized = formatIpv4FromBigInt(value);
      fam = 4;
    }
  }
  const matcher = resolveCidrMatcher(ranges);
  return fam === 4
    ? matcher.ipv4.check(normalized, "ipv4")
    : matcher.ipv6.check(normalized, "ipv6");
}
export function clientAddress(
  peer: string | undefined,
  forwarded: string | null,
  trusted: readonly string[],
  realIp?: string | null,
): string | undefined {
  if (!peer) return undefined;
  peer = normalizeAddress(peer);
  if (!strictIpFamily(peer)) return undefined;
  if (!trusted.length || !inCidrs(peer, trusted)) return peer;
  if (forwarded && forwarded.trim().length > 0) {
    const parts = forwarded.split(",");
    let current = peer;
    let hops = 0;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!inCidrs(current, trusted)) break;
      hops += 1;
      if (hops > 32) {
        throw new GatewayError(400, "invalid_forwarded_ip", "Invalid trusted proxy address chain");
      }
      const hop = normalizeAddress(parts[i]!);
      if (!strictIpFamily(hop)) {
        throw new GatewayError(400, "invalid_forwarded_ip", "Invalid trusted proxy address chain");
      }
      current = hop;
    }
    return current;
  }
  if (realIp && realIp.trim().length > 0) {
    const candidate = normalizeAddress(realIp);
    if (!strictIpFamily(candidate)) {
      throw new GatewayError(400, "invalid_forwarded_ip", "Invalid trusted proxy address chain");
    }
    return candidate;
  }
  return peer;
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(address, prefix, "ipv4");

const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:2::", 48],
  ["2001:db8::", 32],
  ["2001:10::", 28],
  ["2001:20::", 28],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  blockedV6.addSubnet(address, prefix, "ipv6");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function parseCidrBounds(cidr: string): {
  readonly family: 4 | 6;
  readonly prefix: number;
  readonly bits: number;
  readonly value: bigint;
} {
  const [address, prefixStr] = validateCidr(cidr).split("/");
  const family = strictIpFamily(address!) === 4 ? 4 : 6;
  const bits = family === 4 ? 32 : 128;
  const prefix = Number(prefixStr);
  const value = family === 4 ? parseIpv4ToBigInt(address!) : parseIpv6ToBigInt(address!);
  return { family, prefix, bits, value };
}

export function isCidrSubset(candidate: string, allowed: string): boolean {
  const c = parseCidrBounds(candidate);
  const a = parseCidrBounds(allowed);
  if (c.family !== a.family || c.prefix < a.prefix) return false;
  if (a.prefix === 0) return true;
  const shift = BigInt(c.bits - a.prefix);
  return c.value >> shift === a.value >> shift;
}

export function isCidrListSubset(
  candidates: readonly string[],
  existing: readonly string[],
): boolean {
  if (existing.length === 0) return true;
  if (candidates.length === 0) return false;
  const normalizedExisting = normalizeCidrList(existing, 128);
  const normalizedCandidates = normalizeCidrList(candidates, 128);
  return normalizedCandidates.every((candidate) =>
    normalizedExisting.some((parent) => isCidrSubset(candidate, parent)),
  );
}

export function normalizeHostnameForSsrf(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, "")
    .trim()
    .toLowerCase()
    .replace(/\.+$/, "");
}

export function isForbiddenPrivateHostname(hostname: string): boolean {
  const host = normalizeHostnameForSsrf(hostname);
  if (!host) return true;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    host.endsWith(".home.arpa")
  );
}

export function isPublicAddress(address: string): boolean {
  const fam = strictIpFamily(address);
  if (fam === 4) return !blocked.check(address, "ipv4");
  return fam === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}
