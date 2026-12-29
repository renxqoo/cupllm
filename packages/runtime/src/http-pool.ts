import {
  GatewayError,
  UpstreamPreDispatchError,
  type CancelRegistrar,
  type FastUpstreamResult,
  type UpstreamTimingObserver,
} from "@gateway/contracts";
import { createBunHttp1Pool, type Http1ExchangeOptions } from "./bun-http1.ts";
import {
  notDispatched,
  preDispatchTimeout,
  readUrlParts,
  type Http1Target,
  type OutboundReservation,
} from "./bun-http1-codec.ts";
import {
  createDialScheduler,
  resolveHttpPoolConfig,
  type HttpPoolOptions,
} from "./dial-scheduler.ts";
import { createNodeHttpFallback } from "./node-http-fallback.ts";
import { markUpstream } from "./transport-timing.ts";

export interface PinnedRequestInit extends RequestInit {
  tls?: { serverName?: string; rejectUnauthorized: true };
  proxy?: false;
  dispatchDeadline?: number;
  headersValidated?: boolean;
  onCancelRegister?: CancelRegistrar;
  onTiming?: UpstreamTimingObserver;
  outbound?: PreparedExchange;
  fallbackTargets?: readonly Http1Target[];
}

type PreparedExchange = {
  connection: OutboundReservation;
  takeSlot(): (() => void) | undefined;
  release(): void;
};

function toPlainHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [k, v] of input) out[k.toLowerCase()] = v;
    return out;
  }
  for (const k in input) {
    const v = input[k];
    if (v !== undefined) out[k.toLowerCase()] = v;
  }
  return out;
}

