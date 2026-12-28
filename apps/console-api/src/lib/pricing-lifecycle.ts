import type {
  PriceVersionLifecycleStatus,
  PriceVersionView,
  PricingSpecContract,
} from "@gateway/contracts";
import { compileFormulaSpec, type FormulaSpec } from "@gateway/kernel";
import type { SQL } from "bun";
import { parseJsonField, TS_ISO_FMT } from "../http.ts";

export const PRICE_VERSION_COLUMNS = `
  id, model_id, operation, side, currency, basis, rates, ceilings, pricing_spec, version,
  to_char(effective_from AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS effective_from,
  to_char(effective_to AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS effective_to,
  to_char(cancelled_at AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS cancelled_at,
  is_dedicated, source, source_digest,
  to_char(created_at AT TIME ZONE 'UTC', '${TS_ISO_FMT}') AS created_at
`;

export type RawPriceVersionRow = Omit<
  PriceVersionView,
  "rates" | "ceilings" | "pricing_spec" | "is_dedicated"
> & {
  rates: PriceVersionView["rates"] | string;
  ceilings: PriceVersionView["ceilings"] | string;
  pricing_spec: PriceVersionView["pricing_spec"] | string;
  is_dedicated?: boolean | undefined;
};

export type RawPriceVersionDbRow = Omit<RawPriceVersionRow, "lifecycle_status">;

export type LockedPriceVersionRow = RawPriceVersionDbRow & {
  is_effective: boolean;
  is_scheduled: boolean;
  is_already_retired: boolean;
};

export async function lockPriceVersionInTx(
  tx: SQL,
  versionId: string,
): Promise<LockedPriceVersionRow | null> {
  const [row] = await tx.unsafe<LockedPriceVersionRow[]>(
    `SELECT ${PRICE_VERSION_COLUMNS},
       (effective_from <= clock_timestamp()) AS is_effective,
       (effective_from > clock_timestamp()) AS is_scheduled,
       (effective_to IS NOT NULL AND effective_to <= clock_timestamp()) AS is_already_retired
     FROM public.price_versions
     WHERE id = $1::uuid
     FOR UPDATE`,
    [versionId],
  );
  return row ?? null;
}

export async function resolvePriceVersionLifecycleStatus(
  sql: SQL,
  row: {
    readonly id: string;
    readonly model_id: string | null;
    readonly operation: string;
    readonly side: string;
    readonly currency: string;
    readonly effective_from: string;
    readonly effective_to: string | null;
    readonly cancelled_at: string | null;
  },
): Promise<PriceVersionLifecycleStatus> {
  if (row.cancelled_at !== null) return "CANCELLED";
  const [statusRow] = await sql<{ lifecycle_status: PriceVersionLifecycleStatus }[]>`
    WITH clock AS (SELECT now() AS ref_time),
    winner AS (
      SELECT pv.id FROM public.price_versions pv CROSS JOIN clock
      WHERE pv.cancelled_at IS NULL AND pv.is_dedicated = false AND pv.effective_from <= clock.ref_time
        AND ((pv.model_id IS NULL AND ${row.model_id}::uuid IS NULL) OR pv.model_id = ${row.model_id}::uuid)
        AND pv.operation = ${row.operation} AND pv.side = ${row.side} AND pv.currency = ${row.currency}
      ORDER BY pv.effective_from DESC, pv.version DESC, pv.id DESC LIMIT 1
    )
    SELECT CASE
      WHEN pv.cancelled_at IS NOT NULL THEN 'CANCELLED'
      WHEN pv.effective_from > clock.ref_time THEN 'SCHEDULED'
      WHEN pv.is_dedicated THEN CASE WHEN pv.effective_to IS NOT NULL AND pv.effective_to <= clock.ref_time THEN 'RETIRED' ELSE 'ACTIVE' END
      WHEN NOT EXISTS (SELECT 1 FROM winner w WHERE w.id = pv.id) THEN 'SUPERSEDED'
      WHEN pv.effective_to IS NOT NULL AND pv.effective_to <= clock.ref_time THEN 'RETIRED'
      ELSE 'ACTIVE'
    END AS lifecycle_status
    FROM public.price_versions pv CROSS JOIN clock WHERE pv.id = ${row.id}::uuid
  `;
  if (statusRow?.lifecycle_status) return statusRow.lifecycle_status;
  const nowMs = Date.now();
  if (Date.parse(row.effective_from) > nowMs) return "SCHEDULED";
  if (row.effective_to !== null && Date.parse(row.effective_to) <= nowMs) return "RETIRED";
  return "ACTIVE";
}

