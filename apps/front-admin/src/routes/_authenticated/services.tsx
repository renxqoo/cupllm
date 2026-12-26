import { createFileRoute } from '@tanstack/react-router'
import { ServicesPage } from '@/features/services/services-page'

export const Route = createFileRoute('/_authenticated/services')({
  component: ServicesPage,
})
