import { timingSafeEqual } from "node:crypto";
import { grantCreditInTx, type HydratedOrgBalance } from "@gateway/billing";
import {
  GatewayError,
  luaSafeAtomsSchema,
  normalizedEmailSchema,
  quickstartBootstrapInputSchema,
  type AuthUserView,
  type ChannelKeyView,
  type ChannelView,
  type ModelRouteView,
  type ModelView,
} from "@gateway/contracts";
import { fastUuidV7, loadCurrencyDecimalsMap } from "@gateway/db";
import { encryptWithKeyring } from "@gateway/runtime";
import { z } from "zod";
import type { ConsoleDeps } from "./deps.ts";
import { TS_ISO_FMT, writeAuditLog } from "./http.ts";
import {
  CHANNEL_COLUMNS,
  CHANNEL_KEY_COLUMNS,
  DEFAULT_MODEL_CAPABILITIES,
  mapChannel,
  mapModel,
  mapRoute,
  MODEL_COLUMNS,
  ROUTE_COLUMNS,
  type RawChannelRow,
  type RawModelRow,
  type RawRouteRow,
} from "./lib/catalog-queries.ts";
import {
  publishDisplayRateCardsInTx,
  resolveEffectiveFromInTx,
  type DisplayRateCardPublishSpec,
} from "./lib/pricing-versions.ts";
import {
  assertSettlementCurrencyEnabled,
  createOrgWithWalletInTx,
  defaultPersonalOrgName,
  readDefaultSettlementCurrency,
} from "./org-provisioning.ts";
import {
  createSessionRecord,
  generateApiKey,
  hashApiKey,
  hashPassword,
  maskSecret,
  resolveSessionFromRequest,
} from "./security.ts";

const QUICKSTART_BOOTSTRAP_LOCK_KEY = 88421020;

export const quickstartBootstrapExtendedSchema = quickstartBootstrapInputSchema
  .extend({
    admin_email: normalizedEmailSchema.optional(),
    admin_password: z.string().min(8).max(128).optional(),
    admin_name: z.string().trim().min(1).max(120).optional(),
    initial_grant_atoms: luaSafeAtomsSchema.optional(),
    allow_negative_margin: z.boolean().optional(),
  })
  .strict();

export type QuickstartBootstrapExtendedInput = z.infer<typeof quickstartBootstrapExtendedSchema>;

type QuickstartStatusRow = {
  has_super_admin: boolean;
  has_active_super_admin: boolean;
  has_channel: boolean;
  has_model: boolean;
};

export type QuickstartStatusResponse = {
  readonly initialized: boolean;
  readonly has_super_admin: boolean;
  readonly has_active_super_admin: boolean;
  readonly has_channel: boolean;
  readonly has_model: boolean;
  readonly requires_bootstrap_token: boolean;
  readonly bootstrap_token_configured: boolean;
  readonly bootstrap_locked: boolean;
};

export type QuickstartBootstrapResponse = {
  readonly channel: ChannelView;
  readonly channel_key: ChannelKeyView;
  readonly models: ModelView[];
  readonly routes: ModelRouteView[];
  readonly demo_api_key: { id: string; key_prefix: string; secret_key: string } | null;
  readonly organization_id: string;
  readonly admin_user: AuthUserView;
};

