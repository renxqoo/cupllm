import {
  formatServicePrice,
  serviceUrl,
} from '@gateway/console-ui/lib/api-service'
import { type CurrencyRegistry } from '@gateway/console-ui/lib/money'
import { SectionCard } from '@gateway/console-ui/page/section-card'
import { Badge } from '@gateway/console-ui/ui/badge'
import { Button } from '@gateway/console-ui/ui/button'
import { Switch } from '@gateway/console-ui/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@gateway/console-ui/ui/table'
import {
  type ApiServiceEndpointView,
  type ApiServiceView,
} from '@gateway/contracts/console-types'
import { Pencil, Plus, Trash2 } from 'lucide-react'

export type EndpointAction = 'price' | 'trial' | 'edit' | 'delete'

const ACTIONS: readonly [EndpointAction, string][] = [
  ['price', '定价'],
  ['trial', '试用'],
  ['edit', '编辑'],
  ['delete', '删除'],
]

export function ServiceCard({
  service,
  channelNames,
  registry,
  togglePending,
  onEdit,
  onDelete,
  onAddEndpoint,
  onToggleEndpoint,
  onEndpointAction,
}: {
  service: ApiServiceView
  channelNames: ReadonlyMap<string, string>
  registry: CurrencyRegistry
  togglePending: boolean
  onEdit: () => void
  onDelete: () => void
  onAddEndpoint: () => void
  onToggleEndpoint: (endpoint: ApiServiceEndpointView, on: boolean) => void
  onEndpointAction: (
    action: EndpointAction,
    endpoint: ApiServiceEndpointView
  ) => void
}) {
  return (
    <SectionCard
      title={service.name}
      description={service.description || undefined}
      actions={
        <div className='flex flex-wrap justify-end gap-2'>
          <Button size='sm' variant='outline' onClick={onAddEndpoint}>
            <Plus className='size-4' /> 新建接口
          </Button>
          <Button
            size='sm'
            variant='ghost'
            aria-label={`编辑服务 ${service.name}`}
            onClick={onEdit}
          >
            <Pencil className='size-3.5' /> 编辑
          </Button>
          <Button
            size='icon'
            variant='ghost'
            aria-label={`删除服务 ${service.name}`}
            onClick={onDelete}
          >
            <Trash2 className='size-4' />
          </Button>
        </div>
      }
    >
      <div className='flex flex-wrap items-center gap-2 text-[12.5px]'>
        <Badge variant={service.enabled ? 'success' : 'secondary'}>
          {service.enabled ? '已启用' : '已停用'}
        </Badge>
        <code className='font-mono-tabular text-[var(--text-secondary)]'>
          {serviceUrl(service.slug, '')}
        </code>
        {service.channels.length === 0 ? (
          <Badge variant='destructive'>未绑定渠道，无法调用</Badge>
        ) : (
          service.channels.map((item) => (
            <Badge key={item.channel_id} variant='outline'>
              {channelNames.get(item.channel_id) ?? item.channel_id}
            </Badge>
          ))
        )}
      </div>
      {service.endpoints.length === 0 ? (
        <p className='text-[13px] text-[var(--text-muted)]'>
          还没有接口。未定义的路径都会返回 404。
        </p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>接口</TableHead>
              <TableHead>价格</TableHead>
              <TableHead>启用</TableHead>
              <TableHead className='text-right'>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {service.endpoints.map((endpoint) => {
              const label = `${endpoint.method} ${endpoint.path}`
              return (
                <TableRow key={endpoint.model_id}>
                  <TableCell>
                    <div className='font-mono-tabular text-[12.5px] font-medium break-all'>
                      {label}
                    </div>
                    {endpoint.description && (
                      <div className='text-[12px] whitespace-pre-line text-[var(--text-muted)]'>
                        {endpoint.description}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {endpoint.prices.length === 0 ? (
                      <Badge variant='destructive'>未定价，不可调用</Badge>
                    ) : (
                      endpoint.prices.map((price) => (
                        <div
                          key={price.currency}
                          className='font-mono-tabular text-[12.5px] whitespace-nowrap'
                        >
                          {formatServicePrice(price, registry)}
                        </div>
                      ))
                    )}
                  </TableCell>
                  <TableCell>
                    <Switch
                      aria-label={`启用 ${label}`}
                      checked={endpoint.enabled}
                      disabled={togglePending}
                      onCheckedChange={(on) => onToggleEndpoint(endpoint, on)}
                    />
                  </TableCell>
                  <TableCell className='text-right whitespace-nowrap'>
                    {ACTIONS.map(([action, text]) => (
                      <Button
                        key={action}
                        size='sm'
                        variant='ghost'
                        aria-label={`${text} ${label}`}
                        onClick={() => onEndpointAction(action, endpoint)}
                      >
                        {text}
                      </Button>
                    ))}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      )}
    </SectionCard>
  )
}
