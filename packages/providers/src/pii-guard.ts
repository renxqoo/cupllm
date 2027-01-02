export type PiiGuardMode = "redact" | "block" | "off";

type PiiRule = "private_key" | "api_key" | "credit_card" | "ssn" | "email" | "phone";

type PiiFinding = {
  readonly rule: PiiRule;
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
};

export type PiiGuardResult = {
  readonly action: "pass" | "redacted" | "blocked";
  readonly text: string;
  readonly findings: readonly PiiFinding[];
};

export type PiiGuardStream = {
  readonly pendingLength: number;
  push(text: string): PiiGuardResult;
  end(): PiiGuardResult;
};

export type PiiGuard = {
  inspect(text: string): PiiGuardResult;
  openStream(): PiiGuardStream;
};

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g;
const PEM_INLINE_CHUNK_RE = /^[ \t]+([A-Za-z0-9+/=]{16,}|[A-Za-z0-9+/]+=+)/;
const PEM_BASE64_LINE_RE = /^([ \t]*)([A-Za-z0-9+/=]+)[ \t]*$/;
const PEM_BASE64_DELIMITED_RE = /^([ \t]*)([A-Za-z0-9+/=]+)["'\\}\])]/;
const SK_API_KEY_RE = /(?<![A-Za-z0-9_-])sk[-_][A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const AWS_ACCESS_KEY_RE = /(?<![A-Za-z0-9])(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{16}(?![A-Za-z0-9])/g;
const GH_TOKEN_RE =
  /(?<![A-Za-z0-9_])(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_])/g;
const BEARER_TOKEN_RE =
  /(?<![A-Za-z0-9])Bearer[ \t]+[A-Za-z0-9._~+/=-]{20,}(?![A-Za-z0-9._~+/=-])/g;
const CARD_CANDIDATE_RE = /(?<![A-Za-z0-9])[23456][0-9 -]{11,23}[0-9](?![A-Za-z0-9])/g;
const SSN_RE =
  /(?<![0-9-])(?!000|666|9[0-9]{2})[0-9]{3}-(?!00)[0-9]{2}-(?!0000)[0-9]{4}(?![0-9-])/g;
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+])[A-Za-z0-9][A-Za-z0-9._%+-]{0,63}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,24}(?![A-Za-z0-9._%+-])/g;
const CN_PHONE_RE = /(?<![0-9])(?:\+?86[- ]?)?1[3-9][0-9]{9}(?![0-9])/g;
const US_PHONE_RE =
  /(?<![0-9A-Za-z])(?:\+?1[-. ]?)?(?:\([2-9][0-9]{2}\)[-. ]?|[2-9][0-9]{2}[-. ])[2-9][0-9]{2}[-. ][0-9]{4}(?![0-9A-Za-z])/g;
const E164_PHONE_RE = /(?<![0-9A-Za-z])\+[1-9][0-9]{0,2}(?:[-. ]?[0-9]{2,4}){2,4}(?![0-9A-Za-z])/g;

const CARD_PREFIX_RE =
  /^(?:4[0-9]{12}(?:[0-9]{3}(?:[0-9]{3})?)?|(?:5[1-5][0-9]{2}|222[1-9]|22[3-9][0-9]|2[3-6][0-9]{2}|27[01][0-9]|2720)[0-9]{12}|3[47][0-9]{13}|(?:6011|65[0-9]{2}|64[4-9][0-9])[0-9]{12}|62[0-9]{14,17}|(?:30[0-5]|36|38)[0-9]{11,13}|35[0-9]{14})$/;

const MAX_PEM_SPAN_CHARS = 16_384;
const MAX_UNBROKEN_CHARS = 16_384;
const SPACED_NUMBER_CHARS = 32;
const SPACED_NUMBER_RES = [CARD_CANDIDATE_RE, CN_PHONE_RE, US_PHONE_RE, E164_PHONE_RE];
const SEPARATOR_RE = /[^A-Za-z0-9._%+\-/~=@()\ud800-\udbff]/;
const PEM_FOOTER_RE = /-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----$/;
const PEM_OPEN_HEADER_RE =
  /-----BEGIN [A-Z0-9 ]{0,32}(?:P(?:R(?:I(?:V(?:A(?:T(?:E(?: (?:K(?:E(?:Y(?:-{0,4})?)?)?)?)?)?)?)?)?)?)?)?$/;

