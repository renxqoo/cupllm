import { creditTopup, type QuotaGuard } from "@gateway/billing";
import { fastUuidV7 } from "@gateway/db";
import type { SettlementCurrency } from "@gateway/kernel";
import { encryptWithKeyring, parseEncryptionKeyring, verifier } from "@gateway/runtime";
import type { SQL } from "bun";

export const ENCRYPTION_KEYS =
  "v1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
export const KEY_PEPPER = "v6-durability-verification-pepper-0123456789";

export type SeededOrg = {
  readonly orgId: string;
  readonly keyId: string;
  readonly rawKey: string;
  readonly currency: SettlementCurrency;
};

export async function seedDurabilityData(
  db: SQL,
  quotaGuard: QuotaGuard,
  mockBaseUrl: string,
): Promise<{ readonly usdOrg: SeededOrg; readonly pointsOrg: SeededOrg }> {
  const keyring = parseEncryptionKeyring(ENCRYPTION_KEYS);
  const [modelId, channelId, channelKeyId] = [fastUuidV7(), fastUuidV7(), fastUuidV7()];
  await db`
    INSERT INTO public.models (id, public_id, display_name, provider_family, capabilities, context_window, max_output_tokens)
    VALUES (${modelId}::uuid, 'gpt-4o', 'GPT-4o', 'openai', ARRAY['chat', 'responses'], 128000, 16384)
  `;
  await db`
    INSERT INTO public.channels (id, name, provider_preset, base_url, routing_policy, cost_multiplier_bps, priority, weight)
    VALUES (${channelId}::uuid, 'durability-openai', 'openai', ${`${mockBaseUrl}/openai`}, '{}'::jsonb, 10000, 100, 100)
  `;
  const encrypted = encryptWithKeyring(
    "sk-durability-upstream",
    keyring,
    `channel_key:${channelId}:${channelKeyId}`,
  );
  await db`
    INSERT INTO public.channel_keys (id, channel_id, label, encrypted_secret, secret_hint, weight)
    VALUES (${channelKeyId}::uuid, ${channelId}::uuid, 'primary', ${encrypted}, '...ream', 100)
  `;
  await db`
    INSERT INTO public.model_routes (id, model_id, channel_id, upstream_model_id, priority, weight)
    VALUES (${fastUuidV7()}::uuid, ${modelId}::uuid, ${channelId}::uuid, 'gpt-4o', 100, 100)
  `;
  const supplierRates = {
    input_tokens: { numerator: "2500", denominator: "1" },
    output_tokens: { numerator: "10000", denominator: "1" },
    cached_input_tokens: { numerator: "1250", denominator: "1" },
  };
  const customerRates = {
    input_tokens: { numerator: "3000", denominator: "1" },
    output_tokens: { numerator: "12000", denominator: "1" },
    cached_input_tokens: { numerator: "1500", denominator: "1" },
  };
  const ceilings = {
    input_tokens: "128000",
    output_tokens: "16384",
    cached_input_tokens: "128000",
  };
  const supDigest = new Bun.CryptoHasher("sha256")
    .update(`durability:${modelId}:SUPPLIER:USD:${JSON.stringify(supplierRates)}`)
    .digest("hex");
  const custDigest = new Bun.CryptoHasher("sha256")
    .update(`durability:${modelId}:CUSTOMER:USD:${JSON.stringify(customerRates)}`)
    .digest("hex");
  await db`
    INSERT INTO public.price_versions (
      id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec,
      version, effective_from, source, source_digest
    )
    VALUES
      (
        ${fastUuidV7()}::uuid, ${modelId}::uuid, '*', 'SUPPLIER', 'USD', 'PROVIDER_USAGE',
        ${db.json(supplierRates)}, ${db.json(ceilings)}, '{}'::jsonb,
        1, now() - INTERVAL '1 hour', 'MANUAL', ${supDigest}
      ),
      (
        ${fastUuidV7()}::uuid, ${modelId}::uuid, '*', 'CUSTOMER', 'USD', 'PROVIDER_USAGE',
        ${db.json(customerRates)}, ${db.json(ceilings)}, '{}'::jsonb,
        1, now() - INTERVAL '1 hour', 'MANUAL', ${custDigest}
      )
  `;

  async function seedOrg(
    slug: string,
    currency: SettlementCurrency,
    topupAtoms: bigint,
    spendLimitAtoms: bigint | null,
  ): Promise<SeededOrg> {
    const [orgId, keyId] = [fastUuidV7(), fastUuidV7()];
    const rawKey = `sk-dur-${slug}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const keyHash = verifier(rawKey, KEY_PEPPER);
    await db`
      INSERT INTO public.organizations (id, slug, name, settlement_currency, referral_code, max_concurrency)
      VALUES (${orgId}::uuid, ${slug}, ${`Durability ${currency}`}, ${currency}, ${`REF${slug.toUpperCase()}`}, 64)
    `;
    await db`INSERT INTO public.wallets (organization_id, currency) VALUES (${orgId}::uuid, ${currency})`;
    await db`
      INSERT INTO public.api_keys (id, organization_id, name, key_prefix, key_hash, spend_limit_atoms, spend_limit_window)
      VALUES (
        ${keyId}::uuid, ${orgId}::uuid, ${`Durability ${currency} Key`}, ${rawKey.slice(0, 12)},
        ${keyHash}, ${spendLimitAtoms?.toString() ?? null}::bigint, ${spendLimitAtoms ? "DAILY" : "LIFETIME"}
      )
    `;
    await creditTopup(db, quotaGuard, {
      organizationId: orgId,
      cashAtoms: topupAtoms,
      idempotencyKey: `durability-seed-${orgId}`,
    });
    return { orgId, keyId, rawKey, currency };
  }

  const usdOrg = await seedOrg("usd-org", "USD", 500_000_000n, 250_000_000n);
  const pointsOrg = await seedOrg("pts-org", "POINTS", 500_000_000_000n, null);
  return { usdOrg, pointsOrg };
}
