import { useEffect } from 'react'
import { useNavigate } from '@tanstack/react-router'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@gateway/console-ui/ui/command'
import { getVisibleClientNavGroups } from './nav-items'

export type ClientCommandPaletteProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  isTeamMember: boolean
  isPersonal: boolean
}

export function ClientCommandPalette({
  open,
  onOpenChange,
  isTeamMember,
  isPersonal,
}: ClientCommandPaletteProps) {
  const navigate = useNavigate()
  const commandGroups = getVisibleClientNavGroups({ isTeamMember, isPersonal })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        onOpenChange(!open)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onOpenChange])

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder='输入页面名称快速跳转…' />
      <CommandList>
        <CommandEmpty>未找到匹配的页面</CommandEmpty>
        {commandGroups.map((group) => (
          <CommandGroup key={group.title} heading={group.title}>
            {group.items.map((item) => (
              <CommandItem
                key={item.url}
                onSelect={() => {
                  onOpenChange(false)
                  void navigate({ to: item.url })
                }}
              >
                {item.title}
              </CommandItem>
            ))}
          </CommandGroup>
        ))}
      </CommandList>
    </CommandDialog>
  )
}
