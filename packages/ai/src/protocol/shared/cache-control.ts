import type { Loss } from "../ir/loss.ts";
import type { CacheControl } from "../ir/request.ts";
import { optionalObject } from "../../values/errors.ts";

export function readCacheControl(
  value: unknown,
  path: string,
  loss: Loss,
): CacheControl | undefined {
  if (value === undefined || value === null) return undefined;
  const { type, ttl, ...extra } = optionalObject(value);
  if (
    type === "ephemeral" &&
    (ttl === undefined || ttl === "5m" || ttl === "1h") &&
    !Object.keys(extra).length
  )
    return { type, ...(ttl ? { ttl } : {}) };
  loss.lossy(path);
  return undefined;
}

export function takeCacheControl(
  source: Record<string, unknown>,
  path: string,
  loss: Loss,
): { rest: Record<string, unknown>; cacheControl: CacheControl | undefined } {
  const { cache_control: control, prompt_cache_breakpoint: breakpoint, ...rest } = source;
  const explicit = optionalObject(breakpoint).mode === "explicit";
  if (breakpoint !== undefined && breakpoint !== null && (!explicit || loss.mode === "strict"))
    loss.lossy(`${path}.prompt_cache_breakpoint`);
  return {
    rest,
    cacheControl: readCacheControl(
      control ?? (explicit ? { type: "ephemeral" } : undefined),
      `${path}.cache_control`,
      loss,
    ),
  };
}