function matchesBootstrapToken(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function assertFirstRunAuthConfig(
  deps: ConsoleDeps,
  providedBootstrapToken: string | undefined,
): void {
  if (!deps.config.insecureLocalDev && !deps.config.adminBootstrapToken) {
    throw new GatewayError(
      403,
      "bootstrap_token_required",
      "ADMIN_BOOTSTRAP_TOKEN must be configured before initial bootstrap in production",
    );
  }
  if (
    deps.config.adminBootstrapToken &&
    !matchesBootstrapToken(providedBootstrapToken, deps.config.adminBootstrapToken)
  ) {
    throw new GatewayError(
      403,
      "invalid_bootstrap_token",
      "Invalid or missing admin bootstrap token",
    );
  }
}

export async function readQuickstartStatus(deps: ConsoleDeps): Promise<QuickstartStatusResponse> {
  const [row] = await deps.db<QuickstartStatusRow[]>`
    SELECT
      EXISTS (SELECT 1 FROM public.users WHERE role = 'SUPER_ADMIN') AS has_super_admin,
      EXISTS (
        SELECT 1 FROM public.users WHERE role = 'SUPER_ADMIN' AND disabled = false
      ) AS has_active_super_admin,
      EXISTS (SELECT 1 FROM public.channels WHERE enabled = true) AS has_channel,
      EXISTS (SELECT 1 FROM public.models WHERE enabled = true AND kind = 'model') AS has_model
  `;
  const hasSuperAdmin = row?.has_super_admin === true;
  const hasActiveSuperAdmin = row?.has_active_super_admin === true;
  const hasChannel = row?.has_channel === true;
  const hasModel = row?.has_model === true;
  const bootstrapTokenConfigured = Boolean(deps.config.adminBootstrapToken);
  const bootstrapLocked =
    !hasSuperAdmin && !deps.config.insecureLocalDev && !bootstrapTokenConfigured;
  return {
    initialized: hasSuperAdmin && hasChannel && hasModel,
    has_super_admin: hasSuperAdmin,
    has_active_super_admin: hasActiveSuperAdmin,
    has_channel: hasChannel,
    has_model: hasModel,
    requires_bootstrap_token: bootstrapTokenConfigured || bootstrapLocked,
    bootstrap_token_configured: bootstrapTokenConfigured,
    bootstrap_locked: bootstrapLocked,
  };
}

export async function executeQuickstartBootstrap(
  deps: ConsoleDeps,
  params: {
    readonly input: QuickstartBootstrapExtendedInput;
    readonly presetKey: string;
    readonly baseUrl: string;
    readonly cookieHeader: string | undefined;
    readonly providedBootstrapToken: string | undefined;
    readonly ip: string | null;
    readonly userAgent: string | null;
  },
): Promise<{
  readonly response: QuickstartBootstrapResponse;
  readonly newAdminCookie: string | null;
}> {
  const { input, presetKey, baseUrl, cookieHeader, providedBootstrapToken, ip, userAgent } = params;

  const sessionCheck = await resolveSessionFromRequest({
    db: deps.db,
    config: deps.config,
    audience: "admin",
    cookieHeader,
  });

  const [preAdminCheck] = await deps.db<{ exists: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM public.users WHERE role = 'SUPER_ADMIN') AS exists
  `;
  const preHasSuperAdmin = preAdminCheck?.exists === true;
  let passwordHash: string | null = null;
  if (preHasSuperAdmin) {
    if (!sessionCheck.ok) {
      throw new GatewayError(sessionCheck.status, sessionCheck.code, sessionCheck.message);
    }
  } else {
    assertFirstRunAuthConfig(deps, providedBootstrapToken);
    if (!input.admin_email || !input.admin_password) {
      throw new GatewayError(
        400,
        "validation_error",
        "admin_email and admin_password are required for initial bootstrap",
      );
    }
    passwordHash = await hashPassword(input.admin_password);
  }

  const seenPublicIds = new Set<string>();
  const dedupedModels = input.models.filter((seed) => {
    if (seenPublicIds.has(seed.public_id)) return false;
    seenPublicIds.add(seed.public_id);
    return true;
  });
  const allowNegativeMargin = input.allow_negative_margin === true;
  const initialGrant = input.initial_grant_atoms ? BigInt(input.initial_grant_atoms) : 0n;

  const result = await deps.db.begin("isolation level read committed", async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${QUICKSTART_BOOTSTRAP_LOCK_KEY})`;

    const [adminExists] = await tx<{ exists: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM public.users WHERE role = 'SUPER_ADMIN') AS exists
    `;
    const hasSuperAdmin = adminExists?.exists === true;

    let actorUser: AuthUserView;
    let organizationId: string;
    let newAdminCookie: string | null = null;

    const decimalsMap = await loadCurrencyDecimalsMap(tx);

    if (!hasSuperAdmin) {
      assertFirstRunAuthConfig(deps, providedBootstrapToken);
      if (!input.admin_email || !input.admin_password) {
        throw new GatewayError(
          400,
          "validation_error",
          "admin_email and admin_password are required for initial bootstrap",
        );
      }
      const effectivePasswordHash = passwordHash ?? (await hashPassword(input.admin_password));
      const validatedDefaultCurrency = input.default_settlement_currency
        ? await assertSettlementCurrencyEnabled(tx, input.default_settlement_currency)
        : undefined;
      const adminName = input.admin_name ?? input.admin_email.split("@")[0] ?? "Admin";
      const [createdUser] = await tx<AuthUserView[]>`
        INSERT INTO public.users (email, email_verified, password_hash, name, role)
        VALUES (${input.admin_email}, true, ${effectivePasswordHash}, ${adminName}, 'SUPER_ADMIN')
        RETURNING
          id,
          email,
          email_verified,
          name,
          avatar_url,
          role,
          disabled,
          to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at
      `;
      actorUser = createdUser!;
      if (validatedDefaultCurrency) {
        await tx`
          INSERT INTO public.platform_settings (key, value, updated_at)
          VALUES (
            'default_settlement_currency',
            ${tx.json(validatedDefaultCurrency)},
            now()
          )
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        `;
      }
      const currency = validatedDefaultCurrency ?? (await readDefaultSettlementCurrency(tx));
      const org = await createOrgWithWalletInTx(tx, {
        ownerUserId: actorUser.id,
        name: defaultPersonalOrgName(adminName),
        kind: "PERSONAL",
        settlementCurrency: currency,
        isInternal: true,
      });
      organizationId = org.id;
      const createdSession = await createSessionRecord({
        sql: tx,
        config: deps.config,
        userId: actorUser.id,
        audience: "admin",
        ip,
        userAgent,
      });
      newAdminCookie = createdSession.cookieHeader;
    } else {
      if (!sessionCheck.ok) {
        throw new GatewayError(sessionCheck.status, sessionCheck.code, sessionCheck.message);
      }
      actorUser = sessionCheck.auth.user;
      const [personalOrg] = await tx<{ id: string }[]>`
        SELECT o.id
        FROM public.organizations o
        JOIN public.org_members m ON m.organization_id = o.id
        WHERE m.user_id = ${actorUser.id}::uuid
        ORDER BY (o.kind = 'PERSONAL') DESC, o.created_at ASC
        LIMIT 1
      `;
      if (personalOrg) {
        organizationId = personalOrg.id;
      } else {
        const currency = await readDefaultSettlementCurrency(tx);
        const created = await createOrgWithWalletInTx(tx, {
          ownerUserId: actorUser.id,
          name: defaultPersonalOrgName(actorUser.name || "Admin"),
          kind: "PERSONAL",
          settlementCurrency: currency,
          isInternal: true,
        });
        organizationId = created.id;
      }
    }

    const channelId = fastUuidV7();
    const [rawChannel] = await tx.unsafe<RawChannelRow[]>(
      `INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy)
       VALUES ($1::uuid, $2, $3, $4, '{}'::jsonb)
       RETURNING ${CHANNEL_COLUMNS}`,
      [channelId, input.channel_name, presetKey, baseUrl],
    );
    const channel = mapChannel(rawChannel!);

    const channelKeyId = fastUuidV7();
    const encryptedSecret = encryptWithKeyring(
      input.api_key,
      deps.config.encryptionKeyring,
      `channel_key:${channelId}:${channelKeyId}`,
    );
    const secretHint = maskSecret(input.api_key);
    const [channelKey] = await tx.unsafe<ChannelKeyView[]>(
      `INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)
       RETURNING ${CHANNEL_KEY_COLUMNS}`,
      [channelKeyId, channelId, input.key_label, encryptedSecret, secretHint],
    );

    const effectiveFromIso = await resolveEffectiveFromInTx(tx);
    const models: ModelView[] = [];
    const routes: ModelRouteView[] = [];
    const displayCards: DisplayRateCardPublishSpec[] = [];
    const requestedPublicIds = dedupedModels.map((seed) => seed.public_id);
    const existingRawRows =
      requestedPublicIds.length > 0
        ? await tx.unsafe<RawModelRow[]>(
            `SELECT ${MODEL_COLUMNS}
             FROM public.models
             WHERE public_id = ANY($1::text[])
             ORDER BY id ASC
             FOR UPDATE`,
            [requestedPublicIds],
          )
        : [];
    const existingByPublicId = new Map(existingRawRows.map((row) => [row.public_id, row]));
    for (const seed of dedupedModels) {
      const existingRaw = existingByPublicId.get(seed.public_id);
      let model: ModelView;
      if (existingRaw) {
        model = mapModel(existingRaw);
      } else {
        const modelId = fastUuidV7();
        const [insertedRaw] = await tx.unsafe<RawModelRow[]>(
          `INSERT INTO public.models (
             id, public_id, display_name, provider_family, capabilities
           )
           VALUES ($1::uuid, $2, $3, $4, $5::text[])
           RETURNING ${MODEL_COLUMNS}`,
          [
            modelId,
            seed.public_id,
            seed.display_name ?? seed.public_id,
            presetKey,
            [...DEFAULT_MODEL_CAPABILITIES],
          ],
        );
        model = mapModel(insertedRaw!);
      }
      models.push(model);

      const [rawRoute] = await tx.unsafe<RawRouteRow[]>(
        `INSERT INTO public.model_routes (model_id, channel_id, upstream_model_id)
         VALUES ($1::uuid, $2::uuid, $3)
         RETURNING ${ROUTE_COLUMNS}`,
        [model.id, channelId, seed.upstream_model_id],
      );
      routes.push(mapRoute(rawRoute!));

      const supplierRates = seed.supplier_rates_usd ?? { input: "0", output: "0" };
      const customerRates = seed.customer_rates_usd ?? supplierRates;
      const checkNegativeMargin =
        seed.supplier_rates_usd !== undefined && seed.customer_rates_usd !== undefined;
      displayCards.push(
        {
          model,
          side: "SUPPLIER",
          currency: "USD",
          displayRates: supplierRates,
          checkNegativeMargin: false,
        },
        {
          model,
          side: "CUSTOMER",
          currency: "USD",
          displayRates: customerRates,
          checkNegativeMargin,
        },
      );
    }

    await publishDisplayRateCardsInTx(tx, {
      cards: displayCards,
      decimalsMap,
      effectiveFrom: effectiveFromIso,
      source: "MANUAL",
      allowNegativeMargin,
      errorLabel: "Quickstart",
      resolveLifecycle: false,
    });

    let demoApiKey: { id: string; key_prefix: string; secret_key: string } | null = null;
    if (input.create_demo_api_key) {
      const generated = generateApiKey();
      const keyHash = hashApiKey(generated.secretKey, deps.config.keyPepper);
      const [insertedKey] = await tx<{ id: string }[]>`
        INSERT INTO public.api_keys (
          organization_id, created_by_user_id, name, key_prefix, key_hash
        )
        VALUES (
          ${organizationId}::uuid,
          ${actorUser.id}::uuid,
          'Quickstart API Key',
          ${generated.keyPrefix},
          ${keyHash}
        )
        RETURNING id
      `;
      demoApiKey = {
        id: insertedKey!.id,
        key_prefix: generated.keyPrefix,
        secret_key: generated.secretKey,
      };
    }

    let grantSyncSnapshot: HydratedOrgBalance | null = null;
    if (initialGrant > 0n) {
      const granted = await grantCreditInTx(tx, {
        organizationId,
        source: "ADMIN_GRANT",
        amountAtoms: initialGrant,
        idempotencyKey: `quickstart_grant:${channelId}`,
        referenceType: "quickstart_bootstrap",
        referenceId: channelId,
      });
      grantSyncSnapshot = granted.syncSnapshot;
    }

    await writeAuditLog(tx, {
      actorUserId: actorUser.id,
      action: "quickstart.bootstrap",
      targetType: "channel",
      targetId: channelId,
      payload: {
        channel_name: channel.name,
        provider_preset: channel.provider_preset,
        model_count: models.length,
        first_run: !hasSuperAdmin,
      },
      ip,
    });

    return {
      response: {
        channel,
        channel_key: channelKey!,
        models,
        routes,
        demo_api_key: demoApiKey,
        organization_id: organizationId,
        admin_user: actorUser,
      },
      newAdminCookie,
      grantSyncSnapshot,
    };
  });

  if (result.grantSyncSnapshot) {
    await deps.quotaGuard.syncBalance(result.grantSyncSnapshot).catch(() => undefined);
  }

  await deps.invalidator.bumpConfigEpoch();
  return {
    response: result.response,
    newAdminCookie: result.newAdminCookie,
  };
}
