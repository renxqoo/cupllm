import type { WalletGrantSource } from "@gateway/db";
import type { SQL } from "bun";
import type {
  QuotaGuard,
  RevokeWalletGrantInput,
  RevokeWalletGrantResult,
  StrRow,
} from "./types.ts";
import {
  applyWalletDeltaInTx,
  failBilling,
  runOrgMutation,
  singleGrantBreakdown,
  toBigInt,
  writeAdminAuditLog,
} from "./wallet-tx-primitives.ts";

type LockedGrantRow = StrRow<"id" | "organization_id" | "remaining_atoms"> & {
  source: WalletGrantSource;
  expired_at: string | null;
};

export async function revokeWalletGrant(
  db: SQL,
  quotaGuard: QuotaGuard | null,
  input: RevokeWalletGrantInput,
): Promise<RevokeWalletGrantResult> {
  const reason = input.reason.trim();
  const idempotencyKey = input.idempotencyKey.trim();
  if (!reason) failBilling("INVALID_ARGUMENT", "reason is required", 400);
  if (!idempotencyKey) failBilling("INVALID_ARGUMENT", "idempotencyKey is required", 400);

  return runOrgMutation(
    db,
    quotaGuard,
    { organizationId: input.organizationId, idempotencyKey },
    async (tx, wallet, existingTx) => {
      if (existingTx) {
        if (
          existingTx.kind !== "GRANT_EXPIRE" ||
          existingTx.reference_type !== "admin_grant_revoke" ||
          existingTx.reference_id !== input.grantId
        ) {
          failBilling(
            "IDEMPOTENCY_KEY_CONFLICT",
            "Idempotency key already used with different grant revocation parameters",
            409,
          );
        }
        const delta = toBigInt(existingTx.grant_delta_atoms, "grant_delta_atoms");
        return {
          applied: false,
          grantId: input.grantId,
          transactionId: existingTx.id,
          auditLogId: null,
          revokedAtoms: delta < 0n ? -delta : 0n,
        };
      }

      const [grant]: LockedGrantRow[] = await tx`
        SELECT id, organization_id, source, remaining_atoms::text, expired_at::text
        FROM public.wallet_grants
        WHERE id = ${input.grantId}::uuid
          AND organization_id = ${input.organizationId}::uuid
        FOR UPDATE
      `;
      if (!grant) {
        failBilling("GRANT_NOT_FOUND", "Wallet grant not found", 404);
      }
      const priorRemaining = toBigInt(grant.remaining_atoms, "remaining_atoms");
      if (priorRemaining <= 0n || grant.expired_at !== null) {
        failBilling(
          "GRANT_ALREADY_EXHAUSTED",
          "Wallet grant has no remaining atoms to revoke",
          409,
        );
      }

      await tx`
        UPDATE public.wallet_grants
        SET remaining_atoms = 0, expired_at = now()
        WHERE id = ${grant.id}::uuid
      `;

      const transactionId = await applyWalletDeltaInTx(
        tx,
        wallet,
        idempotencyKey,
        "GRANT_EXPIRE",
        [0n, -priorRemaining, 0n],
        {
          grantBreakdown: singleGrantBreakdown(grant.id, -priorRemaining),
          reference: ["admin_grant_revoke", grant.id],
        },
      );

      const auditLogId = await writeAdminAuditLog(
        tx,
        { actorUserId: input.actorUserId, organizationId: wallet.organizationId, ip: input.ip },
        "wallet.grant_revoke",
        ["wallet_grant", grant.id],
        {
          grant_id: grant.id,
          source: grant.source,
          revoked_atoms: `${priorRemaining}`,
          reason,
          idempotency_key: idempotencyKey,
          transaction_id: transactionId,
        },
      );

      return {
        applied: true,
        grantId: grant.id,
        transactionId,
        auditLogId,
        revokedAtoms: priorRemaining,
      };
    },
  );
}
