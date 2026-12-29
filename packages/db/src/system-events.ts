import type { SystemEventCode, SystemEventService } from "@gateway/contracts";
import type { SQL } from "bun";
import { isPgContention, isPgUnavailable } from "./pg-error.ts";
import type { SystemEventSpool } from "./system-event-spool.ts";
import { fastUuidV7 } from "./uuidv7.ts";

const FLUSH_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 5_000;
const MAX_PENDING = 500;
const RESTORE_BATCH = 500;

export type SystemEvent = {
  readonly service: SystemEventService;
  readonly code: SystemEventCode;
  readonly subject?: string | undefined;
  readonly error?: unknown;
  readonly detail?: Record<string, unknown> | undefined;
};

type PendingEvent = {
  id: string;
  service: SystemEventService;
  code: SystemEventCode;
  subject: string;
  message: string | null;
  detail: Record<string, unknown>;
  occurrences: number;
  first_seen_at: string;
  last_seen_at: string;
};

type Recorder = {
  pending: Map<string, PendingEvent>;
  timer: ReturnType<typeof setTimeout> | undefined;
  writing: Promise<void> | undefined;
  spool: SystemEventSpool | undefined;
};

const recorders = new WeakMap<SQL, Recorder>();

function recorderFor(db: SQL): Recorder {
  const existing = recorders.get(db);
  if (existing) return existing;
  const created: Recorder = {
    pending: new Map(),
    timer: undefined,
    writing: undefined,
    spool: undefined,
  };
  recorders.set(db, created);
  return created;
}

function storableText(text: string): string {
  return text.replaceAll("\0", "").toWellFormed();
}

function storableDetail(detail: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(
      JSON.stringify(detail, (_key, value) => {
        if (typeof value === "bigint") return value.toString();
        return typeof value === "string" ? storableText(value) : value;
      }),
    ) as Record<string, unknown>;
  } catch {
    return { serialization_error: true };
  }
}

function add(recorder: Recorder, event: PendingEvent): void {
  const key = `${event.service}\0${event.code}\0${event.subject}`;
  const known = recorder.pending.get(key);
  if (!known && recorder.pending.size >= MAX_PENDING) return;
  const latest = known && known.last_seen_at > event.last_seen_at ? known : event;
  recorder.pending.set(key, {
    ...latest,
    occurrences: event.occurrences + (known?.occurrences ?? 0),
    first_seen_at:
      known && known.first_seen_at < event.first_seen_at
        ? known.first_seen_at
        : event.first_seen_at,
  });
}

async function write(db: SQL, events: readonly PendingEvent[]): Promise<void> {
  await db`
    WITH incoming AS (
      SELECT DISTINCT ON (id) *
      FROM jsonb_to_recordset(${db.json(events)}) AS event(
        id uuid, service text, code text, subject text, message text, detail jsonb,
        occurrences bigint, first_seen_at timestamptz, last_seen_at timestamptz
      )
      ORDER BY id
    ), accepted AS (
      INSERT INTO public.system_event_receipts (id)
      SELECT id FROM incoming ORDER BY id
      ON CONFLICT DO NOTHING RETURNING id
    )
    INSERT INTO public.system_events AS known (
      id, service, code, subject, message, detail, occurrences, first_seen_at, last_seen_at
    )
    SELECT DISTINCT ON (service, code, subject)
      id, service, code, subject, message, detail, sum(occurrences) OVER source,
      min(first_seen_at) OVER source, last_seen_at
    FROM incoming JOIN accepted USING (id)
    WINDOW source AS (PARTITION BY service, code, subject)
    ORDER BY service, code, subject, last_seen_at DESC, id DESC
    ON CONFLICT (service, code, subject) DO UPDATE SET
      message = CASE WHEN EXCLUDED.last_seen_at >= known.last_seen_at THEN EXCLUDED.message ELSE known.message END,
      detail = CASE WHEN EXCLUDED.last_seen_at >= known.last_seen_at THEN EXCLUDED.detail ELSE known.detail END,
      first_seen_at = LEAST(known.first_seen_at, EXCLUDED.first_seen_at),
      occurrences = known.occurrences + EXCLUDED.occurrences,
      last_seen_at = GREATEST(known.last_seen_at, EXCLUDED.last_seen_at),
      resolved_by_user_id =
        CASE WHEN EXCLUDED.last_seen_at > known.resolved_at THEN NULL ELSE known.resolved_by_user_id END,
      resolved_at =
        CASE WHEN EXCLUDED.last_seen_at > known.resolved_at THEN NULL ELSE known.resolved_at END
  `;
}

