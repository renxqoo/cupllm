import type { SQL } from "bun";

export async function deleteExpiredSystemEvents(db: SQL): Promise<void> {
  await db`DELETE FROM public.system_event_receipts WHERE recorded_at < now() - interval '90 days'`;
  await db`
    DELETE FROM public.system_events
    WHERE resolved_at < now() - interval '30 days'
       OR last_seen_at < now() - interval '90 days'
  `;
}
