import { reportSystemEvent } from "@gateway/db";
import {
  endsResponseStream,
  failedResponseEvent,
  parseProviderJson,
  queuedResponse,
  readResponseFailure,
  ResponseEventRecorder,
  responseWithStatus,
  stringifyExact,
  type RecordedEvent,
  type ResponseFailure,
} from "@gateway/ai";
import { type SystemEventCode, GatewayError } from "@gateway/contracts";
import { decryptWithKeyring, encryptWithKeyring } from "@gateway/runtime";
import { visibleToKey, type AuthenticatedApiKey } from "./auth.ts";
import type { GatewayDeps, StoredTurnPlan } from "./inference/types.ts";
import { createOutageRetry } from "./outage-retry.ts";
import {
  decryptTurn,
  encryptTurn,
  parseResponseId,
  planIdentity,
  publicResponseId,
  responseNotFound,
  type StorageDeps,
} from "./stored-responses.ts";

type JsonObject = Record<string, unknown>;
type ResponseRow = {
  id: string;
  payload: string;
  status: string;
  background: boolean;
  streamed: boolean;
  settled: boolean;
  within_event_retention: boolean;
};

const HEARTBEAT_MS = 1_000;
const EVENT_FLUSH_MS = 150;
const EVENT_POLL_MS = 150;
const KEEPALIVE_MS = 15_000;
const UNSTORED_RETENTION_MINUTES = 10;
const LOST_AFTER_SECONDS = 30;
const activeStatuses = new Set(["queued", "in_progress"]);
const lost: ResponseFailure = {
  code: "server_error",
  message: "The background response was interrupted before it finished",
};
const encoder = new TextEncoder();

function eventScope(organizationId: string, id: string): string {
  return `stored_response_events:${organizationId}:${id}`;
}