function schedule(db: SQL, recorder: Recorder, delayMs: number): void {
  if (recorder.timer) return;
  recorder.timer = setTimeout(() => void flushSystemEvents(db), delayMs);
  recorder.timer.unref();
}

function reportWriteFailure(count: number, error: unknown): void {
  console.error(
    JSON.stringify({
      event: "system_events_write_failed",
      count,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
}

export function useSystemEventSpool(db: SQL, spool: SystemEventSpool): void {
  recorderFor(db).spool = spool;
}

export async function restoreSystemEvents(db: SQL): Promise<void> {
  const spool = recorders.get(db)?.spool;
  if (!spool) return;
  for (;;) {
    const entries = await spool.peek(RESTORE_BATCH);
    if (entries.length === 0) return;
    const validEntries: string[] = [];
    const validEvents: PendingEvent[] = [];
    const malformedEntries: string[] = [];
    for (const entry of entries) {
      try {
        const parsed: unknown = JSON.parse(entry);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          validEntries.push(entry);
          validEvents.push(parsed as PendingEvent);
        } else {
          malformedEntries.push(entry);
        }
      } catch (error) {
        reportWriteFailure(1, error);
        malformedEntries.push(entry);
      }
    }
    if (malformedEntries.length > 0) {
      await spool.acknowledge(malformedEntries);
    }
    if (validEvents.length === 0) continue;
    let batchWritten = false;
    try {
      await write(db, validEvents);
      batchWritten = true;
    } catch (error) {
      if (isPgUnavailable(error) || isPgContention(error)) return;
      reportWriteFailure(validEvents.length, error);
    }
    if (batchWritten) {
      await spool.acknowledge(validEntries);
      continue;
    }
    const handled: string[] = [];
    for (let i = 0; i < validEvents.length; i++) {
      try {
        await write(db, [validEvents[i]!]);
        handled.push(validEntries[i]!);
      } catch (error) {
        if (isPgUnavailable(error) || isPgContention(error)) {
          if (handled.length > 0) await spool.acknowledge(handled);
          return;
        }
        reportWriteFailure(1, error);
        handled.push(validEntries[i]!);
      }
    }
    if (handled.length > 0) await spool.acknowledge(handled);
  }
}

async function drain(db: SQL, recorder: Recorder): Promise<void> {
  const events = [...recorder.pending.values()];
  recorder.pending.clear();
  try {
    await write(db, events);
  } catch (error) {
    if (!isPgUnavailable(error) && !isPgContention(error)) {
      reportWriteFailure(events.length, error);
      return;
    }
    if (recorder.spool) {
      const stored = await recorder.spool.push(events.map((event) => JSON.stringify(event))).then(
        () => true,
        () => false,
      );
      if (stored) return;
    }
    for (const event of events) add(recorder, event);
    schedule(db, recorder, RETRY_DELAY_MS);
  }
}

export async function flushSystemEvents(db: SQL): Promise<void> {
  const recorder = recorders.get(db);
  if (!recorder) return;
  clearTimeout(recorder.timer);
  recorder.timer = undefined;
  while (recorder.writing) await recorder.writing;
  if (recorder.pending.size === 0) return;
  recorder.writing = drain(db, recorder).finally(() => {
    recorder.writing = undefined;
  });
  await recorder.writing;
}

export function reportSystemEvent(db: SQL, event: SystemEvent): void {
  const { service, code, subject = "", error } = event;
  const detail = storableDetail(event.detail ?? {});
  const message =
    error === undefined ? null : error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      service,
      event: code,
      ...(subject && { subject }),
      ...detail,
      ...(message !== null && { error: message }),
    }),
  );
  const seenAt = new Date().toISOString();
  const recorder = recorderFor(db);
  add(recorder, {
    id: fastUuidV7(),
    service,
    code,
    subject: storableText(subject.slice(0, 200)),
    message: message === null ? null : storableText(message.slice(0, 1_000)),
    detail,
    occurrences: 1,
    first_seen_at: seenAt,
    last_seen_at: seenAt,
  });
  schedule(db, recorder, FLUSH_DELAY_MS);
}
