import { type ChannelAuth } from '@/api/channels'

export type ChannelAuthForm = {
  scheme: ChannelAuth['scheme']
  name: string
  prefix: string
}

export function readChannelAuth(auth?: ChannelAuth): ChannelAuthForm {
  return {
    scheme: auth?.scheme ?? 'bearer',
    name:
      auth?.scheme === 'header'
        ? auth.header_name
        : auth?.scheme === 'query'
          ? auth.param_name
          : '',
    prefix: auth?.scheme === 'header' ? (auth.prefix ?? '') : '',
  }
}

export function toChannelAuth(form: ChannelAuthForm): ChannelAuth {
  const name = form.name.trim()
  if (form.scheme === 'none' || form.scheme === 'bearer')
    return { scheme: form.scheme }
  if (!name) throw new Error('请填写上游鉴权的请求头或参数名称')
  return form.scheme === 'query'
    ? { scheme: 'query', param_name: name }
    : {
        scheme: 'header',
        header_name: name,
        ...(form.prefix ? { prefix: form.prefix } : {}),
      }
}
