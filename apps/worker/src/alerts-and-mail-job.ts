import { resolveAlertSigningSecret, type EncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { evaluateAlertRules } from "./alert-rules-eval.ts";
import { dispatchPendingAlertWebhooks, signAlertPayload } from "./alert-webhook-dispatcher.ts";
import { dispatchPendingMailJobs } from "./mail-job-dispatcher.ts";
import { sendViaSmtp, type MailMessage, type MailSender } from "./smtp-client.ts";

export { sendViaSmtp, signAlertPayload, type MailMessage, type MailSender };

export type AlertsAndMailJobOptions = {
  readonly nowMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly allowPrivateWebhooks?: boolean | undefined;
  readonly privateWebhookCidrs?: readonly string[] | undefined;
  readonly webhookSigningSecret?: string | undefined;
  readonly webhookTimeoutMs?: number | undefined;
  readonly mailSender?: MailSender | undefined;
  readonly keyring?: EncryptionKeyring | null | undefined;
  readonly maxAttempts?: number | undefined;
};

export type AlertsAndMailJobSummary = {
  readonly rulesEvaluated: number;
  readonly rulesTriggered: number;
  readonly webhooksDelivered: number;
  readonly webhooksRetried: number;
  readonly webhooksFailed: number;
  readonly mailJobsSent: number;
  readonly mailJobsRetried: number;
  readonly mailJobsFailed: number;
};

export async function runAlertsAndMailJob(
  db: SQL,
  options?: AlertsAndMailJobOptions,
): Promise<AlertsAndMailJobSummary> {
  const nowMs = Math.trunc(options?.nowMs ?? Date.now());
  const nowIso = new Date(nowMs).toISOString();
  const maxAttempts = Math.max(1, Math.trunc(options?.maxAttempts ?? 5));
  const signingSecret =
    options?.webhookSigningSecret?.trim() || resolveAlertSigningSecret(process.env);
  const webhookTimeoutMs = Math.max(500, Math.trunc(options?.webhookTimeoutMs ?? 5_000));

  const rulesSummary = await evaluateAlertRules(db, nowMs, nowIso);
  const webhookSummary = await dispatchPendingAlertWebhooks(db, {
    nowMs,
    nowIso,
    maxAttempts,
    allowPrivateWebhooks: options?.allowPrivateWebhooks ?? false,
    privateWebhookCidrs: options?.privateWebhookCidrs ?? [],
    signingSecret,
    webhookTimeoutMs,
    fetchImpl: options?.fetchImpl,
  });
  const mailSummary = await dispatchPendingMailJobs(db, {
    nowMs,
    nowIso,
    maxAttempts,
    mailSender: options?.mailSender,
    keyring: options?.keyring,
  });

  return {
    ...rulesSummary,
    ...webhookSummary,
    ...mailSummary,
  };
}
