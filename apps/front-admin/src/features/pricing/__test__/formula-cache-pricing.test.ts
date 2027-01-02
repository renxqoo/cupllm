import { type Usage } from '@gateway/ai/values'
import { DEFAULT_CURRENCY_REGISTRY } from '@gateway/console-ui/lib/money'
import {
  type CliffRule,
  compileRatingPlan,
  DEFAULT_CURRENCY_DECIMALS,
  compileSnapshot,
  resolvePricingSnapshot,
  normalizeUsageForSnapshot,
  evaluateCompiledSnapshotInternal,
} from '@gateway/kernel'
import { describe, expect, it } from 'vitest'
import { type PriceVersionView } from '@/api/pricing'
import {
  buildFormulaSpecFromForm,
  convertSimpleValuesToFormula,
} from '../pricing-formula-helpers'
import {
  createInitialCliffRows,
  createInitialExtraRates,
  createInitialTextFields,
} from '../pricing-version-payload'

function compileConvertedPrice(
  form: ReturnType<typeof convertSimpleValuesToFormula>,
  currency: string,
  operation: 'chat' | 'embeddings' | 'rerank' = 'chat'
) {
  const plan = compileRatingPlan({
    rateCards: [
      {
        id: 'converted',
        side: 'CUSTOMER',
        currency,
        basis: 'PROVIDER_USAGE',
        model: 'm',
        operation,
        rates: {},
        ceilings: {},
        formula: buildFormulaSpecFromForm(form),
      },
    ],
    currencyDecimals: DEFAULT_CURRENCY_DECIMALS,
  })
  return compileSnapshot(
    resolvePricingSnapshot(plan, {
      side: 'CUSTOMER',
      currency,
      model: 'm',
      operation,
      rated_at: '2026-01-01T00:00:00Z',
    })
  )
}

describe('converted prices match the per-million card at the tier boundary', () => {
  it.each([
    ['0', '', '', 0, 0],
    ['', '', '0', 2, 0],
    ['1', '0', '', 0, 1],
    ['', '3', '', 3, 4],
  ] as const)(
    'global %s, first %s, second %s',
    (global, first, second, low, high) => {
      const form = convertSimpleValuesToFormula({
        operation: 'chat',
        currency: 'USD',
        textFields: {
          textInput: '',
          textOutput: '',
          textCacheRead: global,
          textCacheWrite5m: '3',
          textCacheWrite1h: '',
          textReasoning: '',
          searchUnitRate: '',
          minCharge: '',
          maxCharge: '',
        },
        cliffEnabled: true,
        cliffDriver: ['input_tokens'],
        cliffRows: [
          {
            id: 'a',
            minDriver: '0',
            input: '2',
            output: '8',
            cacheRead: first,
            reasoning: '',
          },
          {
            id: 'b',
            minDriver: '100',
            input: '4',
            output: '8',
            cacheRead: second,
            reasoning: '',
          },
        ],
        imageBillingMode: 'per_image',
        imageBaseRate: '',
        imageInputTokenRate: '',
        imageOutputTokenRate: '',
        imageMatrix: [],
        mediaDim: 'video_seconds',
        mediaBaseRate: '',
        quantizerMinUnits: '',
        quantizerStep: '',
        mediaMatrix: [],
      })
      const snapshot = compileConvertedPrice(form, 'USD')
      for (const [input, rate, cacheRate] of [
        [99, 2, low],
        [100, 4, high],
      ] as const) {
        for (const writes of [
          {
            cache_write_tokens: '500',
            cache_write_5m_tokens: '300',
            cache_write_1h_tokens: '200',
          },
          { cache_write_tokens: '500', cache_write_5m_tokens: '300' },
        ]) {
          const usage = normalizeUsageForSnapshot(snapshot, {
            input_tokens: String(input),
            output_tokens: '0',
            cached_input_tokens: '10',
            ...writes,
          })
          expect(
            evaluateCompiledSnapshotInternal(snapshot, usage).total_atoms
          ).toBe(BigInt((input + 200) * rate + 10 * cacheRate + 900) * 1000n)
        }
      }
    }
  )
})

