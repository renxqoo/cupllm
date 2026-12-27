import type { ConservationReport } from "@gateway/billing";
import type { SQL } from "bun";
import type { SeededOrg } from "./durability-seed.ts";

export function assertConservationZero(report: ConservationReport): void {
  const checks: [string, bigint | number | boolean][] = [
    ["ok", report.ok],
    ["i1CashDriftAtoms", report.i1CashDriftAtoms],
    ["i2GrantDriftAtoms", report.i2GrantDriftAtoms],
    ["i3SubscriptionDriftAtoms", report.i3SubscriptionDriftAtoms],
    ["i4ChargeDriftAtoms", report.i4ChargeDriftAtoms],
    ["i4RefundDriftAtoms", report.i4RefundDriftAtoms],
    ["i4DuplicateRequestIds", report.i4DuplicateRequestIds],
    ["i5BoundsViolations", report.i5BoundsViolations],
    ["i6RedisDriftAtoms", report.i6RedisDriftAtoms],
    ["i6RedisReservedAtoms", report.i6RedisReservedAtoms],
    ["i6RedisHoldsCount", report.i6RedisHoldsCount],
    ["i6KeySpendDriftAtoms", report.i6KeySpendDriftAtoms],
  ];
  const failures = checks
    .filter(([name, value]) =>
      name === "ok" ? value !== true : typeof value === "bigint" ? value !== 0n : value !== 0,
    )
    .map(([name, value]) => `${name}=${value}`);
  if (failures.length > 0 || report.violations.length > 0) {
    throw new Error(
      `Billing conservation failed: ${failures.join(", ")} | violations=${JSON.stringify(report.violations)}`,
    );
  }
}

export async function readInterruptedCharge(
  db: SQL,
  org: SeededOrg,
  expectedOutput: bigint,
): Promise<bigint> {
  const rows = await db<{ cost: string; input: string; output: string }[]>`
    SELECT customer_cost_atoms::text AS cost, input_tokens::text AS input, output_tokens::text AS output
    FROM public.usage_charges
    WHERE organization_id = ${org.orgId}::uuid
      AND status = 'SETTLED' AND error_code = 'gateway_interrupted'
  `;
  const [row] = rows;
  if (rows.length !== 1 || !row) {
    throw new Error(`Expected one charge for the killed stream, got ${rows.length}`);
  }
  const cost = BigInt(row.cost);
  if (
    BigInt(row.output) !== expectedOutput ||
    cost !== BigInt(row.input) * 3_000n + BigInt(row.output) * 12_000n
  ) {
    throw new Error(`Wrong charge for the killed stream: ${JSON.stringify(row)}`);
  }
  return cost;
}
