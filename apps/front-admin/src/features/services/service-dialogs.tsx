import { z } from 'zod'
import { pricingApi, servicesApi } from '@/api'
import { ServiceTrial } from '@gateway/console-ui/display/service-trial'
import {
  FormDialog,
  NumberField,
  SelectField,
  SwitchField,
  TextField,
  TextareaField,
} from '@gateway/console-ui/form'
import {
  decimalToAtoms,
  formatCurrencyOptionLabel,
  isValidCurrencyAmount,
} from '@gateway/console-ui/lib/money'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@gateway/console-ui/ui/dialog'
import {
  type ApiServiceEndpointView,
  type ApiServiceView,
} from '@gateway/contracts/console-types'
import { type Channel } from '@/api/channels'
import { describeError } from '@/lib/api-error'
import { resolveGatewayCurlOrigin } from '@/lib/quickstart'
import {
  useCurrencies,
  usePlatformDefaultCurrency,
} from '@/hooks/use-currencies'
import { ServiceChannelsField } from './service-channels-field'

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const bindingSchema = z.object({
  channel_id: z.string(),
  priority: z.number().int().min(0).max(100_000),
  weight: z.number().int().min(0).max(100_000),
})

const serviceSchema = z.object({
  slug: z
    .string()
    .trim()
    .max(40, '不超过 40 个字符')
    .regex(/^[a-z0-9][a-z0-9-]*$/, '只能使用小写字母、数字和连字符'),
  name: z.string().trim().min(1, '请填写名称').max(50, '不超过 50 个字符'),
  description: z.string().trim().max(2000, '不超过 2000 个字符'),
  enabled: z.boolean(),
  channels: z.array(bindingSchema),
})

export function ServiceFormDialog({
  service,
  channels,
  onClose,
}: {
  service: ApiServiceView | null
  channels: readonly Channel[]
  onClose: () => void
}) {
  return (
    <FormDialog
      wide
      title={service ? `编辑服务 · ${service.name}` : '新建 API 服务'}
      description='把任意 HTTP API 作为服务开放给客户调用，客户使用现有 API Key。'
      schema={serviceSchema}
      defaultValues={{
        slug: service?.slug ?? '',
        name: service?.name ?? '',
        description: service?.description ?? '',
        enabled: service?.enabled ?? true,
        channels: service?.channels.map((item) => ({ ...item })) ?? [],
      }}
      refresh={['admin-services']}
      successText={service ? '服务已更新' : '服务已创建'}
      parseError={describeError}
      onClose={onClose}
      onSubmit={({ slug, ...fields }) =>
        service
          ? servicesApi.update(service.id, fields)
          : servicesApi.create({ slug, ...fields })
      }
    >
      {(form) => (
        <>
          <TextField control={form.control} name='name' label='服务名称' />
          <TextField
            control={form.control}
            name='slug'
            label='服务标识'
            placeholder='web-data'
            disabled={Boolean(service)}
            description={`调用地址 /v1/services/${service?.slug ?? '标识'}/…，创建后不可修改`}
          />
          <div className='full'>
            <TextareaField
              control={form.control}
              name='description'
              label='说明'
            />
          </div>
          <fieldset className='full space-y-2'>
            <legend className='text-sm font-medium'>上游渠道</legend>
            <ServiceChannelsField
              channels={channels}
              value={form.watch('channels')}
              onChange={(next) =>
                form.setValue('channels', next, { shouldDirty: true })
              }
            />
          </fieldset>
          <div className='full'>
            <SwitchField
              control={form.control}
              name='enabled'
              label='启用服务'
              description='停用后所有接口立即不可调用。'
            />
          </div>
        </>
      )}
    </FormDialog>
  )
}

const endpointSchema = z.object({
  method: z.enum(METHODS),
  path: z
    .string()
    .trim()
    .max(90, '不超过 90 个字符')
    .regex(
      /^(?:\/(?:[A-Za-z0-9._~:@$,+-]+|\{[A-Za-z][A-Za-z0-9_]*\}))+$/,
      '请填写形如 /company/{id} 的路径'
    ),
  description: z.string().trim().max(2000, '不超过 2000 个字符'),
  retry_safe: z.boolean(),
  enabled: z.boolean(),
  default_rpm_limit: z.number().int().min(1).optional(),
})

