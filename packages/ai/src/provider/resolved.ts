import type { DeclarativeProviderConfig } from "./config.ts";

export type DeclarativeProvider = {
  name: string;
  version: string;
  config: DeclarativeProviderConfig;
};
