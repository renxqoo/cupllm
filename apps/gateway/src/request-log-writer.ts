import type { RequestNotice } from "@gateway/contracts";
import {
  isPgContention,
  isPgUnavailable,
  reportSystemEvent,
  type InferenceLogAttempt,
} from "@gateway/db";
import type { SQL } from "bun";
import type { InferenceLogMode } from "./config.ts";
import type { GatewayMetrics } from "./metrics.ts";
import type { RequestLogSpool } from "./request-log-spool.ts";

const SPOOL_CHECK_MS = 5_000;

export type InferenceRequestLogEntry = {
  readonly request_id: string;
  readonly started_at: string;
  readonly charge_id: string | null;
  readonly organization_id: string | null;
  readonly api_key_id: string | null;
  readonly operation: string;
  readonly model_public_id: string;
  readonly channel_id: string | null;
  readonly http_status: number;
  readonly duration_ms: number;
  readonly ttft_ms: number | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly response_id: string | null;
  readonly app_referer: string | null;
  readonly app_title: string | null;
  readonly tags: readonly string[];
  readonly attempts: readonly InferenceLogAttempt[];
  readonly notices: readonly RequestNotice[];
};

export type RequestLogWriterOptions = {
  readonly db: SQL;
  readonly mode: InferenceLogMode;
  readonly metrics: GatewayMetrics;
  readonly spool?: RequestLogSpool | undefined;
  readonly maxSize?: number | undefined;
  readonly batchSize?: number | undefined;
  readonly flushIntervalMs?: number | undefined;
};

export type RequestLogWriter = {
  readonly mode: InferenceLogMode;
  enqueue(entry: InferenceRequestLogEntry): void;
  start(): void;
  flush(): Promise<void>;
  close(): Promise<void>;
  pendingCount(): number;
};

export function keepsRequestLog(
  mode: InferenceLogMode,
  entry: Pick<InferenceRequestLogEntry, "http_status" | "error_code" | "notices">,
): boolean {
  if (mode !== "errors_only") return mode !== "off";
  return (
    entry.http_status >= 400 ||
    entry.error_code !== null ||
    entry.notices.some(({ code }) => code !== "request_fields_dropped")
  );
}

function clampStatus(status: number): number {
  const truncated = Math.trunc(status);
  if (truncated < 100) return 500;
  if (truncated > 599) return 599;
  return truncated;
}

function cleanPgText(raw: string): string {
  return raw.replaceAll("\0", "").toWellFormed();
}

function truncateText(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = cleanPgText(raw).trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen).toWellFormed();
}

function sanitizeTags(tags: readonly string[]): string[] {
  if (tags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const trimmed = cleanPgText(tag).trim();
    if (!trimmed) continue;
    const bounded = trimmed.length <= 64 ? trimmed : trimmed.slice(0, 64).toWellFormed();
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    out.push(bounded);
    if (out.length >= 32) break;
  }
  return out;
}

function normalizeEntry(entry: InferenceRequestLogEntry): InferenceRequestLogEntry {
  return {
    request_id: cleanPgText(entry.request_id),
    started_at: entry.started_at,
    charge_id: entry.charge_id,
    organization_id: entry.organization_id,
    api_key_id: entry.api_key_id,
    operation: truncateText(entry.operation, 64) ?? "unknown",
    model_public_id: truncateText(entry.model_public_id, 150) ?? "unknown",
    channel_id: entry.channel_id,
    http_status: clampStatus(entry.http_status),
    duration_ms: Math.max(0, Math.trunc(entry.duration_ms)),
    ttft_ms: entry.ttft_ms !== null ? Math.max(0, Math.trunc(entry.ttft_ms)) : null,
    error_code: truncateText(entry.error_code, 128),
    error_message: truncateText(entry.error_message, 1000),
    response_id: truncateText(entry.response_id, 256),
    app_referer: truncateText(entry.app_referer, 1024),
    app_title: truncateText(entry.app_title, 256),
    tags: sanitizeTags(entry.tags),
    attempts: entry.attempts.map((a) => ({
      channel_id: a.channel_id,
      channel_key_hint: truncateText(a.channel_key_hint, 64),
      upstream_model: truncateText(a.upstream_model, 200) ?? "unknown",
      status: clampStatus(a.status),
      latency_ms: Math.max(0, Math.trunc(a.latency_ms)),
      ttft_ms:
        a.ttft_ms !== undefined && a.ttft_ms !== null ? Math.max(0, Math.trunc(a.ttft_ms)) : null,
      retry_kind: truncateText(a.retry_kind, 64),
      error_code: truncateText(a.error_code, 128),
    })),
    notices: entry.notices.map(({ code, detail }) => {
      const text = truncateText(detail, 500);
      return text ? { code, detail: text } : { code };
    }),
  };
}

