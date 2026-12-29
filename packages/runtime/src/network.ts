import {
  UpstreamPreDispatchError,
  type CancelRegistrar,
  type FastUpstreamResult,
} from "@gateway/contracts";
import {
  isValidHttpHeaderName,
  isValidHttpHeaderValue,
  type Http1Target,
} from "./bun-http1-codec.ts";
import { DEFAULT_DIAL_QUEUE_WAIT_MS, type DialLimits } from "./dial-scheduler.ts";
import {
  createDnsResolver,
  defaultDnsResolve,
  type DnsAddress,
  type DnsLookupFn,
} from "./dns-resolver.ts";
import { createHttpPool, type PinnedRequestInit } from "./http-pool.ts";
import { isForbiddenPrivateHostname } from "./ip.ts";
import {
  getCachedPinnedUrl,
  isPermittedUpstreamAddress,
  pinAddress,
  pinnedRequest,
  readUrlMeta,
  resolveUpstreamOrigin,
  runWithTransientTlsRetry,
  useAddresses,
  type DispatchInit,
  type FetchInit,
  type UpstreamOrigin,
} from "./upstream-origin.ts";

export { isValidHttpHeaderName, isValidHttpHeaderValue };

function buildFallbackTargets(
  addresses: readonly DnsAddress[],
  port: number,
  excludeIndex: number,
  fromIndex = 0,
): Http1Target[] | undefined {
  if (addresses.length <= 1) return undefined;
  const out: Http1Target[] = [];
  for (let i = fromIndex; i < addresses.length; i++) {
    if (i === excludeIndex) continue;
    out.push({ hostname: addresses[i]!.address, port });
  }
  return out.length > 0 ? out : undefined;
}

