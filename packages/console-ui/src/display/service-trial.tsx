import { useEffect, useRef, useState } from 'react'
import { Copy, Loader2, Play } from 'lucide-react'
import { toast } from 'sonner'
import { type ApiServiceEndpointView } from '@gateway/contracts/console-types'
import { PasswordInput } from '../form/password-input'
import {
  acceptsServiceBody,
  buildServiceCurl,
  exampleServiceCall,
  fillServicePath,
  readServiceAnswer,
  servicePathParameters,
  serviceUrl,
  type ServiceTrialAnswer,
  type ServiceTrialBody,
} from '../lib/api-service'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { ErrorAlert } from './error-alert'
import { JsonView } from './json-view'

function answerValue(answer: ServiceTrialAnswer): unknown {
  if (answer.text === null) return `文件，共 ${answer.size} 字节`
  try {
    return JSON.parse(answer.text) as unknown
  } catch {
    return answer.text
  }
}

export function ServiceTrial({
  slug,
  endpoint,
  gatewayOrigin,
  send,
}: {
  slug: string
  endpoint: Pick<ApiServiceEndpointView, 'method' | 'path'>
  gatewayOrigin: string
  send: (body: ServiceTrialBody, signal: AbortSignal) => Promise<Response>
}) {
  const { method, path } = endpoint
  const parameters = servicePathParameters(path)
  const example = exampleServiceCall(slug, endpoint)
  const [apiKey, setApiKey] = useState('')
  const [values, setValues] = useState<Record<string, string>>({})
  const [query, setQuery] = useState(example.query)
  const [body, setBody] = useState(example.body)
  const [answer, setAnswer] = useState<ServiceTrialAnswer | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [running, setRunning] = useState(false)
  const controllerRef = useRef<AbortController | null>(null)
  useEffect(() => () => controllerRef.current?.abort(), [])

  const missing = parameters.some((name) => !values[name]?.trim())
  const call = {
    service: slug,
    method,
    path: missing ? path : fillServicePath(path, values),
    query: query.trim().replace(/^\?/, ''),
    body: acceptsServiceBody(method) ? body : '',
  }

  async function run() {
    const controller = new AbortController()
    controllerRef.current = controller
    setRunning(true)
    setAnswer(null)
    setError(null)
    try {
      const response = await send(
        { ...call, api_key: apiKey.trim() },
        controller.signal
      )
      setAnswer(await readServiceAnswer(response))
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure)
    } finally {
      setRunning(false)
    }
  }

  async function copyCurl() {
    try {
      await navigator.clipboard.writeText(buildServiceCurl(gatewayOrigin, call))
      toast.success('cURL 命令已复制')
    } catch {
      toast.error('复制失败，请检查浏览器剪贴板权限')
    }
  }

  return (
    <form
      className='space-y-4'
      onSubmit={(event) => {
        event.preventDefault()
        void run()
      }}
    >
      <div className='font-mono-tabular rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-[12.5px] break-all'>
        {method} {serviceUrl(slug, call.path)}
      </div>
      <div className='grid gap-1.5'>
        <Label htmlFor='trial-key'>API Key</Label>
        <PasswordInput
          id='trial-key'
          autoComplete='off'
          placeholder='sk_...'
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
        />
        <p className='text-[12px] text-[var(--text-muted)]'>
          试用是真实调用，会按该 Key 所属组织计费。
        </p>
      </div>
      {parameters.map((name) => (
        <div key={name} className='grid gap-1.5'>
          <Label htmlFor={`trial-param-${name}`}>路径参数 {name}</Label>
          <Input
            id={`trial-param-${name}`}
            value={values[name] ?? ''}
            onChange={(event) =>
              setValues((current) => ({
                ...current,
                [name]: event.target.value,
              }))
            }
          />
        </div>
      ))}
      <div className='grid gap-1.5'>
        <Label htmlFor='trial-query'>查询参数</Label>
        <Input
          id='trial-query'
          className='font-mono-tabular'
          placeholder='q=cup&limit=10'
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {acceptsServiceBody(method) && (
        <div className='grid gap-1.5'>
          <Label htmlFor='trial-body'>请求体（JSON）</Label>
          <Textarea
            id='trial-body'
            rows={6}
            spellCheck={false}
            className='max-h-80 font-mono text-xs'
            value={body}
            onChange={(event) => setBody(event.target.value)}
          />
        </div>
      )}
      <div className='flex flex-wrap justify-end gap-2'>
        <Button type='button' variant='outline' onClick={() => void copyCurl()}>
          <Copy className='size-4' /> 复制 cURL
        </Button>
        <Button type='submit' disabled={running || missing || !apiKey.trim()}>
          {running ? (
            <Loader2 className='size-4 animate-spin' />
          ) : (
            <Play className='size-4' />
          )}
          发送请求
        </Button>
      </div>
      {error !== null && <ErrorAlert error={error} />}
      {answer && (
        <div className='space-y-2' role='status'>
          <div className='flex flex-wrap items-center gap-1.5'>
            <Badge variant={answer.status < 400 ? 'success' : 'destructive'}>
              HTTP {answer.status}
            </Badge>
            {answer.latencyMs && (
              <Badge variant='outline'>耗时 {answer.latencyMs} ms</Badge>
            )}
            {answer.cost && <Badge variant='outline'>费用 {answer.cost}</Badge>}
          </div>
          <JsonView
            value={answerValue(answer)}
            title={answer.contentType || '响应'}
          />
        </div>
      )}
    </form>
  )
}
