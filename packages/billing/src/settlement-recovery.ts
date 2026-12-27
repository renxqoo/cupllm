import type { SQL } from "bun";
import { decodeSettlement, encodePayload, type StoredRow } from "./settlement-codec.ts";
import { report } from "./settlement-log.ts";
import type { PendingSettlement, SettlementItem, SettlementJournal } from "./types.ts";

export const RECOVERY_LEASE_MS = 30_000;
const PAGE_SIZE = 256;

type Write = {
  item: SettlementItem;
  final: boolean;
};

function batchRows(db: SQL, entries: readonly PendingSettlement[], refused = false) {
  const byRequest = new Map<string, StoredRow & { state: string }>();
  for (const { item, interrupted, recoverAfterMs } of entries) {
    byRequest.set(item.requestId, {
      request_id: item.requestId,
      organization_id: item.organizationId,
      charge_id: item.id ?? null,
      payload: encodePayload(item),
      state: refused ? "refused" : interrupted ? "stream" : "final",
      recover_after_ms: String(recoverAfterMs),
    });
  }
  const rows = [...byRequest.values()];
  return {
    requests: db.array(
      rows.map((r) => r.request_id),
      "UUID",
    ),
    orgs: db.array(
      rows.map((r) => r.organization_id),
      "UUID",
    ),
    charges: db.array(
      rows.map((r) => r.charge_id),
      "TEXT",
    ),
    payloads: db.array(
      rows.map((r) => r.payload),
      "TEXT",
    ),
    states: db.array(
      rows.map((r) => r.state),
      "TEXT",
    ),
    deadlines: db.array(
      rows.map((r) => r.recover_after_ms),
      "BIGINT",
    ),
  };
}

export async function saveStreamBatch(db: SQL, writes: readonly Write[], recoverAfterMs: number) {
  if (!writes.length) return new Set<string>();
  const entries = writes.map(({ item, final }) => ({ item, recoverAfterMs, interrupted: !final }));
  const b = batchRows(db, entries);
  const accepted = await db<{ request_id: string }[]>`
    INSERT INTO public.pending_settlements AS p (request_id,organization_id,charge_id,payload,state,recover_after_ms)
    SELECT r.* FROM unnest(${b.requests},${b.orgs},${b.charges},${b.payloads},${b.states},${b.deadlines})
      AS r(request_id,organization_id,charge_id,payload,state,recover_after_ms)
    WHERE NOT EXISTS (SELECT 1 FROM public.usage_charges WHERE request_id = r.request_id)
    ORDER BY r.request_id
    ON CONFLICT (request_id) DO UPDATE SET
      charge_id = EXCLUDED.charge_id, payload = EXCLUDED.payload, state = EXCLUDED.state, recover_after_ms = EXCLUDED.recover_after_ms
    WHERE p.state = 'stream' AND p.organization_id = EXCLUDED.organization_id
      AND p.charge_id IS NOT DISTINCT FROM EXCLUDED.charge_id
    RETURNING p.request_id
  `;
  return new Set(accepted.map((r) => r.request_id));
}

export async function saveFinalBatch(
  db: SQL,
  items: readonly SettlementItem[],
  recoverAfterMs: number,
  refused: boolean,
) {
  const b = batchRows(
    db,
    items.map((item) => ({ item, recoverAfterMs })),
    refused,
  );
  await db`
    INSERT INTO public.pending_settlements AS p (request_id,organization_id,charge_id,payload,state,recover_after_ms)
    SELECT r.* FROM unnest(${b.requests},${b.orgs},${b.charges},${b.payloads},${b.states},${b.deadlines})
      AS r(request_id,organization_id,charge_id,payload,state,recover_after_ms) ORDER BY r.request_id
    ON CONFLICT (request_id) DO UPDATE SET
      charge_id = EXCLUDED.charge_id, payload = EXCLUDED.payload, state = EXCLUDED.state, recover_after_ms = EXCLUDED.recover_after_ms
    WHERE p.organization_id = EXCLUDED.organization_id
      AND (p.state = 'stream' OR (p.state = 'final' AND EXCLUDED.recover_after_ms >= p.recover_after_ms))
  `;
}

export async function forgetSettlements(
  db: SQL,
  journal: SettlementJournal,
  ids: readonly string[],
) {
  if (!ids.length) return;
  await journal.forget(ids);
  await db`DELETE FROM public.pending_settlements WHERE request_id = ANY(${db.array([...ids], "UUID")})`;
}

async function importDue(db: SQL, journal: SettlementJournal, nowMs: number) {
  for await (const entries of journal.scan({
    claimDueAt: nowMs,
    onUnreadable: (requestId, error) =>
      report(db, { code: "settlement_unreadable", subject: requestId, error }),
  })) {
    if (!entries.length) continue;
    const b = batchRows(db, entries);
    await db`
      INSERT INTO public.pending_settlements AS p (request_id,organization_id,charge_id,payload,state,recover_after_ms)
      SELECT r.* FROM unnest(${b.requests},${b.orgs},${b.charges},${b.payloads},${b.states},${b.deadlines})
        AS r(request_id,organization_id,charge_id,payload,state,recover_after_ms) ORDER BY r.request_id
      ON CONFLICT (request_id) DO UPDATE SET
        state = 'final', charge_id = EXCLUDED.charge_id, payload = EXCLUDED.payload, recover_after_ms = EXCLUDED.recover_after_ms
      WHERE EXCLUDED.state = 'final' AND p.organization_id = EXCLUDED.organization_id
        AND p.charge_id IS NOT DISTINCT FROM EXCLUDED.charge_id
        AND (p.state = 'stream' OR (p.state = 'refused' AND
             p.payload::jsonb IS DISTINCT FROM EXCLUDED.payload::jsonb))
    `;
  }
}

export async function* claimDueSettlements(db: SQL, journal: SettlementJournal, nowMs: number) {
  try {
    await importDue(db, journal, nowMs);
  } catch (error) {
    report(db, { code: "settlement_recovery_failed", error });
  }
  let lastRequestId: string | undefined;
  for (;;) {
    const cursor = lastRequestId ? db`AND request_id > ${lastRequestId}::uuid` : db``;
    const claimed = await db<StoredRow[]>`
      WITH due AS (
        SELECT request_id FROM public.pending_settlements
        WHERE recover_after_ms <= ${nowMs} ${cursor}
        ORDER BY request_id LIMIT ${PAGE_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE public.pending_settlements p
      SET state = 'claimed', recover_after_ms = ${nowMs + RECOVERY_LEASE_MS}
      WHERE p.request_id = ANY(ARRAY(SELECT request_id FROM due))
      RETURNING p.request_id, p.organization_id, p.charge_id, p.payload, p.recover_after_ms::text
    `;
    if (!claimed.length) return;
    const items: SettlementItem[] = [];
    for (const row of claimed) {
      if (!lastRequestId || row.request_id > lastRequestId) lastRequestId = row.request_id;
      try {
        items.push(decodeSettlement(row.request_id, row).item);
      } catch (error) {
        report(db, { code: "settlement_unreadable", subject: row.request_id, error });
      }
    }
    if (items.length) yield items;
    if (claimed.length < PAGE_SIZE) return;
  }
}

export async function refuseSettlements(
  db: SQL,
  items: readonly SettlementItem[],
  recoverAfterMs: number,
) {
  await db`UPDATE public.pending_settlements SET state='refused', recover_after_ms=${recoverAfterMs}
    WHERE request_id = ANY(${db.array(
      items.map((i) => i.requestId),
      "UUID",
    )})`;
}