export async function resolvePriceVersionLifecycleStatuses(
  sql: SQL,
  rows: readonly {
    readonly id: string;
    readonly model_id: string | null;
    readonly operation: string;
    readonly side: string;
    readonly currency: string;
    readonly effective_from: string;
    readonly effective_to: string | null;
    readonly cancelled_at: string | null;
  }[],
): Promise<Map<string, PriceVersionLifecycleStatus>> {
  const out = new Map<string, PriceVersionLifecycleStatus>();
  if (rows.length === 0) return out;
  const uncancelledIds: string[] = [];
  for (const row of rows) {
    if (row.cancelled_at !== null) {
      out.set(row.id, "CANCELLED");
    } else {
      uncancelledIds.push(row.id);
    }
  }
  if (uncancelledIds.length > 0) {
    const idsParam =
      typeof sql.array === "function" ? sql.array(uncancelledIds, "UUID") : uncancelledIds;
    const statusRows = await sql<{ id: string; lifecycle_status: PriceVersionLifecycleStatus }[]>`
      WITH clock AS (SELECT now() AS ref_time),
      targets AS (
        SELECT id, model_id, operation, side, currency, effective_from, effective_to, cancelled_at, is_dedicated
        FROM public.price_versions
        WHERE id = ANY(${idsParam}::uuid[])
      ),
      target_scopes AS (
        SELECT DISTINCT model_id, operation, side, currency
        FROM targets
        WHERE is_dedicated = false
      ),
      winners AS (
        SELECT DISTINCT ON (pv.model_id, pv.operation, pv.side, pv.currency)
          pv.id, pv.model_id, pv.operation, pv.side, pv.currency
        FROM public.price_versions pv
        JOIN target_scopes s
          ON pv.model_id IS NOT DISTINCT FROM s.model_id
          AND pv.operation = s.operation
          AND pv.side = s.side
          AND pv.currency = s.currency
        CROSS JOIN clock
        WHERE pv.cancelled_at IS NULL
          AND pv.is_dedicated = false
          AND pv.effective_from <= clock.ref_time
        ORDER BY pv.model_id NULLS FIRST, pv.operation, pv.side, pv.currency, pv.effective_from DESC, pv.version DESC, pv.id DESC
      )
      SELECT
        t.id,
        CASE
          WHEN t.cancelled_at IS NOT NULL THEN 'CANCELLED'
          WHEN t.effective_from > clock.ref_time THEN 'SCHEDULED'
          WHEN t.is_dedicated THEN CASE WHEN t.effective_to IS NOT NULL AND t.effective_to <= clock.ref_time THEN 'RETIRED' ELSE 'ACTIVE' END
          WHEN w.id IS NULL OR w.id <> t.id THEN 'SUPERSEDED'
          WHEN t.effective_to IS NOT NULL AND t.effective_to <= clock.ref_time THEN 'RETIRED'
          ELSE 'ACTIVE'
        END AS lifecycle_status
      FROM targets t
      CROSS JOIN clock
      LEFT JOIN winners w
        ON w.model_id IS NOT DISTINCT FROM t.model_id
        AND w.operation = t.operation
        AND w.side = t.side
        AND w.currency = t.currency
    `;
    for (const row of statusRows) {
      out.set(row.id, row.lifecycle_status);
    }
  }
  const nowMs = Date.now();
  for (const row of rows) {
    if (out.has(row.id)) continue;
    if (Date.parse(row.effective_from) > nowMs) out.set(row.id, "SCHEDULED");
    else if (row.effective_to !== null && Date.parse(row.effective_to) <= nowMs)
      out.set(row.id, "RETIRED");
    else out.set(row.id, "ACTIVE");
  }
  return out;
}

