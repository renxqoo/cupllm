import { describe, expect, test } from "bun:test";
import {
  MAX_SAFE_TPM_LIMIT_NUMBER,
  adminCreateOrganizationInputSchema,
  createApiKeyInputSchema,
  createMemberAllocationInputSchema,
  createPlanInputSchema,
  createRedeemCodeInputSchema,
  fallbackSubsidyPolicySchema,
  luaSafeAtomsSchema,
  luaSafeNonZeroSignedAtomsSchema,
  luaSafePositiveAtomsSchema,
  updateOrganizationInputSchema,
  upsertKeyModelLimitInputSchema,
  upsertOrgRoutingPreferencesInputSchema,
} from "../index.ts";

describe("contracts boundary and exception security regressions", () => {
  test("BV-09 malformed decimal atoms return validation errors without throwing from BigInt", () => {
    for (const schema of [
      luaSafeAtomsSchema,
      luaSafePositiveAtomsSchema,
      luaSafeNonZeroSignedAtomsSchema,
    ]) {
      for (const text of ["x", "1.5", "1e9", "0x11", " 1", "+1", "--1", "01", "1".repeat(1024)]) {
        expect(schema.safeParse(text).success).toBe(false);
      }
    }
  });

  test("symptom BV-09: luaSafe atom schemas and TPM schemas reject values above Lua IEEE-754 exact bounds while accepting valid controls", () => {
    const maxSafeAtoms = "4503599627370495";
    const overSafeAtoms = "4503599627370496";

    expect(luaSafeAtomsSchema.safeParse(maxSafeAtoms).success).toBe(true);
    expect(luaSafeAtomsSchema.safeParse(overSafeAtoms).success).toBe(false);
    expect(luaSafePositiveAtomsSchema.safeParse(maxSafeAtoms).success).toBe(true);
    expect(luaSafePositiveAtomsSchema.safeParse(overSafeAtoms).success).toBe(false);
    expect(luaSafePositiveAtomsSchema.safeParse("0").success).toBe(false);

    expect(luaSafeNonZeroSignedAtomsSchema.safeParse(maxSafeAtoms).success).toBe(true);
    expect(luaSafeNonZeroSignedAtomsSchema.safeParse(`-${maxSafeAtoms}`).success).toBe(true);
    expect(luaSafeNonZeroSignedAtomsSchema.safeParse(overSafeAtoms).success).toBe(false);
    expect(luaSafeNonZeroSignedAtomsSchema.safeParse(`-${overSafeAtoms}`).success).toBe(false);
    expect(luaSafeNonZeroSignedAtomsSchema.safeParse("0").success).toBe(false);

    const validPlan = {
      code: "pro",
      name: "Pro",
      currency: "USD",
      billing_cycle: "MONTHLY",
      price_fiat_cents: 1000,
      price_fiat_currency: "USD",
      allowance_atoms: maxSafeAtoms,
      reset_interval: "MONTHLY",
    };
    expect(createPlanInputSchema.safeParse(validPlan).success).toBe(true);
    expect(
      createPlanInputSchema.safeParse({ ...validPlan, allowance_atoms: overSafeAtoms }).success,
    ).toBe(false);

    const validRedeem = {
      code: "PROMO1",
      currency: "USD",
      grant_atoms: maxSafeAtoms,
    };
    expect(createRedeemCodeInputSchema.safeParse(validRedeem).success).toBe(true);
    expect(
      createRedeemCodeInputSchema.safeParse({ ...validRedeem, grant_atoms: overSafeAtoms }).success,
    ).toBe(false);

    expect(
      createApiKeyInputSchema.safeParse({
        name: "k1",
        spend_limit_atoms: maxSafeAtoms,
        spend_limit_window: "DAILY",
      }).success,
    ).toBe(true);
    expect(
      createApiKeyInputSchema.safeParse({
        name: "k1",
        spend_limit_atoms: overSafeAtoms,
        spend_limit_window: "DAILY",
      }).success,
    ).toBe(false);

    expect(
      createApiKeyInputSchema.safeParse({ name: "k2", tpm_limit: MAX_SAFE_TPM_LIMIT_NUMBER })
        .success,
    ).toBe(true);
    expect(
      createApiKeyInputSchema.safeParse({ name: "k3", tpm_limit: MAX_SAFE_TPM_LIMIT_NUMBER + 1 })
        .success,
    ).toBe(false);

    expect(
      upsertKeyModelLimitInputSchema.safeParse({ tpm_limit: MAX_SAFE_TPM_LIMIT_NUMBER }).success,
    ).toBe(true);
    expect(
      upsertKeyModelLimitInputSchema.safeParse({ tpm_limit: MAX_SAFE_TPM_LIMIT_NUMBER + 1 })
        .success,
    ).toBe(false);

    expect(
      adminCreateOrganizationInputSchema.safeParse({
        name: "Acme",
        settlement_currency: "USD",
        owner_email: "owner@example.com",
        min_balance_atoms: "0",
      }).success,
    ).toBe(true);
    expect(
      adminCreateOrganizationInputSchema.safeParse({
        name: "Acme",
        settlement_currency: "USD",
        owner_email: "owner@example.com",
        min_balance_atoms: "-1",
      }).success,
    ).toBe(false);
    expect(
      updateOrganizationInputSchema.safeParse({ min_balance_atoms: overSafeAtoms }).success,
    ).toBe(false);

    const validAlloc = {
      user_id: "01960000-0000-7000-8000-000000000001",
      allocated_atoms: maxSafeAtoms,
    };
    expect(createMemberAllocationInputSchema.safeParse(validAlloc).success).toBe(true);
    expect(
      createMemberAllocationInputSchema.safeParse({
        ...validAlloc,
        allocated_atoms: overSafeAtoms,
      }).success,
    ).toBe(false);

    expect(
      fallbackSubsidyPolicySchema.safeParse({
        enabled: true,
        max_subsidy_per_request_atoms: maxSafeAtoms,
        max_subsidy_per_hour_atoms: maxSafeAtoms,
      }).success,
    ).toBe(true);
    expect(
      fallbackSubsidyPolicySchema.safeParse({
        enabled: true,
        max_subsidy_per_request_atoms: overSafeAtoms,
        max_subsidy_per_hour_atoms: maxSafeAtoms,
      }).success,
    ).toBe(false);
  });

  test("symptom BV-16: playground_presets rejects excessive key count, nesting depth, node count, and UTF-8 byte size", () => {
    expect(
      upsertOrgRoutingPreferencesInputSchema.safeParse({
        playground_presets: { default: { temperature: 0.7, max_tokens: 1024 } },
      }).success,
    ).toBe(true);

    const tooManyKeys: Record<string, unknown> = {};
    for (let i = 0; i < 51; i++) tooManyKeys[`k${i}`] = i;
    expect(
      upsertOrgRoutingPreferencesInputSchema.safeParse({ playground_presets: tooManyKeys }).success,
    ).toBe(false);

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    expect(
      upsertOrgRoutingPreferencesInputSchema.safeParse({ playground_presets: deep }).success,
    ).toBe(false);

    expect(
      upsertOrgRoutingPreferencesInputSchema.safeParse({
        playground_presets: { huge: "x".repeat(40_000) },
      }).success,
    ).toBe(false);
  });
});