it.each(['0', '5'])(
  'property: converting 12h price %s to a formula charges only residual standard writes',
  (long) => {
    const form = convertSimpleValuesToFormula({
      operation: 'chat',
      currency: 'USD',
      textFields: {
        textInput: '1',
        textOutput: '',
        textCacheRead: '',
        textCacheWrite5m: '',
        textCacheWrite1h: '',
        textReasoning: '',
        searchUnitRate: '',
        minCharge: '',
        maxCharge: '',
      },
      extraRates: [
        { id: 'w', dimension: 'cache_write_tokens', rate: '2' },
        { id: 'l', dimension: 'cache_write_12h_tokens', rate: long },
      ],
      cliffEnabled: false,
      cliffRows: [],
      imageBillingMode: 'per_image',
      imageBaseRate: '',
      imageInputTokenRate: '',
      imageOutputTokenRate: '',
      imageMatrix: [],
      mediaDim: 'video_seconds',
      mediaBaseRate: '',
      quantizerMinUnits: '',
      quantizerStep: '',
      mediaMatrix: [],
    })
    const snapshot = compileConvertedPrice(form, 'USD')

    for (const subset of [0, 1, 3, 10]) {
      const usage = normalizeUsageForSnapshot(snapshot, {
        input_tokens: '0',
        output_tokens: '0',
        cache_write_tokens: '10',
        cache_write_12h_tokens: String(subset),
      })
      expect(
        evaluateCompiledSnapshotInternal(snapshot, usage).total_atoms
      ).toBe(BigInt(2 * (10 - subset) + Number(long) * subset) * 1000n)
    }
  }
)

function convertedCliffCharge(
  currency: string,
  rates: PriceVersionView['rates'],
  cliff: CliffRule,
  targetCurrency = currency,
  operation: 'chat' | 'embeddings' | 'rerank' = 'chat'
) {
  const version: PriceVersionView = {
    id: 'existing',
    model_id: null,
    operation,
    side: 'CUSTOMER',
    currency,
    basis: 'PROVIDER_USAGE',
    rates,
    ceilings: {},
    pricing_spec: { cliff },
    version: 1,
    effective_from: '2026-01-01T00:00:00Z',
    source: 'MANUAL',
    source_digest: 'a'.repeat(64),
    created_at: '2026-01-01T00:00:00Z',
  }
  const registry = DEFAULT_CURRENCY_REGISTRY
  const form = convertSimpleValuesToFormula({
    operation,
    currency: targetCurrency,
    initialCurrency: currency,
    registry,
    textFields: createInitialTextFields(version, currency, registry),
    extraRates: createInitialExtraRates(version, currency, registry),
    cliffEnabled: true,
    cliffDriver: cliff.driver,
    cliffRows: createInitialCliffRows(version, currency, registry),
    imageBillingMode: 'per_image',
    imageBaseRate: '',
    imageInputTokenRate: '',
    imageOutputTokenRate: '',
    imageMatrix: [],
    mediaDim: 'video_seconds',
    mediaBaseRate: '',
    quantizerMinUnits: '',
    quantizerStep: '',
    mediaMatrix: [],
  })
  const snapshot = compileConvertedPrice(form, targetCurrency, operation)
  return (usage: Usage) =>
    evaluateCompiledSnapshotInternal(
      snapshot,
      normalizeUsageForSnapshot(snapshot, usage)
    ).total_atoms
}

function atomRate(numerator: number, denominator = 1) {
  return { numerator: String(numerator), denominator: String(denominator) }
}