async function findResponse(
  { db }: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<ResponseRow> {
  const id = parseResponseId(publicId);
  if (!id) throw responseNotFound(publicId);
  const [row] = await db<ResponseRow[]>`
    SELECT
      r.id, r.payload, r.status, r.background, r.streamed,
      r.created_at >= now() - interval '1 day' AS within_event_retention,
      (
        r.heartbeat_at IS NULL
        OR r.heartbeat_at < now() - make_interval(secs => ${LOST_AFTER_SECONDS})
      ) AS settled
    FROM public.stored_responses r
    WHERE r.id = ${id}::uuid
      AND r.organization_id = ${apiKey.organizationId}::uuid
      AND r.expires_at > now()
      AND ${visibleToKey(db, apiKey)}
  `;
  if (!row) throw responseNotFound(publicId);
  return row;
}

function describe(deps: StorageDeps, apiKey: AuthenticatedApiKey, row: ResponseRow): JsonObject {
  const { response } = decryptTurn(deps, apiKey.organizationId, row);
  return row.settled && activeStatuses.has(row.status)
    ? responseWithStatus(response, "failed", lost)
    : responseWithStatus(response, row.status);
}

export async function readStoredResponse(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<JsonObject> {
  return describe(deps, apiKey, await findResponse(deps, apiKey, publicId));
}

export async function cancelBackgroundResponse(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
): Promise<JsonObject> {
  const row = await findResponse(deps, apiKey, publicId);
  if (!row.background)
    throw new GatewayError(
      400,
      "invalid_request",
      "Only a response created with background set to true can be cancelled",
    );
  if (activeStatuses.has(row.status) && !row.settled)
    await deps.db`
      UPDATE public.stored_responses
      SET status = 'cancelled'
      WHERE id = ${row.id}::uuid AND status IN ('queued', 'in_progress')
    `;
  return readStoredResponse(deps, apiKey, publicId);
}

export async function streamBackgroundResponse(
  deps: StorageDeps,
  apiKey: AuthenticatedApiKey,
  publicId: string,
  startingAfter: number,
): Promise<ReadableStream<Uint8Array>> {
  const { db, config } = deps;
  const row = await findResponse(deps, apiKey, publicId);
  if (!row.streamed)
    throw new GatewayError(
      400,
      "invalid_request",
      "Only a background response created with stream set to true can be streamed",
    );
  const scope = eventScope(apiKey.organizationId, row.id);
  if (row.settled && !(row.within_event_retention && activeStatuses.has(row.status))) {
    const [events] = await db<{ present: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM public.stored_response_events WHERE response_id = ${row.id}::uuid
      ) AS present
    `;
    if (!events!.present)
      throw new GatewayError(
        400,
        "response_stream_expired",
        "The events of this response are no longer available. Read the response without streaming",
      );
  }
  let cursor = startingAfter;
  let cancelled = false;
  let lastWriteAt = performance.now();

  async function readBatch(after: number): Promise<RecordedEvent[]> {
    const batches = await db<{ payload: string }[]>`
      SELECT payload
      FROM public.stored_response_events
      WHERE response_id = ${row.id}::uuid AND last_sequence > ${after}
      ORDER BY first_sequence
      LIMIT 20
    `;
    return batches.flatMap(({ payload }) => {
      const events = JSON.parse(
        decryptWithKeyring(payload, config.encryptionKeyring, scope),
      ) as RecordedEvent[];
      return events.filter((event) => event.sequence > after);
    });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!cancelled) {
        const current = await findResponse(deps, apiKey, publicId).catch(() => undefined);
        const interrupted = current?.settled && activeStatuses.has(current.status);
        const checkCursor = interrupted && cursor >= 0 && cursor === startingAfter;
        const events = await readBatch(checkCursor ? cursor - 1 : cursor);
        if (checkCursor && !events.length) return controller.close();
        const previous = cursor;
        for (const event of events) {
          if (event.sequence > cursor) controller.enqueue(encoder.encode(event.wire));
          cursor = event.sequence;
          if (endsResponseStream(event.wire)) return controller.close();
        }
        if (cursor > previous) {
          lastWriteAt = performance.now();
          return;
        }
        if (!current) return controller.close();
        if (current.settled) {
          if (interrupted)
            controller.enqueue(failedResponseEvent(describe(deps, apiKey, current), cursor + 1));
          return controller.close();
        }
        if (performance.now() - lastWriteAt >= KEEPALIVE_MS) {
          lastWriteAt = performance.now();
          controller.enqueue(encoder.encode(": keepalive\n\n"));
          return;
        }
        await Bun.sleep(EVENT_POLL_MS);
      }
    },
    cancel() {
      cancelled = true;
    },
  });
}

class BackgroundRun {
  private pending: RecordedEvent[] = [];
  private writing = Promise.resolve();
  private readonly retryDuringOutage = createOutageRetry();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly deps: StorageDeps,
    private readonly organizationId: string,
    private readonly id: string,
  ) {}

  async beat(): Promise<boolean> {
    const rows = await this.deps.db<{ id: string }[]>`
      UPDATE public.stored_responses
      SET
        heartbeat_at = now(),
        status = 'in_progress',
        expires_at = greatest(expires_at, now() + make_interval(mins => ${UNSTORED_RETENTION_MINUTES}))
      WHERE id = ${this.id}::uuid AND status IN ('queued', 'in_progress')
      RETURNING id
    `;
    return rows.length > 0;
  }

  record(events: readonly RecordedEvent[]): void {
    if (!events.length) return;
    this.pending.push(...events);
    this.flushTimer ??= setTimeout(() => void this.flush(), EVENT_FLUSH_MS);
  }

  private encryptEvents(events: readonly RecordedEvent[]): string {
    return encryptWithKeyring(
      JSON.stringify(events),
      this.deps.config.encryptionKeyring,
      eventScope(this.organizationId, this.id),
    );
  }

  flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const events = this.pending;
    if (!events.length) return this.writing;
    this.pending = [];
    const payload = this.encryptEvents(events);
    this.writing = this.writing
      .then(() =>
        this.retryDuringOutage(async () => {
          await this.deps.db`
          INSERT INTO public.stored_response_events
            (response_id, first_sequence, last_sequence, payload)
          SELECT
            ${this.id}::uuid, ${events[0]!.sequence}, ${events.at(-1)!.sequence}, ${payload}
          WHERE EXISTS (SELECT 1 FROM public.stored_responses WHERE id = ${this.id}::uuid)
          ON CONFLICT (response_id, first_sequence) DO NOTHING
        `;
        }),
      )
      .catch((error) => reportFailure(this.deps, "response_events_failed", this.id, error));
    return this.writing;
  }

  async finish(
    queued: JsonObject,
    failure: ResponseFailure,
    sequence: number | undefined,
  ): Promise<void> {
    await this.flush();
    const response = responseWithStatus(queued, "failed", failure);
    const payload = encryptTurn(this.deps, this.organizationId, this.id, { input: [], response });
    const { db } = this.deps;
    await this.retryDuringOutage(async () => {
      const update = db`
        UPDATE public.stored_responses
        SET
          heartbeat_at = NULL,
          payload = CASE WHEN status IN ('queued', 'in_progress') THEN ${payload} ELSE payload END,
          status = CASE WHEN status IN ('queued', 'in_progress') THEN 'failed' ELSE status END,
          expires_at = CASE
            WHEN retained THEN expires_at
            ELSE now() + make_interval(mins => ${UNSTORED_RETENTION_MINUTES})
          END
        WHERE id = ${this.id}::uuid
      `;
      if (sequence === undefined) {
        await update;
        return;
      }
      const wire = new TextDecoder().decode(failedResponseEvent(response, sequence));
      const event = this.encryptEvents([{ sequence, wire }]);
      await db`
        WITH finished AS (${update} RETURNING id, status)
        INSERT INTO public.stored_response_events (response_id, first_sequence, last_sequence, payload)
        SELECT id, ${sequence}, ${sequence}, ${event} FROM finished WHERE status = 'failed'
        ON CONFLICT (response_id, first_sequence) DO NOTHING
      `;
    });
  }
}

function reportFailure(
  { db }: Pick<GatewayDeps, "db">,
  code: SystemEventCode,
  id: string,
  error: unknown,
): void {
  reportSystemEvent(db, {
    service: "gateway",
    code,
    error,
    detail: { response_id: publicResponseId(id) },
  });
}

async function consume(
  response: Response,
  run: BackgroundRun,
  recorder: ResponseEventRecorder,
): Promise<ResponseFailure> {
  if (!response.ok) {
    const body = await response.text();
    return (body && readResponseFailure(parseProviderJson(body))) || lost;
  }
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    await response.arrayBuffer();
    return lost;
  }
  if (response.body) for await (const chunk of response.body) run.record(recorder.read(chunk));
  run.record(recorder.read(new Uint8Array(0), true));
  return recorder.failure ?? lost;
}

export async function startBackgroundResponse(input: {
  deps: GatewayDeps;
  apiKey: AuthenticatedApiKey;
  plan: StoredTurnPlan;
  request: JsonObject;
  model: string;
  isStream: boolean;
  controller: AbortController;
  track: (done: Promise<void>) => void;
  dispatch: () => Promise<Response>;
  onStartFailure: (error: unknown) => Promise<void>;
}): Promise<Response> {
  const { deps, apiKey, plan, controller, dispatch } = input;
  const { organizationId } = apiKey;
  const queued = queuedResponse(input.request, planIdentity(plan), input.model);
  const payload = encryptTurn(deps, organizationId, plan.id, { input: [], response: queued });
  await deps.db`
    INSERT INTO public.stored_responses (
      id, organization_id, api_key_id, previous_id, payload, expires_at,
      status, background, retained, streamed, heartbeat_at
    )
    VALUES (
      ${plan.id}::uuid, ${organizationId}::uuid, ${apiKey.id}::uuid, ${plan.previousId}::uuid,
      ${payload},
      CASE
        WHEN ${plan.store} THEN now() + make_interval(days => ${deps.config.responseStoreTtlDays})
        ELSE now() + make_interval(mins => ${UNSTORED_RETENTION_MINUTES})
      END,
      'queued', true, ${plan.store}, ${input.isStream}, now()
    )
  `;
  const events = input.isStream
    ? await streamBackgroundResponse(deps, apiKey, publicResponseId(plan.id), -1)
    : undefined;
  const run = new BackgroundRun(deps, organizationId, plan.id);
  let beating = true;
  const heartbeat = setInterval(() => {
    if (beating) return;
    beating = true;
    run
      .beat()
      .then((active) => {
        if (!active) controller.abort(new Error("response_cancelled"));
      })
      .catch((error) => reportFailure(deps, "response_heartbeat_failed", plan.id, error))
      .finally(() => (beating = false));
  }, HEARTBEAT_MS);
  const work = async () => {
    let failure = lost;
    const recorder = new ResponseEventRecorder();
    try {
      let active: boolean;
      try {
        active = await run.beat();
      } catch (error) {
        await input.onStartFailure(error);
        throw error;
      }
      if (!active) {
        await input.onStartFailure(
          new GatewayError(499, "response_cancelled", "Background response cancelled"),
        );
        return;
      }
      beating = false;
      failure = await consume(await dispatch(), run, recorder);
    } catch (error) {
      reportFailure(deps, "background_response_failed", plan.id, error);
    } finally {
      clearInterval(heartbeat);
      await run
        .finish(queued, failure, input.isStream ? recorder.failureSequence : undefined)
        .catch((error) => reportFailure(deps, "response_store_failed", plan.id, error));
    }
  };
  input.track(work());
  const headers = { "x-request-id": plan.id };
  if (!events)
    return new Response(stringifyExact(queued), {
      headers: { ...headers, "content-type": "application/json" },
    });
  return new Response(events, {
    headers: { ...headers, "content-type": "text/event-stream" },
  });
}

export function readStartingAfter(raw: string | undefined): number {
  if (raw === undefined) return -1;
  if (!/^(?:0|[1-9]\d*)$/.test(raw))
    throw new GatewayError(400, "invalid_request", "starting_after must be a sequence number");
  const value = Number(raw);
  if (!Number.isSafeInteger(value))
    throw new GatewayError(400, "invalid_request", "starting_after must be a sequence number");
  return value;
}
