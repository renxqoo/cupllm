import {
  type ApiServiceEndpointView,
  type ApiServicePrice,
} from '@gateway/contracts/console-types'
import { publicServicesPath } from '@gateway/contracts/public-inference'
import { formatWithCurrencySymbol, type CurrencyCatalog } from './money'

export type ServiceCallInput = {
  service: string
  method: string
  path: string
  query: string
  body: string
}

export type ServiceTrialBody = ServiceCallInput & { api_key: string }

export type ServiceTrialAnswer = {
  status: number
  contentType: string
  latencyMs: string | null
  cost: string | null
  text: string | null
  size: number
}

export function serviceUrl(slug: string, path: string): string {
  return `${publicServicesPath}/${slug}${path}`
}

export function servicePathParameters(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!)
}

export function fillServicePath(
  path: string,
  values: Readonly<Record<string, string>>
): string {
  return path.replaceAll(/\{([^}]+)\}/g, (_, name: string) =>
    encodeURIComponent(values[name] ?? '')
  )
}

export function acceptsServiceBody(method: string): boolean {
  return method !== 'GET'
}

export function formatServicePrice(
  price: ApiServicePrice,
  catalog?: CurrencyCatalog
): string {
  if (price.per_call !== null)
    return formatWithCurrencySymbol(price.per_call, price.currency, {
      registry: catalog,
      unitSuffix: '次',
    })
  return `${price.unit_label ?? '按公式计费'}（${price.currency}）`
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function buildServiceCurl(
  origin: string,
  { service, method, path, query, body }: ServiceCallInput
): string {
  const url = `${origin}${serviceUrl(service, path)}${query ? `?${query}` : ''}`
  const lines = [
    `curl -X ${method} ${shellQuote(url)}`,
    `-H 'Authorization: Bearer YOUR_API_KEY'`,
  ]
  if (acceptsServiceBody(method) && body)
    lines.push(`-H 'Content-Type: application/json'`, `-d ${shellQuote(body)}`)
  return lines.join(' \\\n  ')
}

export function exampleServiceCall(
  service: string,
  { method, path }: Pick<ApiServiceEndpointView, 'method' | 'path'>
): ServiceCallInput {
  return {
    service,
    method,
    path,
    query: '',
    body: acceptsServiceBody(method) ? '{}' : '',
  }
}

export async function readServiceAnswer(
  response: Response
): Promise<ServiceTrialAnswer> {
  const contentType = response.headers.get('content-type') ?? ''
  const cost = response.headers.get('x-gateway-cost-decimal')
  const currency = response.headers.get('x-gateway-cost-currency')
  const bytes = await response.arrayBuffer()
  const readable = /json|text|xml|javascript|urlencoded/i.test(contentType)
  return {
    status: response.status,
    contentType,
    latencyMs: response.headers.get('x-playground-latency-ms'),
    cost: cost && currency ? formatWithCurrencySymbol(cost, currency) : cost,
    text:
      readable || bytes.byteLength === 0
        ? new TextDecoder().decode(bytes)
        : null,
    size: bytes.byteLength,
  }
}