function isValidLuhn(digits: string): boolean {
  if (!/^[0-9]{13,19}$/.test(digits)) return false;
  if (/^([0-9])\1+$/.test(digits)) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (alternate) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

function collectRegexMatches(
  text: string,
  pattern: RegExp,
  rule: PiiRule,
  replacement: string,
  out: PiiFinding[],
  predicate?: (matched: string) => boolean,
): void {
  pattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = match[0];
    if (value.length === 0) {
      pattern.lastIndex++;
      continue;
    }
    if (predicate && !predicate(value)) continue;
    out.push({
      rule,
      start: match.index,
      end: match.index + value.length,
      replacement,
    });
  }
}

function findLineBreak(text: string, from: number, limit: number): number {
  for (let i = from; i < limit; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0a || ch === 0x0d) return i;
  }
  return limit;
}

function skipLineBreak(text: string, at: number, limit: number): number {
  if (at >= limit) return limit;
  if (text.charCodeAt(at) === 0x0d && at + 1 < limit && text.charCodeAt(at + 1) === 0x0a) {
    return at + 2;
  }
  return at + 1;
}

function advanceTruncatedPemEnd(text: string, headerEnd: number, searchWindowEnd: number): number {
  let end = headerEnd;
  let cursor = headerEnd;
  const headerLineEnd = findLineBreak(text, cursor, searchWindowEnd);
  while (cursor < headerLineEnd) {
    const inlineMatch = PEM_INLINE_CHUNK_RE.exec(text.slice(cursor, headerLineEnd));
    if (!inlineMatch) break;
    cursor += inlineMatch[0].length;
    end = cursor;
  }
  if (cursor < headerLineEnd && text.slice(cursor, headerLineEnd).trim().length > 0) {
    return end;
  }
  let lineStart = skipLineBreak(text, headerLineEnd, searchWindowEnd);
  while (lineStart < searchWindowEnd) {
    const lineEnd = findLineBreak(text, lineStart, searchWindowEnd);
    const line = text.slice(lineStart, lineEnd);
    if (line.trim().length === 0) break;
    const fullMatch = PEM_BASE64_LINE_RE.exec(line);
    if (fullMatch) {
      end = lineStart + fullMatch[1]!.length + fullMatch[2]!.length;
      lineStart = skipLineBreak(text, lineEnd, searchWindowEnd);
      continue;
    }
    const delimitedMatch = PEM_BASE64_DELIMITED_RE.exec(line);
    if (delimitedMatch) {
      end = lineStart + delimitedMatch[1]!.length + delimitedMatch[2]!.length;
    }
    break;
  }
  return end;
}

function collectPrivateKeyMatches(text: string, out: PiiFinding[]): void {
  PEM_BEGIN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_BEGIN_RE.exec(text)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    const searchWindowEnd = Math.min(text.length, start + MAX_PEM_SPAN_CHARS);
    PEM_END_RE.lastIndex = end;
    const endMatch = PEM_END_RE.exec(text.slice(0, searchWindowEnd));
    if (endMatch) {
      end = endMatch.index + endMatch[0].length;
    } else {
      end = advanceTruncatedPemEnd(text, end, searchWindowEnd);
    }
    PEM_BEGIN_RE.lastIndex = end;
    out.push({
      rule: "private_key",
      start,
      end,
      replacement: "[REDACTED_PRIVATE_KEY]",
    });
  }
}

function isValidCardCandidate(matched: string): boolean {
  if (/[ -]{2,}/.test(matched)) return false;
  const digits = matched.replace(/[ -]/g, "");
  return CARD_PREFIX_RE.test(digits) && isValidLuhn(digits);
}

function isValidE164Candidate(matched: string): boolean {
  const digits = matched.replace(/[^0-9]/g, "");
  return digits.length >= 8 && digits.length <= 15;
}

function resolveNonOverlapping(raw: PiiFinding[]): PiiFinding[] {
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const merged: PiiFinding[] = [];
  let cursor = -1;
  for (const item of raw) {
    if (item.start >= cursor) {
      merged.push(item);
      cursor = item.end;
    }
  }
  return merged;
}