function resolveOriginPort(url: URL): number {
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

const EMPTY_CIDRS: readonly string[] = Object.freeze([]);

function cidrsMatch(cached: readonly string[], current: readonly string[]): boolean {
  if (cached === current) return true;
  const len = current.length;
  if (cached.length !== len) return false;
  for (let i = 0; i < len; i++) {
    if (cached[i] !== current[i]) return false;
  }
  return true;
}

function freezeCidrsSnapshot(cidrs: readonly string[]): readonly string[] {
  if (cidrs.length === 0) return EMPTY_CIDRS;
  return Object.isFrozen(cidrs) ? cidrs : Object.freeze([...cidrs]);
}

export type TransportOptions = {
  dnsCacheTtlMs?: number;
  dnsCacheMaxEntries?: number;
  dnsLookup?: DnsLookupFn;
  dial?: DialLimits;
  maxQueued?: number;
  maxQueueBytes?: number;
  maxIdle?: number;
  dialConcurrency?: number;
  dialRatePerSec?: number;
  dialMaxQueued?: number;
};

export type PreparedDispatch = {
  fetchFast(init: FetchInit): Promise<FastUpstreamResult>;
  release(): void;
};

function createPreparedDispatch(
  outbound: { release(): void },
  send: (request: FetchInit) => Promise<FastUpstreamResult>,
): PreparedDispatch {
  let available = true;
  return {
    async fetchFast(request) {
      if (!available)
        throw new UpstreamPreDispatchError("upstream_not_dispatched", "Dispatch unavailable");
      available = false;
      try {
        if (request.body instanceof ReadableStream) {
          throw new TypeError("Prepared dispatch requires a buffered request body");
        }
        return await send(request);
      } finally {
        outbound.release();
      }
    },
    release() {
      available = false;
      outbound.release();
    },
  };
}

export function createTransport(maxConnections = 1024, options: TransportOptions = {}) {
  const pool = createHttpPool(maxConnections, options);
  const dns = createDnsResolver(options);
  const fallbackBudget = options.dial?.maxQueueWaitMs ?? DEFAULT_DIAL_QUEUE_WAIT_MS;
  return {
    tryPrepareDispatchSync(
      url: URL,
      allowPrivate: boolean,
      privateCidrs: readonly string[] = EMPTY_CIDRS,
    ): PreparedDispatch | null {
      const meta = readUrlMeta(url);
      if (meta.unsafe) return null;
      if (!allowPrivate && !meta.ipFamily && isForbiddenPrivateHostname(meta.hostname)) return null;
      let ordered: DnsAddress[];
      if (meta.literalAddresses) {
        const entry = meta.literalAddresses[0]!;
        if (!entry.family || entry.address.includes("%")) return null;
        if (!isPermittedUpstreamAddress(meta.protocol, entry.address, allowPrivate, privateCidrs)) {
          return null;
        }
        ordered = meta.literalAddresses;
      } else {
        const cached = dns.peekCachedEntry(meta.hostname);
        if (!cached || !cached.valid || cached.ordered.length === 0) return null;
        let policy = cached.lastPolicy;
        if (
          !policy ||
          policy.protocol !== meta.protocol ||
          policy.allowPrivate !== allowPrivate ||
          !cidrsMatch(policy.privateCidrs, privateCidrs)
        ) {
          let permitted = true;
          for (let i = 0; i < cached.ordered.length; i++) {
            if (
              !isPermittedUpstreamAddress(
                meta.protocol,
                cached.ordered[i]!.address,
                allowPrivate,
                privateCidrs,
              )
            ) {
              permitted = false;
              break;
            }
          }
          policy = {
            protocol: meta.protocol,
            allowPrivate,
            privateCidrs: freezeCidrsSnapshot(privateCidrs),
            cidrCount: privateCidrs.length,
            permitted,
          };
          cached.lastPolicy = policy;
        }
        if (!policy.permitted) return null;
        ordered = cached.ordered;
      }
      const secure = meta.protocol === "https:";
      let outbound: ReturnType<typeof pool.tryReserveSync> = null;
      let selectedIndex = -1;
      for (let i = 0; i < ordered.length; i++) {
        const reserved = pool.tryReserveSync(ordered[i]!.address, meta.port, meta.tls, secure);
        if (reserved) {
          outbound = reserved;
          selectedIndex = i;
          break;
        }
      }
      if (!outbound) return null;
      const origin: UpstreamOrigin = {
        url: meta.url,
        host: meta.host,
        addresses: ordered,
        tls: meta.tls,
        ipLiteral: Boolean(meta.ipFamily),
      };
      const pinnedUrl = getCachedPinnedUrl(meta, ordered[selectedIndex]!);
      return createPreparedDispatch(outbound, (request) => {
        const sendInit = pinnedRequest(origin, request);
        if (ordered.length === 1) {
          if (!origin.tls) {
            sendInit.outbound = outbound;
            return pool.sendFast(pinnedUrl, sendInit);
          }
          return runWithTransientTlsRetry(
            sendInit,
            (attemptInit, retry) => {
              if (retry) {
                delete attemptInit.outbound;
                return pool.sendFast(pinnedUrl, attemptInit);
              }
              attemptInit.outbound = outbound;
              return pool.sendFast(pinnedUrl, attemptInit);
            },
            () => outbound.release(),
          );
        }
        const fallbackTargets = buildFallbackTargets(ordered, meta.port, selectedIndex);
        sendInit.outbound = outbound;
        if (fallbackTargets) sendInit.fallbackTargets = fallbackTargets;
        return pool.sendFast(pinnedUrl, sendInit);
      });
    },
    async prepareDispatch(
      url: URL,
      bytes: number,
      init: DispatchInit,
      allowPrivate: boolean,
      privateCidrs: readonly string[] = EMPTY_CIDRS,
    ): Promise<PreparedDispatch> {
      const cancel = init.onCancelRegister ? new AbortController() : null;
      const detach = cancel && init.onCancelRegister?.((reason) => cancel.abort(reason));
      const admission = cancel
        ? {
            ...(init.dispatchDeadline === undefined
              ? {}
              : { dispatchDeadline: init.dispatchDeadline }),
            signal: init.signal ? AbortSignal.any([init.signal, cancel.signal]) : cancel.signal,
            ...(init.onTiming ? { onTiming: init.onTiming } : {}),
          }
        : init;
      const { origin, outbound, selectedIndex } = await (async () => {
        try {
          const origin = await resolveUpstreamOrigin(
            url,
            admission,
            allowPrivate,
            privateCidrs,
            dns.resolve,
          );
          const { outbound, index } = await useAddresses(
            origin,
            admission,
            fallbackBudget,
            async (target, attempt, index) => ({
              outbound: await pool.reserve(target, origin.tls, bytes, attempt),
              index,
            }),
          );
          if (admission.signal?.aborted) {
            outbound.release();
            throw new UpstreamPreDispatchError(
              "upstream_not_dispatched",
              "Upstream dispatch cancelled",
            );
          }
          return { origin, outbound, selectedIndex: index };
        } finally {
          detach?.();
        }
      })();
      return createPreparedDispatch(outbound, (request) => {
        const sendInit = pinnedRequest(origin, request);
        const fallbackTargets = buildFallbackTargets(
          origin.addresses,
          resolveOriginPort(origin.url),
          selectedIndex,
          selectedIndex + 1,
        );
        if (fallbackTargets) {
          sendInit.outbound = outbound;
          sendInit.fallbackTargets = fallbackTargets;
          return pool.sendFast(pinAddress(origin, origin.addresses[selectedIndex]!), sendInit);
        }
        return useAddresses(
          origin,
          sendInit,
          fallbackBudget,
          async (pinned, init, index, retry) => {
            if (retry || index !== selectedIndex) return pool.sendFast(pinned, init);
            try {
              return await pool.sendFast(pinned, { ...init, outbound });
            } finally {
              outbound.release();
            }
          },
          selectedIndex,
        );
      });
    },
    async fetch(
      url: URL,
      init: FetchInit,
      allowPrivate: boolean,
      privateCidrs: readonly string[] = EMPTY_CIDRS,
    ) {
      const origin = await resolveUpstreamOrigin(
        url,
        init,
        allowPrivate,
        privateCidrs,
        dns.resolve,
      );
      const sendInit = pinnedRequest(origin, init);
      if (origin.addresses.length > 1 && !(sendInit.body instanceof ReadableStream)) {
        const fallbackTargets = buildFallbackTargets(
          origin.addresses,
          resolveOriginPort(origin.url),
          0,
          1,
        );
        if (fallbackTargets) {
          sendInit.fallbackTargets = fallbackTargets;
          return pool.send(pinAddress(origin, origin.addresses[0]!), sendInit);
        }
      }
      return useAddresses(origin, sendInit, fallbackBudget, pool.send);
    },
    async fetchFast(
      url: URL,
      init: FetchInit,
      allowPrivate: boolean,
      privateCidrs: readonly string[] = EMPTY_CIDRS,
    ): Promise<FastUpstreamResult> {
      const origin = await resolveUpstreamOrigin(
        url,
        init,
        allowPrivate,
        privateCidrs,
        dns.resolve,
      );
      const sendInit = pinnedRequest(origin, init);
      if (origin.addresses.length > 1 && !(sendInit.body instanceof ReadableStream)) {
        const fallbackTargets = buildFallbackTargets(
          origin.addresses,
          resolveOriginPort(origin.url),
          0,
          1,
        );
        if (fallbackTargets) {
          sendInit.fallbackTargets = fallbackTargets;
          return pool.sendFast(pinAddress(origin, origin.addresses[0]!), sendInit);
        }
      }
      return useAddresses(origin, sendInit, fallbackBudget, pool.sendFast);
    },
    close() {
      dns.clear();
      pool.close();
    },
  };
}

export async function safeFetch(
  url: URL,
  init: RequestInit &
    Pick<PinnedRequestInit, "dispatchDeadline" | "headersValidated" | "onCancelRegister">,
  allowPrivate: boolean,
  privateCidrs: readonly string[] = EMPTY_CIDRS,
  send: (url: URL, init: PinnedRequestInit) => Promise<Response> = fetch,
  resolveDns: (
    hostname: string,
    signal?: AbortSignal | null,
    onCancelRegister?: CancelRegistrar,
    dispatchDeadline?: number,
  ) => Promise<DnsAddress[]> = defaultDnsResolve,
): Promise<Response> {
  const origin = await resolveUpstreamOrigin(url, init, allowPrivate, privateCidrs, resolveDns);
  const first = pinAddress(origin, origin.addresses[0]!);
  return send(first, pinnedRequest(origin, init));
}