export function createRequestLogWriter(options: RequestLogWriterOptions): RequestLogWriter {
  const { db, mode, metrics, spool } = options;
  const maxSize = Math.max(1, Math.trunc(options.maxSize ?? 4096));
  const batchSize = Math.max(1, Math.min(maxSize, Math.trunc(options.batchSize ?? 256)));
  const flushIntervalMs = Math.max(50, Math.trunc(options.flushIntervalMs ?? 500));

  const ring: (InferenceRequestLogEntry | undefined)[] = Array.from({ length: maxSize });
  let head = 0;
  let count = 0;
  let overwritten = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushing: Promise<void> | null = null;
  let closed = false;
  let restoring: Promise<void> | null = null;
  let nextRestoreAtMs = 0;

  function popBatch(limit: number): InferenceRequestLogEntry[] {
    const take = Math.min(count, limit);
    if (take === 0) return [];
    const batch: InferenceRequestLogEntry[] = [];
    for (let i = 0; i < take; i++) {
      const idx = (head + i) % maxSize;
      const item = ring[idx];
      ring[idx] = undefined;
      if (item) batch.push(item);
    }
    head = (head + take) % maxSize;
    count -= take;
    return batch;
  }

  async function writeBatch(
    batch: readonly InferenceRequestLogEntry[],
    sql: SQL = db,
  ): Promise<void> {
    if (batch.length === 0) return;
    await sql`
      INSERT INTO public.inference_request_logs (
        request_id, started_at, charge_id, organization_id, api_key_id,
        operation, model_public_id, channel_id, http_status, duration_ms,
        ttft_ms, error_code, error_message, response_id, app_referer,
        app_title, tags, attempts, notices
      )
      SELECT
        x.request_id,
        x.started_at,
        x.charge_id,
        x.organization_id,
        x.api_key_id,
        x.operation,
        x.model_public_id,
        x.channel_id,
        x.http_status,
        x.duration_ms,
        x.ttft_ms,
        x.error_code,
        x.error_message,
        x.response_id,
        x.app_referer,
        x.app_title,
        COALESCE(ARRAY(SELECT jsonb_array_elements_text(x.tags)), '{}'::text[]),
        COALESCE(x.attempts, '[]'::jsonb),
        COALESCE(x.notices, '[]'::jsonb)
      FROM jsonb_to_recordset(${sql.json(batch)}) AS x(
        request_id uuid,
        started_at timestamptz,
        charge_id uuid,
        organization_id uuid,
        api_key_id uuid,
        operation text,
        model_public_id text,
        channel_id uuid,
        http_status integer,
        duration_ms integer,
        ttft_ms integer,
        error_code text,
        error_message text,
        response_id text,
        app_referer text,
        app_title text,
        tags jsonb,
        attempts jsonb,
        notices jsonb
      )
      WHERE ${sql === db}::boolean OR NOT EXISTS (
        SELECT 1 FROM public.inference_request_logs l
        WHERE l.request_id = x.request_id AND l.started_at = x.started_at
      )
    `;
  }

  async function setAside(
    batch: readonly InferenceRequestLogEntry[],
    error: unknown,
  ): Promise<void> {
    const outage = isPgUnavailable(error) || isPgContention(error);
    const dropped =
      outage && spool ? await spool.push(batch).catch(() => batch.length) : batch.length;
    metrics.incrementRequestLogDropped(dropped);
    reportSystemEvent(db, {
      service: "gateway",
      code: "request_log_flush_failed",
      error,
      detail: { dropped, waiting: Math.max(0, batch.length - dropped) },
    });
  }

  function triggerFlush(drainAll: boolean): Promise<void> {
    if (flushing) {
      if (!drainAll) return flushing;
      return flushing.then(() => (count > 0 ? triggerFlush(true) : undefined));
    }
    if (count === 0) return Promise.resolve();
    if (overwritten > 0) {
      reportSystemEvent(db, {
        service: "gateway",
        code: "request_log_dropped",
        detail: { dropped: overwritten },
      });
      overwritten = 0;
    }
    const run = (async () => {
      while (count > 0) {
        const batch = popBatch(batchSize);
        if (batch.length === 0) break;
        await writeBatch(batch).catch((error: unknown) => setAside(batch, error));
        if (!drainAll && count < batchSize) break;
      }
    })().finally(() => {
      flushing = null;
      if (!closed && count >= batchSize) {
        void triggerFlush(false);
      }
    });
    flushing = run;
    return run;
  }

  function restore(): Promise<void> {
    if (!spool) return Promise.resolve();
    restoring ??= (async () => {
      for (;;) {
        const batch = await spool.peek(batchSize);
        if (batch.length === 0) return;
        try {
          await db.begin("isolation level read committed", async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(hashtextextended('request_log_restore', 0))`;
            const unique = new Map(
              batch.map((entry) => [entry.request_id + "/" + entry.started_at, entry]),
            );
            await writeBatch(Array.from(unique.values()), tx);
          });
        } catch (error) {
          if (isPgUnavailable(error) || isPgContention(error)) return;
          await setAside(batch, error);
        }
        await spool.acknowledge(batch);
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        nextRestoreAtMs = Date.now() + SPOOL_CHECK_MS;
        restoring = null;
      });
    return restoring;
  }

  return {
    mode,

    enqueue(entry: InferenceRequestLogEntry): void {
      if (!keepsRequestLog(mode, entry)) return;
      const normalized = normalizeEntry(entry);
      if (count === maxSize) {
        ring[head] = normalized;
        head = (head + 1) % maxSize;
        metrics.incrementRequestLogDropped(1);
        overwritten += 1;
      } else {
        const tail = (head + count) % maxSize;
        ring[tail] = normalized;
        count += 1;
      }
      if (!closed && count >= batchSize) {
        void triggerFlush(false);
      }
    },

    start(): void {
      if (mode === "off" || timer) return;
      closed = false;
      timer = setInterval(() => {
        if (closed) return;
        if (count > 0) void triggerFlush(false);
        if (Date.now() >= nextRestoreAtMs) void restore();
      }, flushIntervalMs);
      timer.unref();
    },

    async flush(): Promise<void> {
      do await triggerFlush(true);
      while (flushing || count > 0);
      await restore();
    },

    async close(): Promise<void> {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await triggerFlush(true);
      await restoring;
      spool?.close();
    },

    pendingCount(): number {
      return count;
    },
  };
}
