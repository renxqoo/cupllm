import {
  emailVerifyConfirmInputSchema,
  GatewayError,
  passwordResetConfirmInputSchema,
  passwordResetRequestInputSchema,
} from "@gateway/contracts";
import { fastUuidV7 } from "@gateway/db";
import type { SQL } from "bun";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  getClientIp,
  parseJsonBody,
  parseJsonField,
  RateLimitExceededError,
  writeAuditLog,
} from "../http.ts";
import { generateOpaqueToken, hashPassword, hashSessionToken } from "../security.ts";
import { requireClientAuth } from "../middleware/org-guard.ts";
import { sanitizeClaimedUnverifiedAccountTx } from "../oauth-account.ts";
import { awardSignupBonusInTx, syncSignupBonusBalanceBestEffort } from "../signup-bonus.ts";

const PASSWORD_RESET_TTL_MS = 30 * 60_000;
const ACCOUNT_ACTIVATION_TTL_MS = 72 * 3_600_000;
const EMAIL_VERIFY_TTL_MS = 24 * 3_600_000;

type TokenMailRow = {
  id: string;
  template: string;
  recipient_email: string;
  payload: Record<string, unknown> | string;
};

function assertValidResetMailRow(
  mailRow: TokenMailRow | undefined,
  nowMs: number,
): { readonly mailRow: TokenMailRow; readonly userId: string } {
  if (!mailRow) {
    throw new GatewayError(400, "invalid_reset_token", "Password reset token is invalid");
  }
  const payload = parseJsonField<Record<string, unknown>>(mailRow.payload, {});
  if (payload.used_at !== null && payload.used_at !== undefined) {
    throw new GatewayError(
      400,
      "invalid_reset_token",
      "Password reset token has already been used",
    );
  }
  const expiresAtMs =
    typeof payload.expires_at === "string" ? Date.parse(payload.expires_at) : Number.NaN;
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    throw new GatewayError(400, "reset_token_expired", "Password reset token has expired");
  }
  const userId = typeof payload.user_id === "string" ? payload.user_id : "";
  if (!userId) {
    throw new GatewayError(400, "invalid_reset_token", "Password reset token is invalid");
  }
  return { mailRow, userId };
}

export async function enqueuePasswordResetInTx(
  tx: SQL,
  deps: ConsoleDeps,
  params: {
    readonly userId: string;
    readonly email: string;
    readonly actorUserId: string;
    readonly action:
      "auth.password_reset_request" | "user.admin_password_reset" | "user.admin_activation_invite";
    readonly purpose?: "PASSWORD_RESET" | "ACCOUNT_ACTIVATION";
    readonly organizationName?: string;
    readonly ttlMs?: number;
    readonly ip: string | null;
  },
): Promise<{ readonly mailJobId: string; readonly expiresAt: string; readonly actionUrl: string }> {
  const purpose = params.purpose ?? "PASSWORD_RESET";
  const ttlMs =
    params.ttlMs ??
    (purpose === "ACCOUNT_ACTIVATION" ? ACCOUNT_ACTIVATION_TTL_MS : PASSWORD_RESET_TTL_MS);
  const resetToken = generateOpaqueToken(32);
  const tokenHash = hashSessionToken(resetToken, deps.config.keyPepper);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();
  const clientOrigin = deps.config.clientOrigins[0] ?? "http://127.0.0.1:5174";
  const actionUrl =
    purpose === "ACCOUNT_ACTIVATION"
      ? `${clientOrigin}/reset-password?token=${encodeURIComponent(resetToken)}&mode=activate`
      : `${clientOrigin}/reset-password?token=${encodeURIComponent(resetToken)}`;
  const subject =
    purpose === "ACCOUNT_ACTIVATION"
      ? params.organizationName
        ? `Activate your Super Token Gateway account (${params.organizationName})`
        : "Activate your Super Token Gateway account"
      : "Reset your Super Token Gateway password";

  await tx`
    UPDATE public.mail_jobs
    SET
      payload = (payload - 'reset_token' - 'reset_url') || ${tx.json({ used_at: nowIso, superseded: true })},
      status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END,
      last_error = CASE WHEN status = 'PENDING' THEN 'superseded' ELSE last_error END
    WHERE template IN ('PASSWORD_RESET', 'ACCOUNT_ACTIVATION')
      AND recipient_email = ${params.email}
      AND payload->>'used_at' IS NULL
  `;

  const mailJobId = fastUuidV7();
  await tx`
    INSERT INTO public.mail_jobs (
      id, recipient_email, template, subject, payload, status, attempts, next_attempt_at
    )
    VALUES (
      ${mailJobId}::uuid,
      ${params.email},
      ${purpose},
      ${subject},
      ${tx.json({
        ...(params.organizationName ? { organization_name: params.organizationName } : {}),
        user_id: params.userId,
        token_hash: tokenHash,
        reset_token: resetToken,
        reset_url: actionUrl,
        expires_at: expiresAt,
        used_at: null,
      })},
      'PENDING',
      0,
      now()
    )
  `;

  await writeAuditLog(tx, {
    actorUserId: params.actorUserId,
    action: params.action,
    targetType: "user",
    targetId: params.userId,
    payload: { mail_job_id: mailJobId, purpose, expires_at: expiresAt },
    ip: params.ip,
  });

  return { mailJobId, expiresAt, actionUrl };
}