export async function findDependentCostPlusCustomerVersions(
  tx: SQL,
  target: { readonly id: string; readonly model_id: string | null; readonly operation: string },
  cutoffIso: string,
): Promise<string[]> {
  const [otherSupplier] = await tx<{ id: string }[]>`
    WITH active_suppliers AS (
      SELECT * FROM (
        SELECT DISTINCT ON (model_id, operation, side, currency) id, model_id, operation,
          CASE WHEN id = ${target.id}::uuid THEN ${cutoffIso}::timestamptz ELSE effective_to END AS simulated_effective_to
        FROM public.price_versions
        WHERE side = 'SUPPLIER' AND cancelled_at IS NULL AND is_dedicated = false AND effective_from <= ${cutoffIso}::timestamptz
        ORDER BY model_id NULLS FIRST, operation, side, currency, effective_from DESC, version DESC, id DESC
      ) latest
      WHERE latest.simulated_effective_to IS NULL OR latest.simulated_effective_to > ${cutoffIso}::timestamptz
    )
    SELECT id FROM active_suppliers
    WHERE ((${target.model_id}::uuid IS NULL AND model_id IS NULL) OR (${target.model_id}::uuid IS NOT NULL AND (model_id = ${target.model_id}::uuid OR model_id IS NULL)))
      AND ((${target.operation}::text = '*' AND operation = '*') OR (${target.operation}::text <> '*' AND operation IN (${target.operation}::text, '*')))
    LIMIT 1
  `;
  if (otherSupplier) return [];

  const candidateRows = await tx<{ id: string; pricing_spec: PricingSpecContract | string }[]>`
    WITH enabled_dedicated_ids AS (
      SELECT rate_card_price_version_id AS id FROM public.pricing_modifiers WHERE enabled = true AND rate_card_price_version_id IS NOT NULL
      UNION
      SELECT price_version_id AS id FROM public.org_pricing_overrides WHERE enabled = true AND price_version_id IS NOT NULL
    ),
    active_standard_customer AS (
      SELECT * FROM (
        SELECT DISTINCT ON (model_id, operation, side, currency) id, model_id, operation, pricing_spec, effective_to
        FROM public.price_versions
        WHERE side = 'CUSTOMER' AND cancelled_at IS NULL AND is_dedicated = false AND effective_from <= ${cutoffIso}::timestamptz
        ORDER BY model_id NULLS FIRST, operation, side, currency, effective_from DESC, version DESC, id DESC
      ) latest
      WHERE latest.effective_to IS NULL OR latest.effective_to > ${cutoffIso}::timestamptz
    ),
    candidate_customer AS (
      SELECT id, model_id, operation, pricing_spec FROM active_standard_customer
      UNION
      SELECT id, model_id, operation, pricing_spec FROM public.price_versions
      WHERE side = 'CUSTOMER' AND cancelled_at IS NULL AND is_dedicated = false
        AND effective_from > ${cutoffIso}::timestamptz AND (effective_to IS NULL OR effective_to > ${cutoffIso}::timestamptz)
      UNION
      SELECT id, model_id, operation, pricing_spec FROM public.price_versions
      WHERE side = 'CUSTOMER' AND cancelled_at IS NULL
        AND (effective_to IS NULL OR effective_to > ${cutoffIso}::timestamptz) AND id IN (SELECT id FROM enabled_dedicated_ids)
    )
    SELECT id, pricing_spec FROM candidate_customer
    WHERE pricing_spec ? 'formula'
      AND (${target.model_id}::uuid IS NULL OR model_id = ${target.model_id}::uuid OR model_id IS NULL)
      AND (${target.operation}::text = '*' OR operation = '*' OR operation = ${target.operation}::text)
    ORDER BY id ASC
  `;

  const dependentIds: string[] = [];
  for (const row of candidateRows) {
    const formula = parseJsonField<PricingSpecContract>(row.pricing_spec, {}).formula;
    if (!formula) continue;
    if (formula.mode === "cost_plus") {
      dependentIds.push(row.id);
      continue;
    }
    try {
      if (compileFormulaSpec(formula as FormulaSpec, "CUSTOMER").usesSupplierCost) {
        dependentIds.push(row.id);
      }
    } catch {
      continue;
    }
  }
  return dependentIds;
}

export async function findActiveRuleReferencesInTx(
  tx: SQL,
  versionId: string,
): Promise<{ readonly modifierIds: string[]; readonly overrideIds: string[] }> {
  const [mods, ovs] = await Promise.all([
    tx<{ id: string }[]>`
      SELECT id FROM public.pricing_modifiers
      WHERE enabled = true AND rate_card_price_version_id = ${versionId}::uuid ORDER BY id ASC
    `,
    tx<{ id: string }[]>`
      SELECT id FROM public.org_pricing_overrides
      WHERE enabled = true AND price_version_id = ${versionId}::uuid ORDER BY id ASC
    `,
  ]);
  return { modifierIds: mods.map((row) => row.id), overrideIds: ovs.map((row) => row.id) };
}

export async function findActiveStandardWinnerIdInTx(
  tx: SQL,
  scope: {
    readonly model_id: string | null;
    readonly operation: string;
    readonly side: string;
    readonly currency: string;
  },
): Promise<string | null> {
  const [winner] = await tx<{ id: string }[]>`
    SELECT id FROM public.price_versions
    WHERE cancelled_at IS NULL AND is_dedicated = false AND effective_from <= clock_timestamp()
      AND ((model_id IS NULL AND ${scope.model_id}::uuid IS NULL) OR model_id = ${scope.model_id}::uuid)
      AND operation = ${scope.operation} AND side = ${scope.side} AND currency = ${scope.currency}
    ORDER BY effective_from DESC, version DESC, id DESC LIMIT 1
  `;
  return winner?.id ?? null;
}
