import type {
  ApiServicePrice,
  ApiServiceView,
  CustomerApiServiceView,
} from "@gateway/contracts/console-types";
import { loadCurrencyDecimalsMap } from "@gateway/db";
import {
  ceilRational,
  formatAtomsToDecimal,
  parseRational,
  pricesServiceCall,
  type CurrencyDecimalsMap,
  type FormulaSpec,
  type RateCard,
} from "@gateway/kernel";
import type { SQL } from "bun";
import { parseJsonField, TS_ISO_FMT } from "../http.ts";

type ServiceRow = Omit<ApiServiceView, "channels" | "endpoints">;
type ChannelRow = ApiServiceView["channels"][number] & { service_id: string };
type EndpointRow = Omit<ApiServiceView["endpoints"][number], "prices"> & { service_id: string };
type PriceRow = {
  model_id: string | null;
  operation: string;
  currency: string;
  rates: RateCard["rates"] | string;
  pricing_spec: { formula?: FormulaSpec } | string;
};

function describePrice(
  { currency, rates, pricing_spec }: PriceRow,
  decimalsMap: CurrencyDecimalsMap,
): ApiServicePrice {
  const { formula } = parseJsonField<{ formula?: FormulaSpec }>(pricing_spec, {});
  const { requests } = parseJsonField<RateCard["rates"]>(rates, {});
  return {
    currency,
    per_call:
      formula || !requests
        ? null
        : formatAtomsToDecimal(ceilRational(parseRational(requests)), {
            currency,
            decimalsMap,
            trimTrailingZeros: true,
          }),
    formula: formula?.expr ?? null,
    unit_label: formula?.display_summary?.unit_label ?? null,
  };
}

function pricesOf(
  { model_id, public_id }: EndpointRow,
  rows: readonly PriceRow[],
  decimalsMap: CurrencyDecimalsMap,
): ApiServicePrice[] {
  const rank = (row: PriceRow) => (row.model_id ? 2 : 0) + (row.operation === "*" ? 0 : 1);
  const own = rows.filter((row) => row.model_id === null || row.model_id === model_id);
  const byCurrency = new Map<string, PriceRow>();
  for (const row of own.toSorted((a, b) => rank(b) - rank(a)))
    if (!byCurrency.has(row.currency)) byCurrency.set(row.currency, row);
  return [...byCurrency.values()]
    .filter((row) => {
      const { formula } = parseJsonField<{ formula?: FormulaSpec }>(row.pricing_spec, {});
      const rates = parseJsonField<RateCard["rates"]>(row.rates, {});
      const model = row.model_id ? public_id : "*";
      return pricesServiceCall({ model, rates, ...(formula ? { formula } : {}) }, public_id);
    })
    .map((row) => describePrice(row, decimalsMap));
}

export async function loadApiServices(
  db: SQL,
  serviceId?: string,
  callableOnly = false,
): Promise<ApiServiceView[]> {
  const id = serviceId ?? null;
  const [services, channels, endpoints, prices, decimalsMap] = await Promise.all([
    db<ServiceRow[]>`
      SELECT id, slug, name, description, enabled,
        to_char(created_at AT TIME ZONE 'UTC', ${TS_ISO_FMT}) AS created_at
      FROM public.api_services
      WHERE ${id}::uuid IS NULL OR id = ${id}::uuid
      ORDER BY slug ASC
    `,
    db<ChannelRow[]>`
      SELECT sc.service_id, sc.channel_id, sc.priority, sc.weight
      FROM public.api_service_channels sc
      JOIN public.channels c ON c.id = sc.channel_id
      WHERE (${id}::uuid IS NULL OR sc.service_id = ${id}::uuid)
        AND (NOT ${callableOnly} OR (
          sc.weight > 0 AND c.enabled AND c.weight > 0
          AND EXISTS (
            SELECT 1 FROM public.channel_keys k
            WHERE k.channel_id = c.id AND k.enabled AND k.weight > 0
          )
        ))
      ORDER BY sc.priority DESC, sc.weight DESC, sc.channel_id ASC
    `,
    db<EndpointRow[]>`
      SELECT e.service_id, e.model_id, m.public_id, e.method, e.path, e.description,
        e.retry_safe, m.enabled, m.default_rpm_limit
      FROM public.api_service_endpoints e
      JOIN public.models m ON m.id = e.model_id
      WHERE ${id}::uuid IS NULL OR e.service_id = ${id}::uuid
      ORDER BY e.path ASC, e.method ASC
    `,
    db<PriceRow[]>`
      SELECT model_id, operation, currency, rates, pricing_spec
      FROM (
        SELECT DISTINCT ON (pv.model_id, pv.operation, pv.currency)
          pv.model_id, pv.operation, pv.currency, pv.rates, pv.pricing_spec, pv.effective_to
        FROM public.price_versions pv
        LEFT JOIN public.models m ON m.id = pv.model_id
        WHERE pv.side = 'CUSTOMER'
          AND pv.operation IN ('*', 'services')
          AND (pv.model_id IS NULL OR m.kind = 'service')
          AND pv.cancelled_at IS NULL
          AND pv.is_dedicated = false
          AND pv.effective_from <= now()
        ORDER BY pv.model_id, pv.operation, pv.currency, pv.effective_from DESC, pv.version DESC, pv.id DESC
      ) latest
      WHERE effective_to IS NULL OR effective_to > now()
      ORDER BY currency ASC
    `,
    loadCurrencyDecimalsMap(db),
  ]);
  return services.map((service) => ({
    ...service,
    channels: channels
      .filter((row) => row.service_id === service.id)
      .map(({ channel_id, priority, weight }) => ({ channel_id, priority, weight })),
    endpoints: endpoints
      .filter((row) => row.service_id === service.id)
      .map((row) => {
        const { service_id: _, ...endpoint } = row;
        return { ...endpoint, prices: pricesOf(row, prices, decimalsMap) };
      }),
  }));
}

export async function loadCustomerApiServices(db: SQL): Promise<CustomerApiServiceView[]> {
  return (await loadApiServices(db, undefined, true))
    .filter((service) => service.enabled && service.channels.length > 0)
    .map(({ slug, name, description, endpoints }) => ({
      slug,
      name,
      description,
      endpoints: endpoints
        .filter((endpoint) => endpoint.enabled && endpoint.prices.length > 0)
        .map((endpoint) => ({
          model_id: endpoint.model_id,
          public_id: endpoint.public_id,
          method: endpoint.method,
          path: endpoint.path,
          description: endpoint.description,
          default_rpm_limit: endpoint.default_rpm_limit,
          prices: endpoint.prices,
        })),
    }))
    .filter((service) => service.endpoints.length > 0);
}