export function registerClientPasswordResetRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.post("/api/v1/auth/password-reset/request", async (c) => {
    const input = await parseJsonBody(c, passwordResetRequestInputSchema);
    const ip = getClientIp(c);
    const decision = await deps.authRateLimiter.checkAndConsumeIpAttempt({
      scope: "client",
      ip: ip ?? "unknown",
      bucket: "password-reset-request",
      maxAttempts: 20,
      windowSec: 900,
    });
    if (!decision.allowed) {
      throw new RateLimitExceededError(
        "Too many password reset requests; please try again later",
        decision.retryAfterSec,
      );
    }
    const [user] = await deps.db<{ id: string; email: string; disabled: boolean }[]>`
      SELECT id, email, disabled
      FROM public.users
      WHERE email = ${input.email}
    `;
    if (!user || user.disabled) {
      return c.json({ accepted: true }, 202);
    }

    await deps.db.begin("isolation level read committed", async (tx) => {
      await enqueuePasswordResetInTx(tx, deps, {
        userId: user.id,
        email: user.email,
        actorUserId: user.id,
        action: "auth.password_reset_request",
        ip,
      });
    });

    return c.json({ accepted: true }, 202);
  });

  app.post("/api/v1/auth/password-reset/confirm", async (c) => {
    const input = await parseJsonBody(c, passwordResetConfirmInputSchema);
    const ip = getClientIp(c);
    const decision = await deps.authRateLimiter.checkAndConsumeIpAttempt({
      scope: "client",
      ip: ip ?? "unknown",
      bucket: "password-reset-confirm",
      maxAttempts: 20,
      windowSec: 900,
    });
    if (!decision.allowed) {
      throw new RateLimitExceededError(
        "Too many password reset attempts; please try again later",
        decision.retryAfterSec,
      );
    }
    const tokenHash = hashSessionToken(input.token, deps.config.keyPepper);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const [preMailRow] = await deps.db<TokenMailRow[]>`
      SELECT id, template, recipient_email, payload
      FROM public.mail_jobs
      WHERE template IN ('PASSWORD_RESET', 'ACCOUNT_ACTIVATION')
        AND payload->>'token_hash' = ${tokenHash}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const preValidated = assertValidResetMailRow(preMailRow, nowMs);
    const [preUser] = await deps.db<{ id: string; disabled: boolean }[]>`
      SELECT id, disabled
      FROM public.users
      WHERE id = ${preValidated.userId}::uuid
    `;
    if (!preUser) {
      throw new GatewayError(400, "invalid_reset_token", "Password reset token is invalid");
    }
    if (preUser.disabled) {
      throw new GatewayError(403, "account_disabled", "User account is disabled");
    }

    const newPasswordHash = await hashPassword(input.new_password);

    const outcome = await deps.db.begin("isolation level read committed", async (tx) => {
      const [mailRow] = await tx<TokenMailRow[]>`
        SELECT id, template, recipient_email, payload
        FROM public.mail_jobs
        WHERE template IN ('PASSWORD_RESET', 'ACCOUNT_ACTIVATION')
          AND payload->>'token_hash' = ${tokenHash}
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;
      const validated = assertValidResetMailRow(mailRow, Date.now());

      const [user] = await tx<{ id: string; disabled: boolean; email_verified: boolean }[]>`
        SELECT id, disabled, email_verified
        FROM public.users
        WHERE id = ${validated.userId}::uuid
        FOR UPDATE
      `;
      if (!user) {
        throw new GatewayError(400, "invalid_reset_token", "Password reset token is invalid");
      }
      if (user.disabled) {
        throw new GatewayError(403, "account_disabled", "User account is disabled");
      }

      const claimedUnverified =
        validated.mailRow.template === "PASSWORD_RESET" && !user.email_verified;

      await tx`
        UPDATE public.users
        SET password_hash = ${newPasswordHash}, email_verified = true
        WHERE id = ${user.id}::uuid
      `;

      await tx`
        UPDATE public.mail_jobs
        SET
          payload = (payload - 'reset_token' - 'reset_url') || ${tx.json({ used_at: nowIso })},
          status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END,
          last_error = CASE
            WHEN status = 'PENDING' THEN
              CASE WHEN id = ${validated.mailRow.id}::uuid THEN 'already_used' ELSE 'superseded' END
            ELSE last_error
          END
        WHERE template IN ('PASSWORD_RESET', 'ACCOUNT_ACTIVATION')
          AND recipient_email = ${validated.mailRow.recipient_email}
          AND (id = ${validated.mailRow.id}::uuid OR payload->>'used_at' IS NULL)
      `;

      const revokedSessions = await tx<{ id: string }[]>`
        DELETE FROM public.sessions
        WHERE user_id = ${user.id}::uuid
        RETURNING id
      `;

      const revokedKeyHashes = claimedUnverified
        ? await sanitizeClaimedUnverifiedAccountTx(tx, {
            userId: user.id,
            email: validated.mailRow.recipient_email,
            nowIso,
            supersedeReason: "superseded_by_password_reset_claim",
          })
        : [];

      await writeAuditLog(tx, {
        actorUserId: user.id,
        action: "auth.password_reset_confirm",
        targetType: "user",
        targetId: user.id,
        payload: {
          mail_job_id: validated.mailRow.id,
          revoked_sessions_count: revokedSessions.length,
          ...(claimedUnverified
            ? {
                claimed_unverified_account: true,
                revoked_api_keys_count: revokedKeyHashes.length,
              }
            : {}),
        },
        ip,
      });

      const bonusSnapshot = claimedUnverified
        ? await awardSignupBonusInTx(tx, { userId: user.id, ip })
        : null;
      return { bonusSnapshot, claimedUnverified, revokedKeyHashes };
    });
    if (outcome.claimedUnverified || outcome.revokedKeyHashes.length > 0) {
      await deps.invalidator.revokeApiKeyHashes(outcome.revokedKeyHashes);
    }
    await syncSignupBonusBalanceBestEffort(deps.db, deps.quotaGuard, outcome.bonusSnapshot);

    return c.json({ reset: true });
  });

  app.post("/api/v1/auth/verify-email/request", requireClientAuth, async (c) => {
    const auth = c.get("auth")!;
    const ip = getClientIp(c);
    const decision = await deps.authRateLimiter.checkAndConsumeIpAttempt({
      scope: "client",
      ip: ip ?? "unknown",
      bucket: `verify-email-request:${auth.user.id}`,
      maxAttempts: 5,
      windowSec: 900,
    });
    if (!decision.allowed) {
      throw new RateLimitExceededError(
        "Too many verification email requests; please try again later",
        decision.retryAfterSec,
      );
    }

    const verifyToken = generateOpaqueToken(32);
    const tokenHash = hashSessionToken(verifyToken, deps.config.keyPepper);
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + EMAIL_VERIFY_TTL_MS).toISOString();
    const clientOrigin = deps.config.clientOrigins[0] ?? "http://127.0.0.1:5174";
    const verifyUrl = `${clientOrigin}/verify-email?token=${encodeURIComponent(verifyToken)}`;

    const result = await deps.db.begin("isolation level read committed", async (tx) => {
      const [user] = await tx<{ id: string; email: string; email_verified: boolean }[]>`
        SELECT id, email, email_verified
        FROM public.users
        WHERE id = ${auth.user.id}::uuid
        FOR UPDATE
      `;
      if (!user) {
        throw new GatewayError(404, "user_not_found", "User not found");
      }
      if (user.email_verified) {
        throw new GatewayError(409, "email_already_verified", "Email is already verified");
      }

      await tx`
        UPDATE public.mail_jobs
        SET
          payload = (payload - 'verify_token' - 'verify_url') || ${tx.json({ used_at: nowIso, superseded: true })},
          status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END,
          last_error = CASE WHEN status = 'PENDING' THEN 'superseded' ELSE last_error END
        WHERE template = 'EMAIL_VERIFY'
          AND recipient_email = ${user.email}
          AND payload->>'used_at' IS NULL
      `;

      const mailJobId = fastUuidV7();
      await tx`
        INSERT INTO public.mail_jobs (
          id, recipient_email, template, subject, payload, status, attempts, next_attempt_at
        )
        VALUES (
          ${mailJobId}::uuid,
          ${user.email},
          'EMAIL_VERIFY',
          'Verify your Super Token Gateway email',
          ${tx.json({
            user_id: user.id,
            token_hash: tokenHash,
            verify_token: verifyToken,
            verify_url: verifyUrl,
            expires_at: expiresAt,
            used_at: null,
          })},
          'PENDING',
          0,
          now()
        )
      `;

      await writeAuditLog(tx, {
        actorUserId: user.id,
        action: "auth.email_verify_request",
        targetType: "user",
        targetId: user.id,
        payload: { mail_job_id: mailJobId, expires_at: expiresAt },
        ip,
      });

      return { mailJobId, expiresAt };
    });

    return c.json(
      {
        accepted: true,
        mail_job_id: result.mailJobId,
        expires_at: result.expiresAt,
      },
      202,
    );
  });

  app.post("/api/v1/auth/verify-email/confirm", async (c) => {
    const input = await parseJsonBody(c, emailVerifyConfirmInputSchema);
    const ip = getClientIp(c);
    const decision = await deps.authRateLimiter.checkAndConsumeIpAttempt({
      scope: "client",
      ip: ip ?? "unknown",
      bucket: "email-verify-confirm",
      maxAttempts: 20,
      windowSec: 900,
    });
    if (!decision.allowed) {
      throw new RateLimitExceededError(
        "Too many email verification attempts; please try again later",
        decision.retryAfterSec,
      );
    }
    const tokenHash = hashSessionToken(input.token, deps.config.keyPepper);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const verified = await deps.db.begin("isolation level read committed", async (tx) => {
      const [mailRow] = await tx<TokenMailRow[]>`
        SELECT id, template, recipient_email, payload
        FROM public.mail_jobs
        WHERE template = 'EMAIL_VERIFY'
          AND payload->>'token_hash' = ${tokenHash}
        ORDER BY created_at DESC
        LIMIT 1
        FOR UPDATE
      `;
      if (!mailRow) {
        throw new GatewayError(400, "invalid_verify_token", "Email verification token is invalid");
      }
      const payload = parseJsonField<Record<string, unknown>>(mailRow.payload, {});
      if (payload.used_at !== null && payload.used_at !== undefined) {
        throw new GatewayError(
          400,
          "invalid_verify_token",
          "Email verification token has already been used",
        );
      }
      const expiresAtMs =
        typeof payload.expires_at === "string" ? Date.parse(payload.expires_at) : Number.NaN;
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        throw new GatewayError(400, "verify_token_expired", "Email verification token has expired");
      }
      const userId = typeof payload.user_id === "string" ? payload.user_id : "";
      if (!userId) {
        throw new GatewayError(400, "invalid_verify_token", "Email verification token is invalid");
      }

      const [user] = await tx<{ id: string; disabled: boolean }[]>`
        SELECT id, disabled
        FROM public.users
        WHERE id = ${userId}::uuid
        FOR UPDATE
      `;
      if (!user) {
        throw new GatewayError(400, "invalid_verify_token", "Email verification token is invalid");
      }
      if (user.disabled) {
        throw new GatewayError(403, "account_disabled", "User account is disabled");
      }

      await tx`
        UPDATE public.users
        SET email_verified = true
        WHERE id = ${user.id}::uuid
      `;

      await tx`
        UPDATE public.mail_jobs
        SET
          payload = (payload - 'verify_token' - 'verify_url') || ${tx.json({ used_at: nowIso })},
          status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END,
          last_error = CASE
            WHEN status = 'PENDING' THEN
              CASE WHEN id = ${mailRow.id}::uuid THEN 'already_used' ELSE 'superseded' END
            ELSE last_error
          END
        WHERE template = 'EMAIL_VERIFY'
          AND recipient_email = ${mailRow.recipient_email}
          AND (id = ${mailRow.id}::uuid OR payload->>'used_at' IS NULL)
      `;

      await writeAuditLog(tx, {
        actorUserId: user.id,
        action: "auth.email_verify_confirm",
        targetType: "user",
        targetId: user.id,
        payload: { mail_job_id: mailRow.id },
        ip,
      });

      return {
        userId: user.id,
        bonusSnapshot: await awardSignupBonusInTx(tx, {
          userId: user.id,
          ip,
        }),
      };
    });
    await syncSignupBonusBalanceBestEffort(deps.db, deps.quotaGuard, verified.bonusSnapshot);

    return c.json({ verified: true, user_id: verified.userId });
  });
}
