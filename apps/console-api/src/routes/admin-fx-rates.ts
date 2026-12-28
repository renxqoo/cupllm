import {
  cancelFxRateVersionInputSchema,
  createFxRateVersionInputSchema,
  fxRateVersionsQuerySchema,
  GatewayError,
  type FxRateVersionView,
} from "@gateway/contracts";
import { extractPgCode, fastUuidV7 } from "@gateway/db";
import { reduceRational, validateFxRateVersion } from "@gateway/kernel";
import type { SQL } from "bun";
import type { Hono } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import {
  getClientIp,
  parseJsonBody,
  parseOptionalJsonBody,
  parseQuery,
  requireUuid,
  TS_ISO_FMT,
  writeAuditLog,
} from "../http.ts";
import { requireAdminAuth } from "../middleware/org-guard.ts";

const FX_COLUMNS = `
  id,
  base_currency,
  quote_currency,
  rate_numerator::text,
  rate_denominator::text,
  to_char(effective_from AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS effective_from,
  to_char(effective_to AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS effective_to,
  to_char(cancelled_at AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS cancelled_at,
  source_digest,
  to_char(created_at AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS created_at
`;

export async function syncPointsPerUsdSettingInTx(
  tx: SQL,
  rate: { readonly rate_numerator: string; readonly rate_denominator: string } | null,
  deleteWhenMissing = false,
): Promise<void> {
  if (!rate) {
    if (deleteWhenMissing) {
      await tx`DELETE FROM public.platform_settings WHERE key = 'points_per_usd'`;
    }
    return;
  }
  const reduced = reduceRational(BigInt(rate.rate_numerator), BigInt(rate.rate_denominator));
  if (
    reduced.denominator === 1n &&
    reduced.numerator >= 1n &&
    reduced.numerator <= 1_000_000_000n
  ) {
    await tx`
      INSERT INTO public.platform_settings (key, value, updated_at)
      VALUES ('points_per_usd', ${tx.json(Number(reduced.numerator))}, now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
    `;
  }
}