export function createHttpPool(maxConnections: number, poolOptions?: HttpPoolOptions) {
  const { maxIdle, maxQueued, maxQueueBytes, maxQueueWaitMs, dialMaxQueued, dialLimits } =
    resolveHttpPoolConfig(maxConnections, poolOptions);
  const dialScheduler = createDialScheduler(dialMaxQueued, dialLimits);
  const bunPlain = createBunHttp1Pool(maxIdle, dialScheduler);
  const nodeFallback = createNodeHttpFallback({
    maxConnections,
    maxIdle,
    dialScheduler,
  });
  const httpSlots = { inUse: 0, waiting: new Map<() => void, () => void>() };
  const httpsSlots = { inUse: 0, waiting: new Map<() => void, () => void>() };
  const maxSlotQueueBytes = maxQueueBytes;
  const maxSlotQueueWait = maxQueueWaitMs;
  let slotQueueBytes = 0;
  let closed = false;

  const expired = (init: PinnedRequestInit) =>
    init.dispatchDeadline !== undefined && performance.now() >= init.dispatchDeadline;

  async function acquireSlot(secureRequest: boolean, init: PinnedRequestInit, bytes: number) {
    if (closed || init.signal?.aborted) {
      throw notDispatched("Upstream request cancelled while waiting for a connection slot");
    }
    if (expired(init)) {
      throw notDispatched("Upstream connection slot wait timed out before dispatch");
    }
    const slots = secureRequest ? httpsSlots : httpSlots;
    const release = () => {
      const next = slots.waiting.values().next().value;
      if (!closed && next) next();
      else slots.inUse--;
    };

    if (slots.inUse < maxConnections) {
      slots.inUse++;
    } else {
      const capacity = () =>
        new UpstreamPreDispatchError(
          "upstream_capacity",
          "Upstream connection wait queue capacity exceeded",
        );
      if (slots.waiting.size >= maxQueued || bytes > maxSlotQueueBytes - slotQueueBytes) {
        throw capacity();
      }
      markUpstream(init.onTiming, "wait_start");
      await new Promise<void>((resolve, reject) => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let detachCancel: (() => void) | undefined;
        const remove = () => {
          if (!slots.waiting.delete(abortCancel)) return false;
          slotQueueBytes -= bytes;
          clearTimeout(deadline);
          init.signal?.removeEventListener("abort", abortCancel);
          detachCancel?.();
          detachCancel = undefined;
          return true;
        };
        const abortCancel = () => {
          if (remove()) {
            reject(notDispatched("Upstream request cancelled while waiting for a connection slot"));
          }
        };
        const abortTimeout = () => {
          if (remove()) {
            reject(notDispatched("Upstream connection slot wait timed out before dispatch"));
          }
        };
        slots.waiting.set(abortCancel, () => {
          remove();
          resolve();
        });
        slotQueueBytes += bytes;
        init.signal?.addEventListener("abort", abortCancel, { once: true });
        if (init.onCancelRegister) {
          detachCancel = init.onCancelRegister(abortCancel);
          if (!slots.waiting.has(abortCancel)) {
            detachCancel();
            return;
          }
        }
        const remaining = (init.dispatchDeadline ?? Infinity) - performance.now();
        deadline = setTimeout(
          () => {
            if (remaining <= maxSlotQueueWait) abortTimeout();
            else if (remove()) reject(capacity());
          },
          Math.min(maxSlotQueueWait, Math.max(0, remaining)),
        );
        deadline.unref();
        if (init.signal?.aborted) abortCancel();
        else if (expired(init)) abortTimeout();
      }).finally(() => markUpstream(init.onTiming, "wait_end"));
    }

    return release;
  }

  async function sendInternal(
    url: URL,
    init: PinnedRequestInit,
    fastMode: boolean,
  ): Promise<FastUpstreamResult> {
    if (closed)
      throw new GatewayError(503, "upstream_transport_closed", "Upstream transport is closed");
    if (init.signal?.aborted) {
      throw notDispatched("Upstream request cancelled before obtaining a connection");
    }
    if (expired(init)) throw preDispatchTimeout("connect");
    const parts = readUrlParts(url);
    const secureRequest = parts.secure;
    let release: (() => void) | undefined;
    if (init.outbound) {
      release = init.outbound.takeSlot();
    } else {
      const body = init.body;
      const bytes =
        typeof body === "string"
          ? Buffer.byteLength(body)
          : body instanceof Blob
            ? body.size
            : body instanceof ArrayBuffer || ArrayBuffer.isView(body)
              ? body.byteLength
              : 0;
      release = await acquireSlot(secureRequest, init, bytes);
    }
    if (!release) throw notDispatched();

    let releaseOnClose = false;
    try {
      if (!init.outbound && (closed || init.signal?.aborted)) {
        throw notDispatched("Upstream request cancelled before obtaining a connection");
      }
      if (!init.outbound && expired(init)) throw preDispatchTimeout("connect");
      const method = (init.method ?? "GET").toUpperCase();
      const headersValidated =
        Boolean(init.headersValidated) &&
        !(init.headers instanceof Headers) &&
        !Array.isArray(init.headers) &&
        typeof init.headers === "object" &&
        init.headers !== null;
      const input = init.body;
      let bytes: string | Uint8Array | undefined;
      let streamBody: ReadableStream<Uint8Array> | null = null;
      if (typeof input === "string") bytes = input;
      else if (input instanceof URLSearchParams) bytes = input.toString();
      else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
      else if (ArrayBuffer.isView(input))
        bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (input instanceof Blob) bytes = new Uint8Array(await input.arrayBuffer());
      else if (input instanceof ReadableStream) streamBody = input;
      let plainHeaders: Record<string, string>;
      if (headersValidated) {
        const validated = init.headers as Record<string, string>;
        const needsHeaderMutation = !streamBody
          ? "transfer-encoding" in validated ||
            (bytes === undefined && "content-length" in validated)
          : bytes !== undefined;
        plainHeaders = needsHeaderMutation ? { ...validated } : validated;
      } else {
        plainHeaders = toPlainHeaders(init.headers);
      }
      if (!streamBody) {
        if ("transfer-encoding" in plainHeaders) delete plainHeaders["transfer-encoding"];
        if (bytes === undefined && "content-length" in plainHeaders)
          delete plainHeaders["content-length"];
      }
      const tls = init.tls;
      const serverName = typeof tls === "object" && tls ? tls.serverName : undefined;
      const { hostname, port, path } = parts;

      if (!streamBody) {
        const tlsOpts = secureRequest
          ? { rejectUnauthorized: true as const, ...(serverName ? { serverName } : {}) }
          : undefined;
        const exchangeOptions: Http1ExchangeOptions = {
          hostname,
          port,
          ...(init.fallbackTargets?.length ? { fallbackTargets: init.fallbackTargets } : {}),
          path,
          method,
          headers: plainHeaders,
          body: bytes,
          signal: init.signal ?? undefined,
          dispatchDeadline: init.dispatchDeadline,
          releaseSlot: release,
          tls: tlsOpts,
          headersValidated,
          onCancelRegister: init.onCancelRegister,
          outbound: init.outbound?.connection,
          timing: init.onTiming,
        };
        const promise = fastMode
          ? bunPlain.sendFast(exchangeOptions)
          : bunPlain
              .send(exchangeOptions)
              .then((response): FastUpstreamResult => ({ fast: false, response }));
        releaseOnClose = true;
        return await promise;
      }

      if (bytes !== undefined) {
        plainHeaders["content-length"] = String(
          typeof bytes === "string" ? Buffer.byteLength(bytes) : bytes.byteLength,
        );
      }

      const response = await nodeFallback.sendStream({
        url,
        parts,
        method,
        headers: plainHeaders,
        bytes,
        streamBody,
        serverName,
        init,
        release,
        onRequestStarted() {
          releaseOnClose = true;
        },
      });
      return { fast: false, response };
    } finally {
      if (!releaseOnClose) release();
    }
  }

  const wrapPrepared = (connection: OutboundReservation, release: () => void): PreparedExchange => {
    let available = true;
    return {
      connection,
      takeSlot() {
        if (!available) return undefined;
        available = false;
        return release;
      },
      release() {
        connection.release();
        if (!available) return;
        available = false;
        release();
      },
    };
  };

  return {
    tryReserveSync(
      host: string,
      port: number,
      tls: PinnedRequestInit["tls"],
      secureRequest: boolean,
    ): PreparedExchange | null {
      if (closed) return null;
      const slots = secureRequest ? httpsSlots : httpSlots;
      if (slots.inUse >= maxConnections) return null;
      const connection = bunPlain.tryReserveIdle(host, port, tls);
      if (!connection) return null;
      slots.inUse++;
      const release = () => {
        const next = slots.waiting.values().next().value;
        if (!closed && next) next();
        else slots.inUse--;
      };
      return wrapPrepared(connection, release);
    },

    async reserve(
      url: URL,
      tls: PinnedRequestInit["tls"],
      bytes: number,
      init: PinnedRequestInit,
    ): Promise<PreparedExchange> {
      const secureRequest = url.protocol === "https:";
      const release = await acquireSlot(secureRequest, init, bytes);
      try {
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const port = url.port ? Number(url.port) : secureRequest ? 443 : 80;
        let connection: OutboundReservation;
        markUpstream(init.onTiming, "wait_start");
        try {
          connection = await bunPlain.reserve(
            host,
            port,
            tls,
            bytes,
            init.signal,
            init.dispatchDeadline,
          );
        } finally {
          markUpstream(init.onTiming, "wait_end");
        }
        return wrapPrepared(connection, release);
      } catch (error) {
        release();
        throw error;
      }
    },

    async send(url: URL, init: PinnedRequestInit): Promise<Response> {
      const result = await sendInternal(url, init, false);
      if (!result.fast) return result.response;
      return new Response(result.body as BodyInit, {
        status: result.status,
        headers: result.headers,
      });
    },

    sendFast(url: URL, init: PinnedRequestInit): Promise<FastUpstreamResult> {
      return sendInternal(url, init, true);
    },

    close() {
      if (closed) return;
      closed = true;
      dialScheduler.close();
      for (const slots of [httpSlots, httpsSlots]) {
        for (const abort of slots.waiting.keys()) abort();
      }
      bunPlain.close();
      nodeFallback.close();
    },
  };
}