export function ServiceEndpointDialog({
  service,
  endpoint,
  onClose,
  onCreated,
}: {
  service: ApiServiceView
  endpoint: ApiServiceEndpointView | null
  onClose: () => void
  onCreated: (endpoint: ApiServiceEndpointView) => void
}) {
  return (
    <FormDialog
      wide
      title={
        endpoint ? `编辑接口 · ${endpoint.method} ${endpoint.path}` : '新建接口'
      }
      description={`服务「${service.name}」的接口。请求会转发到渠道地址加上这里的路径。`}
      schema={endpointSchema}
      defaultValues={{
        method: METHODS.find((item) => item === endpoint?.method) ?? 'GET',
        path: endpoint?.path ?? '',
        description: endpoint?.description ?? '',
        retry_safe: endpoint?.retry_safe ?? false,
        enabled: endpoint?.enabled ?? true,
        default_rpm_limit: endpoint?.default_rpm_limit ?? undefined,
      }}
      refresh={['admin-services', 'admin-models']}
      successText={endpoint ? '接口已更新' : '接口已创建'}
      parseError={describeError}
      onClose={onClose}
      onSubmit={({ method, path, default_rpm_limit = null, ...fields }) => {
        const body = { ...fields, default_rpm_limit }
        return endpoint
          ? servicesApi.updateEndpoint(service.id, endpoint.model_id, body)
          : servicesApi.createEndpoint(service.id, { method, path, ...body })
      }}
      onDone={({ data }) => {
        if (!endpoint) onCreated(data.endpoint)
      }}
    >
      {(form) => (
        <>
          <SelectField
            control={form.control}
            name='method'
            label='方法'
            disabled={Boolean(endpoint)}
            options={METHODS.map((value) => ({ value, label: value }))}
          />
          <TextField
            control={form.control}
            name='path'
            label='路径'
            placeholder='/company/{id}'
            disabled={Boolean(endpoint)}
            description='花括号表示路径参数。创建后不可修改。'
          />
          <div className='full'>
            <TextareaField
              control={form.control}
              name='description'
              label='说明'
              description='会展示给客户，建议写明参数和返回内容。'
            />
          </div>
          <NumberField
            control={form.control}
            name='default_rpm_limit'
            label='每分钟调用上限'
            description='每个客户的上限，留空不限。'
          />
          <SwitchField control={form.control} name='enabled' label='启用接口' />
          {form.watch('method') !== 'GET' && (
            <div className='full'>
              <SwitchField
                control={form.control}
                name='retry_safe'
                label='可安全重试'
                description='仅当重复请求不会产生副作用（如搜索）时开启。开启后上游失败会自动换渠道重试。'
              />
            </div>
          )}
        </>
      )}
    </FormDialog>
  )
}

export function ServicePriceDialog({
  endpoint,
  onClose,
}: {
  endpoint: ApiServiceEndpointView
  onClose: () => void
}) {
  const { currencies, registry } = useCurrencies()
  const defaultCurrency = usePlatformDefaultCurrency()
  const isAmount = (value: string, currency: string) =>
    /^0(?:\.0+)?$/.test(value) ||
    isValidCurrencyAmount(value, currency, { registry })
  const schema = z
    .object({
      currency: z.string(),
      price: z.string().trim().min(1, '请填写售价'),
      cost: z.string().trim(),
    })
    .superRefine(({ currency, price, cost }, ctx) => {
      for (const [path, value] of [
        ['price', price],
        ['cost', cost],
      ] as const)
        if (value && !isAmount(value, currency))
          ctx.addIssue({
            code: 'custom',
            path: [path],
            message: '金额格式无效',
          })
    })
  const publish = (
    side: 'CUSTOMER' | 'SUPPLIER',
    currency: string,
    amount: string
  ) =>
    pricingApi.createPriceVersion({
      model_id: endpoint.model_id,
      side,
      currency,
      basis: 'REQUEST_COMPLETION',
      rates: {
        requests: {
          numerator: Number(amount)
            ? decimalToAtoms(amount, currency, { registry })
            : '0',
          denominator: '1',
        },
      },
      ceilings: { requests: '1' },
    })
  return (
    <FormDialog
      title={`接口定价 · ${endpoint.method} ${endpoint.path}`}
      description='按次计费，仅在上游返回成功（2xx）时收费。需要按返回数量等计费时，请到定价中心为该接口配置公式。'
      schema={schema}
      defaultValues={{
        currency: endpoint.prices[0]?.currency ?? defaultCurrency,
        price: endpoint.prices[0]?.per_call ?? '',
        cost: '',
      }}
      refresh={['admin-services', 'admin-pricing-versions']}
      successText='价格已生效'
      submitText='发布价格'
      parseError={describeError}
      onClose={onClose}
      onSubmit={async ({ currency, price, cost }) => {
        if (cost) await publish('SUPPLIER', currency, cost)
        return publish('CUSTOMER', currency, price)
      }}
    >
      {(form) => (
        <>
          <div className='full'>
            <SelectField
              control={form.control}
              name='currency'
              label='币种'
              options={currencies.map((item) => ({
                value: item.code,
                label: formatCurrencyOptionLabel(item),
              }))}
            />
          </div>
          <TextField
            control={form.control}
            name='price'
            label='客户售价（每次）'
            placeholder='0.01'
            inputMode='decimal'
          />
          <TextField
            control={form.control}
            name='cost'
            label='上游成本（每次）'
            inputMode='decimal'
            description='用于毛利统计，留空则不变。'
          />
        </>
      )}
    </FormDialog>
  )
}

export function ServiceTrialDialog({
  service,
  endpoint,
  onClose,
}: {
  service: ApiServiceView
  endpoint: ApiServiceEndpointView
  onClose: () => void
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className='max-h-[90svh] overflow-y-auto overscroll-contain sm:max-w-[680px]'>
        <DialogHeader>
          <DialogTitle>试用接口</DialogTitle>
          <DialogDescription>{service.name}</DialogDescription>
        </DialogHeader>
        <ServiceTrial
          slug={service.slug}
          endpoint={endpoint}
          gatewayOrigin={resolveGatewayCurlOrigin()}
          send={servicesApi.runService}
        />
      </DialogContent>
    </Dialog>
  )
}