function scanPii(text: string): PiiFinding[] {
  const raw: PiiFinding[] = [];
  collectPrivateKeyMatches(text, raw);
  collectRegexMatches(text, BEARER_TOKEN_RE, "api_key", "Bearer [REDACTED_TOKEN]", raw);
  collectRegexMatches(text, SK_API_KEY_RE, "api_key", "[REDACTED_API_KEY]", raw);
  collectRegexMatches(text, AWS_ACCESS_KEY_RE, "api_key", "[REDACTED_AWS_KEY]", raw);
  collectRegexMatches(text, GH_TOKEN_RE, "api_key", "[REDACTED_GH_TOKEN]", raw);
  collectRegexMatches(
    text,
    CARD_CANDIDATE_RE,
    "credit_card",
    "[REDACTED_CARD]",
    raw,
    isValidCardCandidate,
  );
  collectRegexMatches(text, SSN_RE, "ssn", "[REDACTED_SSN]", raw);
  collectRegexMatches(text, EMAIL_RE, "email", "[REDACTED_EMAIL]", raw);
  collectRegexMatches(text, CN_PHONE_RE, "phone", "[REDACTED_PHONE]", raw);
  collectRegexMatches(text, US_PHONE_RE, "phone", "[REDACTED_PHONE]", raw);
  collectRegexMatches(text, E164_PHONE_RE, "phone", "[REDACTED_PHONE]", raw, isValidE164Candidate);
  return resolveNonOverlapping(raw);
}

function inspectText(text: string, mode: PiiGuardMode): PiiGuardResult {
  const findings = mode === "off" || text.length === 0 ? [] : scanPii(text);
  if (findings.length === 0) return { action: "pass", text, findings };
  if (mode === "block") return { action: "blocked", text, findings };
  let output = "";
  let pos = 0;
  for (const finding of findings) {
    output += text.slice(pos, finding.start) + finding.replacement;
    pos = finding.end;
  }
  return { action: "redacted", text: output + text.slice(pos), findings };
}

function isBearerTokenChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 95 ||
    code === 126 ||
    code === 43 ||
    code === 47 ||
    code === 61 ||
    code === 45
  );
}

function isInlineWs(code: number): boolean {
  return code === 32 || code === 9;
}

type WsRunCache = {
  start: number;
  end: number;
  holdsBearer: boolean;
};

function checkBearerWsRun(
  text: string,
  cut: number,
  trailingWsStart: number,
  cache: WsRunCache,
): boolean {
  if (cut >= trailingWsStart && trailingWsStart < text.length) {
    if (cache.start !== trailingWsStart || cache.end !== text.length) {
      cache.start = trailingWsStart;
      cache.end = text.length;
      cache.holdsBearer = trailingWsStart >= 6 && text.startsWith("Bearer", trailingWsStart - 6);
    }
    return cache.holdsBearer;
  }
  if (cut > cache.start && cut <= cache.end) {
    return cache.holdsBearer;
  }
  let start = cut;
  while (start > 0 && isInlineWs(text.charCodeAt(start - 1))) start--;
  let end = cut;
  while (end < text.length && isInlineWs(text.charCodeAt(end))) end++;
  cache.start = start;
  cache.end = end;
  if (start === cut || start < 6 || !text.startsWith("Bearer", start - 6)) {
    cache.holdsBearer = false;
    return false;
  }
  let j = end;
  let tokenLen = 0;
  while (j < text.length && isBearerTokenChar(text.charCodeAt(j))) {
    j++;
    tokenLen++;
  }
  cache.holdsBearer = j >= text.length || tokenLen >= 20;
  return cache.holdsBearer;
}

function crossesSpacedNumber(text: string, cut: number): boolean {
  const from = Math.max(0, cut - SPACED_NUMBER_CHARS);
  const window = text.slice(from, cut + SPACED_NUMBER_CHARS);
  return SPACED_NUMBER_RES.some((pattern) => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(window)) !== null) {
      const start = from + match.index;
      if (start >= cut) return false;
      if (start + match[0].length > cut) return true;
      pattern.lastIndex = match.index + 1;
    }
    return false;
  });
}

