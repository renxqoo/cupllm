import type { SQL } from "bun";

const BATCH_SIZE = 1_000;
const MAX_BATCHES = 50;

export async function deleteExpiredStoredResponses(db: SQL): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await db<{ id: string }[]>`
      DELETE FROM public.stored_responses
      WHERE id IN (
        SELECT id
        FROM public.stored_responses
        WHERE expires_at <= now()
        ORDER BY expires_at
        LIMIT ${BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id
    `;
    deleted += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return deleted;
}

export async function deleteExpiredResponseEvents(db: SQL): Promise<number> {
  let deleted = 0;
  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const rows = await db<{ response_id: string }[]>`
      DELETE FROM public.stored_response_events
      WHERE (response_id, first_sequence) IN (
        SELECT response_id, first_sequence
        FROM public.stored_response_events
        WHERE created_at < now() - interval '1 day'
        ORDER BY created_at
        LIMIT ${BATCH_SIZE}
      )
      RETURNING response_id
    `;
    deleted += rows.length;
    if (rows.length < BATCH_SIZE) break;
  }
  return deleted;
}