export function registerAdminFxRateRoutes(app: Hono<ConsoleEnv>, deps: ConsoleDeps): void {
  app.get("/admin/v1/fx-rates", requireAdminAuth, async (c) => {
    const query = parseQuery(c, fxRateVersionsQuerySchema);
    const rows = await deps.db.unsafe<FxRateVersionView[]>(
      `SELECT ${FX_COLUMNS}
       FROM public.fx_rate_versions
       WHERE ($1::text IS NULL OR base_currency = $1)
         AND ($2::text IS NULL OR quote_currency = $2)
         AND ($3::boolean = true OR cancelled_at IS NULL)
       ORDER BY effective_from DESC, created_at DESC, id DESC
       LIMIT $4`,
      [
        query.base_currency ?? null,
        query.quote_currency ?? null,
        query.include_cancelled,
        query.limit,
      ],
    );
    return c.json({ items: rows });
  });

  app.post("/admin/v1/fx-rates", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const input = await parseJsonBody(c, createFxRateVersionInputSchema);
    const effectiveFrom = input.effective_from ?? new Date().toISOString();
    const effectiveTo = input.effective_to ?? null;
    if (effectiveTo !== null && Date.parse(effectiveFrom) >= Date.parse(effectiveTo)) {
      throw new GatewayError(
        400,
        "validation_error",
        "effective_to must be strictly later than effective_from",
      );
    }

    const id = fastUuidV7();
    try {
      validateFxRateVersion({
        id,
        base_currency: input.base_currency,
        quote_currency: input.quote_currency,
        rate: { numerator: input.rate_numerator, denominator: input.rate_denominator },
        effective_from: effectiveFrom,
        ...(effectiveTo !== null ? { effective_to: effectiveTo } : {}),
      });
    } catch (error) {
      throw new GatewayError(
        400,
        "validation_error",
        error instanceof Error ? error.message : "Invalid FX rate version",
      );
    }

    const sourceDigest = new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify({
          base_currency: input.base_currency,
          quote_currency: input.quote_currency,
          rate_numerator: input.rate_numerator,
          rate_denominator: input.rate_denominator,
          effective_from: effectiveFrom,
          effective_to: effectiveTo,
        }),
      )
      .digest("hex");

    const ip = getClientIp(c);
    let fxRate: FxRateVersionView;
    try {
      fxRate = await deps.db.begin("isolation level read committed", async (tx) => {
        const currencies = await tx<{ code: string }[]>`
          SELECT code
          FROM public.currencies
          WHERE code IN (${input.base_currency}, ${input.quote_currency})
        `;
        const existingCodes = new Set(currencies.map((row) => row.code));
        if (!existingCodes.has(input.base_currency)) {
          throw new GatewayError(
            404,
            "currency_not_found",
            `Base currency not found: ${input.base_currency}`,
          );
        }
        if (!existingCodes.has(input.quote_currency)) {
          throw new GatewayError(
            404,
            "currency_not_found",
            `Quote currency not found: ${input.quote_currency}`,
          );
        }

        const [row] = await tx.unsafe<FxRateVersionView[]>(
          `INSERT INTO public.fx_rate_versions (
             id, base_currency, quote_currency, rate_numerator, rate_denominator,
             effective_from, effective_to, source_digest
           )
           VALUES ($1::uuid, $2, $3, $4::numeric, $5::numeric, $6::timestamptz, $7::timestamptz, $8)
           RETURNING ${FX_COLUMNS}`,
          [
            id,
            input.base_currency,
            input.quote_currency,
            input.rate_numerator,
            input.rate_denominator,
            effectiveFrom,
            effectiveTo,
            sourceDigest,
          ],
        );

        const nowMs = Date.now();
        if (
          input.base_currency === "USD" &&
          input.quote_currency === "POINTS" &&
          Date.parse(effectiveFrom) <= nowMs &&
          (effectiveTo === null || Date.parse(effectiveTo) > nowMs)
        ) {
          await syncPointsPerUsdSettingInTx(tx, {
            rate_numerator: input.rate_numerator,
            rate_denominator: input.rate_denominator,
          });
        }

        await writeAuditLog(tx, {
          actorUserId: auth.user.id,
          action: "fx_rate.create",
          targetType: "fx_rate_version",
          targetId: id,
          payload: {
            base_currency: input.base_currency,
            quote_currency: input.quote_currency,
            rate_numerator: input.rate_numerator,
            rate_denominator: input.rate_denominator,
            effective_from: effectiveFrom,
            effective_to: effectiveTo,
          },
          ip,
        });
        return row!;
      });
    } catch (error) {
      if (extractPgCode(error) === "23505") {
        throw new GatewayError(
          409,
          "fx_rate_conflict",
          "An active FX rate already exists for this pair and effective_from timestamp",
        );
      }
      throw error;
    }

    await deps.invalidator.bumpConfigEpoch();
    return c.json({ fx_rate: fxRate }, 201);
  });

  app.post("/admin/v1/fx-rates/:fxRateId/cancel", requireAdminAuth, async (c) => {
    const auth = c.get("auth")!;
    const fxRateId = requireUuid(c.req.param("fxRateId"), "fxRateId");
    const { reason } = await parseOptionalJsonBody(c, cancelFxRateVersionInputSchema, {});
    const ip = getClientIp(c);

    const fxRate = await deps.db.begin("isolation level read committed", async (tx) => {
      const [existing] = await tx<
        { id: string; base_currency: string; quote_currency: string; cancelled_at: string | null }[]
      >`
        SELECT id, base_currency, quote_currency, cancelled_at::text
        FROM public.fx_rate_versions
        WHERE id = ${fxRateId}::uuid
        FOR UPDATE
      `;
      if (!existing) {
        throw new GatewayError(404, "fx_rate_not_found", "FX rate version not found");
      }
      if (existing.cancelled_at !== null) {
        throw new GatewayError(
          409,
          "fx_rate_already_cancelled",
          "FX rate version is already cancelled",
        );
      }
      const [updated] = await tx.unsafe<FxRateVersionView[]>(
        `UPDATE public.fx_rate_versions
         SET cancelled_at = now()
         WHERE id = $1::uuid
         RETURNING ${FX_COLUMNS}`,
        [fxRateId],
      );
      if (existing.base_currency === "USD" && existing.quote_currency === "POINTS") {
        const [latestActive] = await tx<{ rate_numerator: string; rate_denominator: string }[]>`
          SELECT rate_numerator::text, rate_denominator::text
          FROM public.fx_rate_versions
          WHERE base_currency = 'USD'
            AND quote_currency = 'POINTS'
            AND cancelled_at IS NULL
            AND effective_from <= now()
            AND (effective_to IS NULL OR effective_to > now())
          ORDER BY effective_from DESC, id DESC
          LIMIT 1
        `;
        await syncPointsPerUsdSettingInTx(tx, latestActive ?? null, true);
      }
      await writeAuditLog(tx, {
        actorUserId: auth.user.id,
        action: "fx_rate.cancel",
        targetType: "fx_rate_version",
        targetId: fxRateId,
        payload: {
          base_currency: existing.base_currency,
          quote_currency: existing.quote_currency,
          ...(reason ? { reason } : {}),
        },
        ip,
      });
      return updated!;
    });

    await deps.invalidator.bumpConfigEpoch();
    return c.json({ fx_rate: fxRate });
  });
}
