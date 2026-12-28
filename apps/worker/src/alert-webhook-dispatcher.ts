import { createHmac } from "node:crypto";
import { readJsonObject, reportSystemEvent } from "@gateway/db";
import { safeFetch } from "@gateway/runtime";
import type { SQL } from "bun";
import { runBoundedConcurrent } from "./concurrency.ts";

const WEBHOOK_DISPATCH_CONCURRENCY = 8;

type PendingDeliveryRow = {
  id: string;
  rule_id: string;
  organization_id: string;
  webhook_url: string | null;
  payload: Record<string, unknown> | string;
  attempts: number;
};

export function signAlertPayload(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

export function computeRetryBackoffMs(attemptCount: number): number {
  const sec = 30 * 2 ** Math.max(0, attemptCount - 1);
  return sec * 1_000;
}

export type AlertWebhookDispatchOptions = {
  readonly nowMs: number;
  readonly nowIso: string;
  readonly maxAttempts: number;
  readonly allowPrivateWebhooks: boolean;
  readonly privateWebhookCidrs: readonly string[];
  readonly signingSecret: string;
  readonly webhookTimeoutMs: number;
  readonly fetchImpl?: typeof fetch | undefined;
};

export async function dispatchPendingAlertWebhooks(
  db: SQL,
  options: AlertWebhookDispatchOptions,
): Promise<{
  readonly webhooksDelivered: number;
  readonly webhooksRetried: number;
  readonly webhooksFailed: number;
}> {
  const {
    nowMs,
    nowIso,
    maxAttempts,
    allowPrivateWebhooks,
    privateWebhookCidrs,
    signingSecret,
    webhookTimeoutMs,
  } = options;

  let webhooksDelivered = 0;
  let webhooksRetried = 0;
  let webhooksFailed = 0;

  const pendingWebhooks = await db.begin("isolation level read committed", async (tx) => {
    return await tx<PendingDeliveryRow[]>`
      WITH claimed AS (
        SELECT d.id, d.next_attempt_at
        FROM public.alert_deliveries d
        WHERE d.status = 'PENDING'
          AND d.channel = 'WEBHOOK'
          AND d.next_attempt_at <= ${nowIso}::timestamptz
        ORDER BY d.next_attempt_at ASC, d.id ASC
        LIMIT 50
        FOR UPDATE SKIP LOCKED
      ),
      leased AS (
        UPDATE public.alert_deliveries d
        SET next_attempt_at = GREATEST(now(), ${nowIso}::timestamptz) + interval '2 minutes'
        FROM claimed
        WHERE d.id = claimed.id
        RETURNING d.id, d.rule_id, d.organization_id, d.payload, d.attempts, claimed.next_attempt_at AS sort_at
      )
      SELECT
        l.id,
        l.rule_id,
        l.organization_id,
        r.webhook_url,
        l.payload,
        l.attempts
      FROM leased l
      JOIN public.alert_rules r ON r.id = l.rule_id
      ORDER BY l.sort_at ASC, l.id ASC
    `;
  });

  await runBoundedConcurrent(pendingWebhooks, WEBHOOK_DISPATCH_CONCURRENCY, async (delivery) => {
    try {
      const nextAttempts = delivery.attempts + 1;
      let httpStatus: number | null = null;
      let errMsg: string | null = null;
      let delivered = false;

      if (!delivery.webhook_url) {
        errMsg = "webhook_url_missing";
      } else {
        try {
          const parsedUrl = new URL(delivery.webhook_url);
          if (!allowPrivateWebhooks && parsedUrl.protocol !== "https:") {
            throw new Error("Alert webhook URL requires HTTPS");
          }
          const bodyObj = readJsonObject(delivery.payload) ?? {};
          const rawBody = JSON.stringify(bodyObj);
          const signature = signAlertPayload(rawBody, signingSecret);
          const send = options.fetchImpl;
          const res = await safeFetch(
            parsedUrl,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-stg-alert-signature": signature,
              },
              body: rawBody,
              signal: AbortSignal.timeout(webhookTimeoutMs),
            },
            allowPrivateWebhooks,
            privateWebhookCidrs,
            send ? (url, init) => send(url, init) : fetch,
          );
          httpStatus = res.status;
          await res.body?.cancel().catch(() => undefined);
          if (res.status >= 200 && res.status < 300) {
            delivered = true;
          } else {
            errMsg = `http_${res.status}`;
          }
        } catch (error) {
          errMsg =
            error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
        }
      }

      if (delivered) {
        await db`
          UPDATE public.alert_deliveries
          SET
            status = 'DELIVERED',
            attempts = ${nextAttempts},
            last_http_status = ${httpStatus},
            last_error = NULL,
            delivered_at = ${nowIso}::timestamptz
          WHERE id = ${delivery.id}::uuid
        `;
        webhooksDelivered += 1;
      } else if (nextAttempts >= maxAttempts) {
        await db`
          UPDATE public.alert_deliveries
          SET
            status = 'FAILED',
            attempts = ${nextAttempts},
            last_http_status = ${httpStatus},
            last_error = ${errMsg}
          WHERE id = ${delivery.id}::uuid
        `;
        webhooksFailed += 1;
      } else {
        const nextAttemptIso = new Date(nowMs + computeRetryBackoffMs(nextAttempts)).toISOString();
        await db`
          UPDATE public.alert_deliveries
          SET
            attempts = ${nextAttempts},
            next_attempt_at = ${nextAttemptIso}::timestamptz,
            last_http_status = ${httpStatus},
            last_error = ${errMsg}
          WHERE id = ${delivery.id}::uuid
        `;
        webhooksRetried += 1;
      }
    } catch (error) {
      reportSystemEvent(db, {
        service: "worker",
        code: "worker_job_failed",
        subject: delivery.id,
        error,
        detail: {
          stage: "alert_webhook_delivery",
          rule_id: delivery.rule_id,
          organization_id: delivery.organization_id,
        },
      });
    }
  });

  return { webhooksDelivered, webhooksRetried, webhooksFailed };
}
