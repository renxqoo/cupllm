import {
  BASE_OPERATION_LABELS,
  formatOperationLabel as formatSharedOperationLabel,
} from '@gateway/console-ui/lib/pricing-format'

export const localizedOperationLabels = BASE_OPERATION_LABELS

export function formatOperationLabel(operation: string): string {
  return formatSharedOperationLabel(operation)
}