describe('cache write cliffs converted from existing prices', () => {
  it('property: reporting 5m and 1h alongside total writes never advances the tier', () => {
    const charge = convertedCliffCharge(
      'USD',
      {},
      {
        driver: [
          'input_tokens',
          'cache_write_5m_tokens',
          'cache_write_tokens',
          'cache_write_1h_tokens',
        ],
        tiers: [
          { min_driver: '0', rates: { input_tokens: atomRate(2000) } },
          { min_driver: '5', rates: { input_tokens: atomRate(7000) } },
        ],
      }
    )
    for (const [writes, expected] of [
      [3, 8000n],
      [4, 35000n],
    ] as const) {
      const usage = { input_tokens: '1', cache_write_tokens: String(writes) }
      expect(charge(usage)).toBe(expected)
      for (let short = 0; short <= writes; short++) {
        const split = {
          cache_write_5m_tokens: String(short),
          cache_write_1h_tokens: String(writes - short),
        }
        expect(charge({ ...usage, ...split }), JSON.stringify(split)).toBe(
          expected
        )
      }
    }
  })

  it('property: each tier independently overrides ordinary and 12h writes, including free writes', () => {
    const charge = convertedCliffCharge(
      'USD',
      {
        cache_write_tokens: atomRate(2000),
        cache_write_12h_tokens: atomRate(5000),
      },
      {
        driver: ['cache_write_tokens'],
        tiers: [
          { min_driver: '0', rates: { input_tokens: atomRate(1000) } },
          {
            min_driver: '5',
            rates: { cache_write_12h_tokens: atomRate(9000) },
          },
          { min_driver: '11', rates: { cache_write_tokens: atomRate(0) } },
        ],
      }
    )
    for (const [writes, ordinary, long] of [
      [10, 2000, 9000],
      [4, 2000, 5000],
      [5, 2000, 9000],
      [11, 0, 5000],
    ] as const) {
      for (const subset of [3, 0, writes]) {
        const usage = {
          input_tokens: '0',
          cache_write_tokens: String(writes),
          cache_write_12h_tokens: String(subset),
        }
        expect(charge(usage), JSON.stringify(usage)).toBe(
          BigInt((writes - subset) * ordinary + subset * long)
        )
      }
    }
  })

  it('property: 12h writes inherit the exact local base unless the tier explicitly makes them free', () => {
    const charge = convertedCliffCharge(
      'POINTS',
      {},
      {
        driver: ['cache_write_tokens'],
        tiers: [
          { min_driver: '0', rates: { cache_write_tokens: atomRate(2, 3) } },
          {
            min_driver: '5',
            rates: {
              cache_write_tokens: atomRate(7, 3),
              cache_write_12h_tokens: atomRate(0),
            },
          },
        ],
      }
    )
    for (const [writes, subset, expected] of [
      [3, 2, 2n],
      [5, 2, 7n],
      [6, 1, 12n],
      [6, 6, 0n],
    ] as const) {
      const usage = {
        cache_write_tokens: String(writes),
        cache_write_12h_tokens: String(subset),
      }
      expect(charge(usage), JSON.stringify(usage)).toBe(expected)
    }
  })

  it('does not reinterpret hidden USD write rates as POINTS after a currency change', () => {
    const charge = convertedCliffCharge(
      'USD',
      { cache_write_tokens: atomRate(2000) },
      {
        driver: ['cache_write_tokens'],
        tiers: [
          { min_driver: '0', rates: { input_tokens: atomRate(1000) } },
          {
            min_driver: '5',
            rates: { cache_write_12h_tokens: atomRate(9000) },
          },
        ],
      },
      'POINTS'
    )
    expect(
      charge({
        input_tokens: '0',
        cache_write_tokens: '10',
        cache_write_12h_tokens: '3',
      })
    ).toBe(20n)
  })

  it('property: a 5m/1h tariff charges 12h writes at the selected input rate', () => {
    const charge = convertedCliffCharge(
      'USD',
      {
        cache_write_5m_tokens: atomRate(3000),
        cache_write_1h_tokens: atomRate(6000),
      },
      {
        driver: ['cache_write_tokens'],
        tiers: [
          { min_driver: '0', rates: { input_tokens: atomRate(1000) } },
          { min_driver: '5', rates: { input_tokens: atomRate(4000) } },
        ],
      }
    )
    for (const [writes, inputRate] of [
      [4, 1000],
      [5, 4000],
    ] as const) {
      for (let long = writes; long >= 0; long--) {
        const usage = {
          input_tokens: '0',
          cache_write_tokens: String(writes),
          cache_write_12h_tokens: String(long),
        }
        expect(charge(usage), JSON.stringify(usage)).toBe(
          BigInt((writes - long) * 3000 + long * inputRate)
        )
      }
    }
  })

  it('property: split write overrides retain the other duration’s global or tier input rate', () => {
    const charge = convertedCliffCharge(
      'USD',
      { cache_write_5m_tokens: atomRate(3000) },
      {
        driver: ['cache_write_5m_tokens', 'cache_write_1h_tokens'],
        tiers: [
          {
            min_driver: '0',
            rates: {
              input_tokens: atomRate(1000),
              cache_write_1h_tokens: atomRate(6000),
            },
          },
          {
            min_driver: '5',
            rates: {
              input_tokens: atomRate(4000),
              cache_write_5m_tokens: atomRate(0),
            },
          },
        ],
      }
    )
    for (const [writes, shortRate, hourRate] of [
      [4, 3000, 6000],
      [5, 0, 4000],
    ] as const) {
      for (let short = 0; short <= writes; short++) {
        const usage = {
          input_tokens: '0',
          cache_write_tokens: String(writes),
          cache_write_5m_tokens: String(short),
          cache_write_1h_tokens: String(writes - short),
        }
        expect(charge(usage), JSON.stringify(usage)).toBe(
          BigInt(short * shortRate + (writes - short) * hourRate)
        )
      }
    }
  })
})

it.each(['embeddings', 'rerank'] as const)(
  'converting %s must keep cache reads and writes without a separate rate at the input price',
  (operation) => {
    const charge = convertedCliffCharge(
      'USD',
      { input_tokens: atomRate(2000) },
      {
        driver: ['input_tokens'],
        tiers: [
          { min_driver: '0', rates: {} },
          { min_driver: '10', rates: { input_tokens: atomRate(5000) } },
        ],
      },
      'USD',
      operation
    )
    for (const [input, expected] of [
      [9, 32000n],
      [10, 85000n],
    ] as const) {
      for (const read of [0, 3, 7]) {
        expect(
          charge({
            input_tokens: String(input),
            cached_input_tokens: String(read),
            cache_write_tokens: String(7 - read),
          })
        ).toBe(expected)
      }
    }
  }
)
