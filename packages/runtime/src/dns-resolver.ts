import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { UpstreamPreDispatchError, type CancelRegistrar } from "@gateway/contracts";

export type DnsAddress = { address: string; family: number };
export type DnsLookupFn = (hostname: string) => Promise<DnsAddress[]>;
export type ResolveDns = (
  hostname: string,
  signal?: AbortSignal | null,
  onCancelRegister?: CancelRegistrar,
  dispatchDeadline?: number,
) => Promise<DnsAddress[]>;

export type DnsResolverOptions = {
  dnsCacheTtlMs?: number;
  dnsCacheMaxEntries?: number;
  dnsLookup?: DnsLookupFn;
};

export type DnsPolicyVerdict = {
  readonly protocol: string;
  readonly allowPrivate: boolean;
  readonly privateCidrs: readonly string[];
  readonly cidrCount: number;
  readonly permitted: boolean;
};

export type CachedDnsEntry = {
  readonly addresses: DnsAddress[];
  readonly ordered: DnsAddress[];
  readonly valid: boolean;
  readonly expiresAt: number;
  lastPolicy?: DnsPolicyVerdict;
};

function validateAndOrderDnsAddresses(addresses: DnsAddress[]): {
  readonly valid: boolean;
  readonly ordered: DnsAddress[];
} {
  if (addresses.length === 0) return { valid: false, ordered: addresses };
  for (let i = 0; i < addresses.length; i++) {
    const entry = addresses[i]!;
    if (!entry.family || entry.address.includes("%") || isIP(entry.address) !== entry.family) {
      return { valid: false, ordered: addresses };
    }
  }
  if (addresses.length === 1) return { valid: true, ordered: addresses };
  const seen = new Set<string>();
  const ordered: DnsAddress[] = [];
  for (let i = 0; i < addresses.length; i++) {
    const entry = addresses[i]!;
    if (entry.family === 4 && !seen.has(entry.address)) {
      seen.add(entry.address);
      ordered.push(entry);
    }
  }
  for (let i = 0; i < addresses.length; i++) {
    const entry = addresses[i]!;
    if (entry.family === 6 && !seen.has(entry.address)) {
      seen.add(entry.address);
      ordered.push(entry);
    }
  }
  return { valid: true, ordered };
}

export function awaitDnsWithCancel(
  pending: Promise<DnsAddress[]>,
  signal?: AbortSignal | null,
  onCancelRegister?: CancelRegistrar,
  dispatchDeadline?: number,
): Promise<DnsAddress[]> {
  if (!signal && !onCancelRegister && dispatchDeadline === undefined) {
    return pending.catch(() => {
      throw new UpstreamPreDispatchError("upstream_dns", "Upstream address lookup failed");
    });
  }
  return new Promise<DnsAddress[]>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let detachCancel: (() => void) | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) signal.removeEventListener("abort", onSignalAbort);
      if (detachCancel) {
        const detach = detachCancel;
        detachCancel = undefined;
        detach();
      }
    };
    const abort = (timedOut = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new UpstreamPreDispatchError(
          "upstream_not_dispatched",
          timedOut
            ? "Upstream DNS lookup timed out before dispatch"
            : "Upstream request cancelled before dispatch",
        ),
      );
    };
    const onSignalAbort = () => abort(false);
    if (signal) signal.addEventListener("abort", onSignalAbort, { once: true });
    if (onCancelRegister) {
      const detach = onCancelRegister(() => abort(false));
      if (settled) {
        detach();
        return;
      }
      detachCancel = detach;
    }
    if (signal?.aborted) {
      abort(false);
      return;
    }
    if (dispatchDeadline !== undefined) {
      const remaining = dispatchDeadline - performance.now();
      if (!(remaining > 0)) {
        abort(true);
        return;
      }
      timer = setTimeout(() => abort(true), remaining);
    }
    pending.then(
      (addresses) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(addresses);
      },
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new UpstreamPreDispatchError("upstream_dns", "Upstream address lookup failed"));
      },
    );
  });
}

export function defaultDnsResolve(
  hostname: string,
  signal?: AbortSignal | null,
  onCancelRegister?: CancelRegistrar,
  dispatchDeadline?: number,
): Promise<DnsAddress[]> {
  return awaitDnsWithCancel(
    lookup(hostname, { all: true }) as Promise<DnsAddress[]>,
    signal,
    onCancelRegister,
    dispatchDeadline,
  );
}

export function createDnsResolver(options: DnsResolverOptions = {}) {
  const ttlMs = options.dnsCacheTtlMs ?? 5_000;
  const maxEntries = options.dnsCacheMaxEntries ?? 1024;
  const lookupFn: DnsLookupFn =
    options.dnsLookup ??
    ((hostname: string) => lookup(hostname, { all: true }) as Promise<DnsAddress[]>);
  const cache = new Map<string, CachedDnsEntry>();
  const inFlight = new Map<string, Promise<DnsAddress[]>>();

  return {
    peekCachedEntry(hostname: string): CachedDnsEntry | undefined {
      if (ttlMs <= 0) return undefined;
      const hit = cache.get(hostname);
      if (!hit) return undefined;
      if (hit.expiresAt > performance.now()) return hit;
      cache.delete(hostname);
      return undefined;
    },
    peekCached(hostname: string): DnsAddress[] | undefined {
      return this.peekCachedEntry(hostname)?.addresses;
    },
    resolve(
      hostname: string,
      signal?: AbortSignal | null,
      onCancelRegister?: CancelRegistrar,
      dispatchDeadline?: number,
    ): Promise<DnsAddress[]> {
      if (ttlMs > 0) {
        const now = performance.now();
        const hit = cache.get(hostname);
        if (hit) {
          if (hit.expiresAt > now) {
            if (cache.size >= maxEntries / 2) {
              cache.delete(hostname);
              cache.set(hostname, hit);
            }
            return Promise.resolve(hit.addresses);
          }
          cache.delete(hostname);
        }
      }
      let pending = inFlight.get(hostname);
      if (!pending) {
        pending = lookupFn(hostname)
          .then((addresses) => {
            if (ttlMs > 0 && addresses.length > 0) {
              if (cache.size >= maxEntries) {
                const oldest = cache.keys().next().value;
                if (oldest !== undefined) cache.delete(oldest);
              }
              const { valid, ordered } = validateAndOrderDnsAddresses(addresses);
              cache.set(hostname, {
                addresses,
                ordered,
                valid,
                expiresAt: performance.now() + ttlMs,
              });
            }
            return addresses;
          })
          .finally(() => {
            inFlight.delete(hostname);
          });
        inFlight.set(hostname, pending);
      }
      return awaitDnsWithCancel(pending, signal, onCancelRegister, dispatchDeadline);
    },
    clear() {
      cache.clear();
    },
  };
}
