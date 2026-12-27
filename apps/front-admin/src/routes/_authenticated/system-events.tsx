import { createFileRoute } from '@tanstack/react-router'
import { SystemEventsPage } from '@/features/system-events/system-events-page'

export const Route = createFileRoute('/_authenticated/system-events')({
  component: SystemEventsPage,
})