function separatesMatches(
  text: string,
  cut: number,
  trailingWsStart: number,
  wsCache: WsRunCache,
): boolean {
  const last = text[cut - 1]!;
  if (!SEPARATOR_RE.test(last)) return false;
  if (last !== " " && last !== "\t") return true;
  if (checkBearerWsRun(text, cut, trailingWsStart, wsCache)) return false;
  if (!/[0-9) \t-]/.test(text[cut - 2] ?? "")) return true;
  const next = text[cut];
  if (next !== undefined && !/[0-9( \t-]/.test(next)) return true;
  return cut + SPACED_NUMBER_CHARS <= text.length && !crossesSpacedNumber(text, cut);
}

function settledLength(
  text: string,
  minCut = 1,
  trailingWsStart = text.length,
): { readonly length: number; readonly limit: number } {
  const keys: PiiFinding[] = [];
  collectPrivateKeyMatches(text, keys);
  let limit = PEM_OPEN_HEADER_RE.exec(text)?.index ?? text.length;
  for (const { start, end } of keys) {
    const open = !PEM_FOOTER_RE.test(text.slice(start, end));
    if (open && text.length - start < MAX_PEM_SPAN_CHARS) limit = Math.min(limit, start);
  }
  const stopAt = Math.max(1, Math.min(minCut, limit));
  const wsCache: WsRunCache = { start: -1, end: -1, holdsBearer: false };
  for (let cut = limit; cut >= stopAt; cut--) {
    const key = keys.find(({ start, end }) => cut > start && cut < end);
    if (key) cut = key.start;
    if (cut <= 0) break;
    if (separatesMatches(text, cut, trailingWsStart, wsCache)) return { length: cut, limit };
    if (wsCache.holdsBearer && cut > wsCache.start && cut <= wsCache.end) {
      cut = wsCache.start + 1;
    }
  }
  if (limit <= MAX_UNBROKEN_CHARS) return { length: 0, limit };
  const forced = limit - MAX_UNBROKEN_CHARS / 2;
  return {
    length: scanPii(text).find(({ start, end }) => forced > start && forced < end)?.start ?? forced,
    limit,
  };
}

export function createPiiGuard({ mode }: { readonly mode: PiiGuardMode }): PiiGuard {
  const inspect = (text: string) => inspectText(text, mode);
  return {
    inspect,
    openStream() {
      let pending = "";
      let scannedLimit = 0;
      let trailingWsStart = 0;
      return {
        get pendingLength() {
          return pending.length;
        },
        push(text) {
          const prevLen = pending.length;
          pending += text;
          for (let k = text.length - 1; k >= 0; k--) {
            if (!isInlineWs(text.charCodeAt(k))) {
              trailingWsStart = prevLen + k + 1;
              break;
            }
          }
          const extendsScannedWhitespace =
            scannedLimit === prevLen && prevLen - trailingWsStart >= 2 * SPACED_NUMBER_CHARS;
          if (extendsScannedWhitespace && pending.length <= MAX_UNBROKEN_CHARS) {
            scannedLimit = pending.length;
            return inspect("");
          }
          const settles = SEPARATOR_RE.test(text) || pending.length > MAX_UNBROKEN_CHARS;
          let length = 0;
          if (mode === "off") {
            length = pending.length;
          } else if (settles) {
            const minCut =
              scannedLimit > 0 ? Math.max(1, scannedLimit - SPACED_NUMBER_CHARS - 24) : 1;
            const res = settledLength(pending, minCut, trailingWsStart);
            length = res.length;
            if (length === 0 && res.limit === pending.length) {
              scannedLimit = Math.max(scannedLimit, res.limit);
            } else {
              scannedLimit = 0;
            }
          }
          const settled = pending.slice(0, length);
          pending = pending.slice(length);
          if (length > 0) {
            scannedLimit = 0;
            trailingWsStart = Math.max(0, trailingWsStart - length);
          }
          return inspect(settled);
        },
        end() {
          const rest = pending;
          pending = "";
          scannedLimit = 0;
          trailingWsStart = 0;
          return inspect(rest);
        },
      };
    },
  };
}
