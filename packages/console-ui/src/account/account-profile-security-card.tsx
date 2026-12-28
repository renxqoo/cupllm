import { useMemo } from 'react'
import { z } from 'zod'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2, Save } from 'lucide-react'
import { ErrorAlert } from '../display/error-alert'
import { PasswordField, SwitchField, TextField } from '../form'
import { type ApiErrorInfo } from '../lib/api-error'
import { type WriteResult } from '../lib/http'
import { cn } from '../lib/utils'
import { requiredText } from '../lib/validation'
import { SectionCard } from '../page/section-card'
import { Button } from '../ui/button'
import { Form } from '../ui/form'

export type AccountProfileUpdateInput = {
  name?: string
  current_password?: string
  new_password?: string
  revoke_other_sessions: boolean
}

export type AccountProfileUpdateResponse = {
  user: { name: string }
  password_updated: boolean
  revoked_other_sessions: number
}

type ProfileSecurityFormValues = {
  name: string
  current_password: string
  new_password: string
  revoke_other_sessions: boolean
}

export type AccountProfileSecurityCardProps<
  TData extends AccountProfileUpdateResponse,
> = {
  initialName: string
  title: string
  description?: string
  className?: string
  layout?: 'stacked' | 'grid'
  nameLabel?: string
  namePlaceholder?: string
  currentPasswordLabel: string
  currentPasswordPlaceholder?: string
  currentPasswordDescription?: string
  newPasswordLabel: string
  newPasswordPlaceholder?: string
  newPasswordDescription?: string
  revokeOthersLabel: string
  revokeOthersDescription: string
  submitLabel: string
  submittingLabel?: string
  showSaveIcon?: boolean
  requireCurrentPasswordOnChange?: boolean
  requireChangeBeforeSubmit?: boolean
  omitUnchangedName?: boolean
  refreshKeys?: readonly string[]
  parseError?: (error: unknown) => ApiErrorInfo
  onSubmit: (input: AccountProfileUpdateInput) => Promise<WriteResult<TData>>
  onSuccess?: (result: WriteResult<TData>) => void
}

export function AccountProfileSecurityCard<
  TData extends AccountProfileUpdateResponse,
>({
  initialName,
  title,
  description,
  className,
  layout = 'grid',
  nameLabel = '显示名称',
  namePlaceholder = '请输入显示名称',
  currentPasswordLabel,
  currentPasswordPlaceholder,
  currentPasswordDescription,
  newPasswordLabel,
  newPasswordPlaceholder,
  newPasswordDescription,
  revokeOthersLabel,
  revokeOthersDescription,
  submitLabel,
  submittingLabel,
  showSaveIcon = false,
  requireCurrentPasswordOnChange = false,
  requireChangeBeforeSubmit = false,
  omitUnchangedName = false,
  refreshKeys = [],
  parseError,
  onSubmit,
  onSuccess,
}: AccountProfileSecurityCardProps<TData>) {
  const queryClient = useQueryClient()

  const schema = useMemo(
    () =>
      z
        .object({
          name: requiredText(nameLabel, 120),
          current_password: z.string().max(128, '当前密码不能超过 128 个字符'),
          new_password: z.string().max(128, '新密码不能超过 128 个字符'),
          revoke_other_sessions: z.boolean(),
        })
        .superRefine((values, ctx) => {
          const wantsPassword = values.new_password.length > 0
          if (wantsPassword && values.new_password.length < 8) {
            ctx.addIssue({
              code: 'custom',
              path: ['new_password'],
              message: '新密码至少 8 个字符',
            })
          }
          if (
            requireCurrentPasswordOnChange &&
            wantsPassword &&
            values.current_password.length === 0
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['current_password'],
              message: '修改密码时请填写当前密码',
            })
          }
          if (
            requireChangeBeforeSubmit &&
            values.name.trim() === initialName.trim() &&
            !wantsPassword
          ) {
            ctx.addIssue({
              code: 'custom',
              path: ['name'],
              message: '请修改昵称或填写新密码后再保存',
            })
          }
        }),
    [
      initialName,
      nameLabel,
      requireChangeBeforeSubmit,
      requireCurrentPasswordOnChange,
    ]
  )

  const form = useForm<ProfileSecurityFormValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: initialName,
      current_password: '',
      new_password: '',
      revoke_other_sessions: false,
    },
  })

  const mutation = useMutation({
    mutationFn: (values: ProfileSecurityFormValues) => {
      const trimmedName = values.name.trim()
      const nameChanged = trimmedName !== initialName
      return onSubmit({
        ...(!omitUnchangedName || nameChanged ? { name: trimmedName } : {}),
        ...(values.current_password
          ? { current_password: values.current_password }
          : {}),
        ...(values.new_password ? { new_password: values.new_password } : {}),
        revoke_other_sessions: values.revoke_other_sessions,
      })
    },
    onSuccess: (result) => {
      form.reset({
        name: result.data.user.name,
        current_password: '',
        new_password: '',
        revoke_other_sessions: false,
      })
      onSuccess?.(result)
      for (const key of refreshKeys) {
        void queryClient.invalidateQueries({ queryKey: [key] })
      }
    },
  })

  return (
    <SectionCard
      title={title}
      description={description}
      className={className}
      contentClassName={
        layout === 'stacked'
          ? 'flex flex-1 flex-col justify-between'
          : undefined
      }
    >
      <Form {...form}>
        <form
          noValidate
          className={cn(
            'space-y-4',
            layout === 'stacked' && 'flex flex-1 flex-col justify-between'
          )}
          onSubmit={(event) => {
            event.stopPropagation()
            void form.handleSubmit((values) => {
              if (!mutation.isPending) mutation.mutate(values)
            })(event)
          }}
        >
          <fieldset
            disabled={mutation.isPending}
            className={cn(
              'grid min-w-0 gap-4',
              layout === 'grid' && 'sm:grid-cols-2 [&>.full]:sm:col-span-2'
            )}
          >
            <div className='full'>
              <TextField
                control={form.control}
                name='name'
                label={nameLabel}
                placeholder={namePlaceholder}
              />
            </div>
            <PasswordField
              control={form.control}
              name='current_password'
              label={currentPasswordLabel}
              placeholder={currentPasswordPlaceholder}
              description={currentPasswordDescription}
              autoComplete='current-password'
            />
            <PasswordField
              control={form.control}
              name='new_password'
              label={newPasswordLabel}
              placeholder={newPasswordPlaceholder}
              description={newPasswordDescription}
              autoComplete='new-password'
            />
            <div className='full'>
              <SwitchField
                control={form.control}
                name='revoke_other_sessions'
                label={revokeOthersLabel}
                description={revokeOthersDescription}
              />
            </div>
          </fieldset>

          {mutation.isError && (
            <ErrorAlert error={mutation.error} write parseError={parseError} />
          )}

          <div className='flex justify-end'>
            <Button type='submit' disabled={mutation.isPending}>
              {mutation.isPending ? (
                <Loader2 className='size-4 animate-spin' aria-hidden='true' />
              ) : showSaveIcon ? (
                <Save className='size-4' aria-hidden='true' />
              ) : null}
              <span>
                {mutation.isPending
                  ? (submittingLabel ?? submitLabel)
                  : submitLabel}
              </span>
            </Button>
          </div>
        </form>
      </Form>
    </SectionCard>
  )
}
