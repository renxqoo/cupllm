import { ModelError } from "../../values/errors.ts";
import type { ConversionMode } from "./request.ts";

export interface Loss {
  readonly mode: ConversionMode;
  recordDrop(field: string, metricField?: string): void;
  unsupported(field: string): never;
  lossy(field: string, strictField?: string): void;
}

type LossOptions = {
  mode?: ConversionMode;
  onFieldDropped?: (field: string, metricField?: string) => void;
  onFieldRejected?: (field: string) => void;
};

export function createLoss(options: LossOptions, dropped: Set<string>, sink?: string[]): Loss {
  const mode = options.mode ?? "strict";
  const recordDrop = (field: string, metricField?: string) => {
    if (!dropped.has(field)) {
      dropped.add(field);
      options.onFieldDropped?.(field, metricField);
    }
    if (sink && !sink.includes(field)) sink.push(field);
  };
  const unsupported = (field: string): never => {
    options.onFieldRejected?.(field);
    throw new ModelError(
      422,
      "conversion_loss",
      `Cross-protocol conversion cannot preserve ${field}`,
    );
  };
  return {
    mode,
    recordDrop,
    unsupported,
    lossy(field, strictField = field) {
      if (mode === "strict") unsupported(strictField);
      recordDrop(field);
    },
  };
}
