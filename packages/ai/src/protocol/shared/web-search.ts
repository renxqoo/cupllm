import { isPlainObject, optionalObject } from "../../values/errors.ts";
import type { Loss } from "../ir/loss.ts";
import { locationFields, type SearchLocation, type WebSearch } from "../ir/request.ts";

type JsonObject = Record<string, unknown>;
type OptionReader = (search: WebSearch, value: unknown, path: string, loss: Loss) => void;

export type SearchOptions = Readonly<Record<string, OptionReader | "hint">>;

export const webSearchName = "web_search";

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function readDomains(value: unknown, path: string, loss: Loss): string[] | undefined {
  if (!present(value) || (Array.isArray(value) && !value.length)) return undefined;
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry))
    return loss.unsupported(path);
  return value;
}

function readLocation(value: unknown, path: string, loss: Loss): SearchLocation {
  if (!isPlainObject(value)) return loss.unsupported(path);
  const { type, approximate, ...direct } = value;
  if (present(type) && type !== "approximate") return loss.unsupported(path);
  const fields = approximate === undefined ? direct : optionalObject(approximate);
  const location: SearchLocation = {};
  for (const [key, entry] of Object.entries(fields)) {
    if (!present(entry)) continue;
    const field = locationFields.find((name) => name === key);
    if (!field || typeof entry !== "string") return loss.unsupported(`${path}.${key}`);
    location[field] = entry;
  }
  return location;
}

function readLimit(value: unknown, path: string, loss: Loss): number | undefined {
  if (!present(value)) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    return loss.unsupported(path);
  return value;
}

export const readUserLocation: OptionReader = (search, value, path, loss) => {
  const location = readLocation(value, path, loss);
  if (Object.keys(location).length) search.location = location;
};

export const readContextSize: OptionReader = (search, value, path, loss) => {
  if (value !== "low" && value !== "medium" && value !== "high") return loss.unsupported(path);
  search.contextSize = value;
};

export const readAllowedDomains: OptionReader = (search, value, path, loss) => {
  const domains = readDomains(value, path, loss);
  if (domains) search.allowedDomains = domains;
};

export const readBlockedDomains: OptionReader = (search, value, path, loss) => {
  const domains = readDomains(value, path, loss);
  if (domains) search.blockedDomains = domains;
};

export const readMaxUses: OptionReader = (search, value, path, loss) => {
  const limit = readLimit(value, path, loss);
  if (limit !== undefined) search.maxUses = limit;
};

export function readSearchOptions(
  options: JsonObject,
  readers: SearchOptions,
  loss: Loss,
  search: WebSearch = {},
  parent = "tools.web_search",
): WebSearch {
  for (const [key, value] of Object.entries(options)) {
    if (!present(value)) continue;
    const path = `${parent}.${key}`;
    const reader = Object.hasOwn(readers, key) ? readers[key] : undefined;
    if (typeof reader === "function") reader(search, value, path, loss);
    else if (reader === "hint" && loss.mode === "compat") loss.recordDrop(path);
    else loss.unsupported(path);
  }
  return search;
}

export function approximateLocation(location: SearchLocation | undefined) {
  return location ? { user_location: { type: "approximate", ...location } } : {};
}

export function requireUnlimitedSearch(
  search: WebSearch,
  request: { toolChoice?: unknown; tools: readonly unknown[] },
  loss: Loss,
): void {
  if (search.forced || (request.toolChoice === "required" && !request.tools.length))
    loss.unsupported("forced web search");
  if (search.maxUses !== undefined) loss.unsupported("web search call limit");
  if (search.allowedDomains || search.blockedDomains) loss.unsupported("web search domain filters");
}
