import { readJsonObject, reportSystemEvent, type MailJobTemplate } from "@gateway/db";
import type { EncryptionKeyring } from "@gateway/runtime";
import type { SQL } from "bun";
import { computeRetryBackoffMs } from "./alert-webhook-dispatcher.ts";
import { runBoundedConcurrent } from "./concurrency.ts";
import { loadSmtpConfig, sendViaSmtp, type MailMessage, type MailSender } from "./smtp-client.ts";

const MAIL_DISPATCH_CONCURRENCY = 8;

type PendingMailRow = {
  id: string;
  recipient_email: string;
  template: MailJobTemplate;
  subject: string;
  payload: Record<string, unknown> | string;
  attempts: number;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatMailBody(template: MailJobTemplate, payload: Record<string, unknown>): string {
  if (template === "ACCOUNT_ACTIVATION") {
    const activationUrl = typeof payload.reset_url === "string" ? payload.reset_url : "";
    const activationToken = typeof payload.reset_token === "string" ? payload.reset_token : "";
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : "";
    const orgName = typeof payload.organization_name === "string" ? payload.organization_name : "";
    return [
      `Your Super Token Gateway account${orgName ? ` (${orgName})` : ""} is ready. Please activate your account and set your password using the link below.`,
      ...(activationUrl ? [`Activation link: ${activationUrl}`] : []),
      ...(activationToken ? [`Activation token: ${activationToken}`] : []),
      ...(expiresAt ? [`Expires at (UTC): ${expiresAt}`] : []),
    ].join("\n\n");
  }
  if (template === "PASSWORD_RESET") {
    const resetUrl = typeof payload.reset_url === "string" ? payload.reset_url : "";
    const resetToken = typeof payload.reset_token === "string" ? payload.reset_token : "";
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : "";
    return [
      "You requested a password reset for your Super Token Gateway account.",
      ...(resetUrl ? [`Reset link: ${resetUrl}`] : []),
      ...(resetToken ? [`Reset token: ${resetToken}`] : []),
      ...(expiresAt ? [`Expires at (UTC): ${expiresAt}`] : []),
      "If you did not request this, you can safely ignore this email.",
    ].join("\n\n");
  }
  if (template === "ORG_INVITE") {
    const orgName = typeof payload.organization_name === "string" ? payload.organization_name : "";
    const role = typeof payload.role === "string" ? payload.role : "MEMBER";
    const inviteUrl = typeof payload.invite_url === "string" ? payload.invite_url : "";
    const inviteToken = typeof payload.invite_token === "string" ? payload.invite_token : "";
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : "";
    return [
      `You have been invited to join ${orgName || "an organization"} on Super Token Gateway as ${role}.`,
      ...(inviteUrl ? [`Invitation link: ${inviteUrl}`] : []),
      ...(inviteToken ? [`Invitation token: ${inviteToken}`] : []),
      ...(expiresAt ? [`Expires at (UTC): ${expiresAt}`] : []),
    ].join("\n\n");
  }
  if (template === "EMAIL_VERIFY") {
    const verifyUrl = typeof payload.verify_url === "string" ? payload.verify_url : "";
    const verifyToken = typeof payload.verify_token === "string" ? payload.verify_token : "";
    const expiresAt = typeof payload.expires_at === "string" ? payload.expires_at : "";
    return [
      "Please verify your email address for Super Token Gateway.",
      ...(verifyUrl ? [`Verification link: ${verifyUrl}`] : []),
      ...(verifyToken ? [`Verification token: ${verifyToken}`] : []),
      ...(expiresAt ? [`Expires at (UTC): ${expiresAt}`] : []),
    ].join("\n\n");
  }
  return `${template}\n${JSON.stringify(payload, null, 2)}`;
}

export type MailJobDispatchOptions = {
  readonly nowMs: number;
  readonly nowIso: string;
  readonly maxAttempts: number;
  readonly mailSender?: MailSender | undefined;
  readonly keyring?: EncryptionKeyring | null | undefined;
};

export async function dispatchPendingMailJobs(
  db: SQL,
  options: MailJobDispatchOptions,
): Promise<{
  readonly mailJobsSent: number;
  readonly mailJobsRetried: number;
  readonly mailJobsFailed: number;
}> {
  const { nowMs, nowIso, maxAttempts } = options;
  let mailJobsSent = 0;
  let mailJobsRetried = 0;
  let mailJobsFailed = 0;

  const pendingMails = await db.begin("isolation level read committed", async (tx) => {
    return await tx<PendingMailRow[]>`
      WITH claimed AS (
        SELECT id, next_attempt_at
        FROM public.mail_jobs
        WHERE status = 'PENDING'
          AND next_attempt_at < ${nowIso}::timestamptz + interval '1 millisecond'
        ORDER BY next_attempt_at ASC, id ASC
        LIMIT 50
        FOR UPDATE SKIP LOCKED
      ),
      leased AS (
        UPDATE public.mail_jobs m
        SET next_attempt_at = GREATEST(now(), ${nowIso}::timestamptz) + interval '2 minutes'
        FROM claimed
        WHERE m.id = claimed.id
        RETURNING m.id, m.recipient_email, m.template, m.subject, m.payload, m.attempts, claimed.next_attempt_at AS sort_at
      )
      SELECT id, recipient_email, template, subject, payload, attempts
      FROM leased
      ORDER BY sort_at ASC, id ASC
    `;
  });

  if (pendingMails.length === 0) {
    return { mailJobsSent, mailJobsRetried, mailJobsFailed };
  }

  const smtpCfg = options.mailSender ? null : await loadSmtpConfig(db, options.keyring);
  const defaultFrom = smtpCfg?.from ?? "noreply@supertokengateway.local";
  await runBoundedConcurrent(pendingMails, MAIL_DISPATCH_CONCURRENCY, async (job) => {
    try {
      const nextAttempts = job.attempts + 1;
      const payloadObj = readJsonObject(job.payload) ?? {};
      const linkedDeliveryId =
        typeof payloadObj.alert_delivery_id === "string" &&
        UUID_RE.test(payloadObj.alert_delivery_id)
          ? payloadObj.alert_delivery_id
          : null;
      let sent = false;
      let errMsg: string | null = null;
      try {
        const msg: MailMessage = {
          id: job.id,
          to: job.recipient_email,
          from: defaultFrom,
          subject: job.subject,
          text: formatMailBody(job.template, payloadObj),
          template: job.template,
          payload: payloadObj,
        };
        if (options.mailSender) {
          await options.mailSender(msg);
          sent = true;
        } else if (smtpCfg) {
          await sendViaSmtp(smtpCfg, msg);
          sent = true;
        } else {
          errMsg = "smtp_not_configured";
        }
      } catch (error) {
        errMsg = error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500);
      }

      if (sent) {
        await db`
          UPDATE public.mail_jobs
          SET
            status = 'SENT',
            attempts = ${nextAttempts},
            last_error = NULL,
            sent_at = ${nowIso}::timestamptz,
            payload = payload
              - 'reset_token'
              - 'reset_url'
              - 'invite_token'
              - 'invite_url'
              - 'verify_token'
              - 'verify_url'
          WHERE id = ${job.id}::uuid
        `;
        if (linkedDeliveryId) {
          await db`
            UPDATE public.alert_deliveries
            SET status = 'DELIVERED', attempts = ${nextAttempts}, last_error = NULL, delivered_at = ${nowIso}::timestamptz
            WHERE id = ${linkedDeliveryId}::uuid
          `;
        }
        mailJobsSent += 1;
      } else if (nextAttempts >= maxAttempts) {
        await db`
          UPDATE public.mail_jobs
          SET
            status = 'FAILED',
            attempts = ${nextAttempts},
            last_error = ${errMsg},
            payload = payload
              - 'reset_token'
              - 'reset_url'
              - 'invite_token'
              - 'invite_url'
              - 'verify_token'
              - 'verify_url'
          WHERE id = ${job.id}::uuid
        `;
        if (linkedDeliveryId) {
          await db`
            UPDATE public.alert_deliveries
            SET status = 'FAILED', attempts = ${nextAttempts}, last_error = ${errMsg}
            WHERE id = ${linkedDeliveryId}::uuid
          `;
        }
        mailJobsFailed += 1;
      } else {
        const nextAttemptIso = new Date(nowMs + computeRetryBackoffMs(nextAttempts)).toISOString();
        await db`
          UPDATE public.mail_jobs
          SET attempts = ${nextAttempts}, next_attempt_at = ${nextAttemptIso}::timestamptz, last_error = ${errMsg}
          WHERE id = ${job.id}::uuid
        `;
        if (linkedDeliveryId) {
          await db`
            UPDATE public.alert_deliveries
            SET attempts = ${nextAttempts}, next_attempt_at = ${nextAttemptIso}::timestamptz, last_error = ${errMsg}
            WHERE id = ${linkedDeliveryId}::uuid
          `;
        }
        mailJobsRetried += 1;
      }
    } catch (error) {
      reportSystemEvent(db, {
        service: "worker",
        code: "worker_job_failed",
        subject: job.id,
        error,
        detail: { stage: "mail_job_dispatch", template: job.template },
      });
    }
  });

  return { mailJobsSent, mailJobsRetried, mailJobsFailed };
}
