import type { ApiKeySpendWindow, OrgMemberRole } from "@gateway/db";
import { BILLING_POLICY_RANGES, type SettlementCurrency } from "@gateway/kernel";
import type { SQL } from "bun";

export type AuthenticatedApiKey = {
  readonly id: string;
  readonly organizationId: string;
  readonly memberUserId: string | null;
  readonly memberRole?: OrgMemberRole | null | undefined;
  readonly memberSuspended: boolean;
  readonly memberUserDisabled?: boolean | undefined;
  readonly customerGroupId: string | null;
  readonly keyHash: string;
  readonly keyPrefix: string;
  readonly name: string;
  readonly allowedModels: readonly string[] | null;
  readonly allowedIpCidrs?: readonly string[] | undefined;
  readonly tags: readonly string[];
  readonly rpmLimit: number | null;
  readonly tpmLimit: bigint | null;
  readonly maxConcurrency: number | null;
  readonly spendLimitAtoms: bigint | null;
  readonly spendLimitWindow: ApiKeySpendWindow | null;
  readonly enabled: boolean;
  readonly expiresAtMs: number | null;
  readonly orgSettlementCurrency: SettlementCurrency;
  readonly orgMinBalanceAtoms: bigint;
  readonly orgMaxConcurrency: number;
  readonly orgRpmLimit?: number | null | undefined;
  readonly orgTpmLimit?: bigint | null | undefined;
  readonly orgAllowedIpCidrs?: readonly string[] | undefined;
  readonly orgDisabled: boolean;
  readonly orgHasPaid: boolean;
  readonly orgOverdraft: {
    readonly limitAtoms: bigint | null;
    readonly maturedTopupAtoms: bigint;
    readonly chargedBack: boolean;
  };
};

type ApiKeyRow = {
  id: string;
  organization_id: string;
  member_user_id?: string | null;
  member_role?: OrgMemberRole | null;
  member_suspended?: boolean | null;
  member_user_disabled?: boolean | null;
  customer_group_id?: string | null;
  key_hash: string;
  key_prefix: string;
  name: string;
  allowed_models: string[] | null;
  allowed_ip_cidrs?: string[] | null;
  tags?: string[] | null;
  rpm_limit: number | null;
  tpm_limit: string | null;
  max_concurrency: number | null;
  spend_limit_atoms: string | null;
  spend_limit_window: ApiKeySpendWindow | null;
  enabled: boolean;
  expires_at: string | null;
  settlement_currency: SettlementCurrency;
  min_balance_atoms: string;
  org_max_concurrency: number;
  org_rpm_limit?: number | null;
  org_tpm_limit?: string | null;
  org_allowed_ip_cidrs?: string[] | null;
  org_disabled: boolean;
  org_has_paid?: boolean;
  org_overdraft_limit_atoms: string | null;
  org_matured_topup_atoms?: string;
  org_charged_back?: boolean;
};

type OrgPaymentSummaryRow = {
  org_has_paid: boolean;
  org_matured_topup_atoms: string;
  org_charged_back: boolean;
};

type OrgPaymentSummary = {
  readonly orgHasPaid: boolean;
  readonly maturedTopupAtoms: bigint;
  readonly chargedBack: boolean;
};

type OrgPaymentCacheEntry = {
  readonly summary: OrgPaymentSummary;
  readonly expiresAtMs: number;
};

type CacheEntry = {
  readonly record: AuthenticatedApiKey;
  readonly expiresAtMs: number;
};

type RawCacheEntry = {
  readonly keyPepper: string;
  readonly keyHash: string;
  readonly record: AuthenticatedApiKey;
  readonly expiresAtMs: number;
};

export type RawApiKeyLookupResult = {
  readonly keyHash: string;
  readonly record: AuthenticatedApiKey;
};

export type ApiKeyCache = {
  get(keyHash: string): Promise<AuthenticatedApiKey | null>;
  getByRawKey?(rawKey: string, keyPepper: string): RawApiKeyLookupResult | undefined;
  rememberRawKey?(
    rawKey: string,
    keyPepper: string,
    keyHash: string,
    record: AuthenticatedApiKey,
  ): void;
  invalidate(keyHash: string): void;
  clear(): void;
};

export type ApiKeyCacheOptions = {
  readonly ttlMs?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly negativeTtlMs?: number | undefined;
  readonly maxNegativeEntries?: number | undefined;
  readonly topupHoldDays?: (() => number) | undefined;
};

async function loadApiKeyBaseRow(db: SQL, keyHash: string): Promise<ApiKeyRow | undefined> {
  const [row] = await db<ApiKeyRow[]>`
    SELECT
      k.id,
      k.organization_id,
      k.member_user_id,
      m.role AS member_role,
      COALESCE(m.suspended, false) AS member_suspended,
      COALESCE(u.disabled, false) AS member_user_disabled,
      o.customer_group_id,
      k.key_hash,
      k.key_prefix,
      k.name,
      k.allowed_models,
      k.allowed_ip_cidrs,
      k.tags,
      k.rpm_limit,
      k.tpm_limit::text,
      k.max_concurrency,
      k.spend_limit_atoms::text,
      k.spend_limit_window,
      k.enabled,
      to_char(k.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at,
      o.settlement_currency,
      o.min_balance_atoms::text,
      o.max_concurrency AS org_max_concurrency,
      o.rpm_limit AS org_rpm_limit,
      o.tpm_limit::text AS org_tpm_limit,
      o.allowed_ip_cidrs AS org_allowed_ip_cidrs,
      o.disabled AS org_disabled,
      o.overdraft_limit_atoms::text AS org_overdraft_limit_atoms
    FROM public.api_keys k
    JOIN public.organizations o ON o.id = k.organization_id
    LEFT JOIN public.org_members m
      ON m.organization_id = k.organization_id
      AND m.user_id = k.member_user_id
    LEFT JOIN public.users u
      ON u.id = k.member_user_id
    WHERE k.key_hash = ${keyHash}
  `;
  return row;
}

async function loadOrgPaymentSummary(
  db: SQL,
  organizationId: string,
  settlementCurrency: SettlementCurrency,
  topupHoldDays: number,
): Promise<OrgPaymentSummary> {
  const [row] = await db<OrgPaymentSummaryRow[]>`
    SELECT
      (
        EXISTS (
          SELECT 1 FROM public.payment_orders p
          WHERE p.organization_id = ${organizationId}::uuid
            AND p.kind = 'SUBSCRIPTION'
            AND p.status IN ('PAID', 'PARTIALLY_REFUNDED')
        )
        OR received.total_atoms > 0
      ) AS org_has_paid,
      received.matured_topup_atoms::text AS org_matured_topup_atoms,
      received.charged_back AS org_charged_back
    FROM (
      SELECT
        coalesce(sum(t.cash_delta_atoms - coalesce(p.refunded_credit_atoms, 0)) FILTER (
          WHERE t.kind <> 'CHARGEBACK' OR coalesce(t.reference_type, '') <> 'payment_refund'
        ), 0) AS total_atoms,
        coalesce(sum(t.cash_delta_atoms - coalesce(p.refunded_credit_atoms, 0)) FILTER (
          WHERE t.currency = ${settlementCurrency}
            AND (
              t.kind = 'REFUND'
              OR (t.kind = 'TOPUP' AND t.created_at <= now() - make_interval(days => ${topupHoldDays}::integer))
            )
        ), 0) AS matured_topup_atoms,
        coalesce(bool_or(t.kind = 'CHARGEBACK'), false) AS charged_back
      FROM public.wallet_transactions t
      LEFT JOIN public.payment_orders p
        ON t.kind = 'TOPUP' AND t.reference_type = 'payment_order'
        AND p.organization_id = t.organization_id AND p.kind = 'TOPUP' AND p.id::text = t.reference_id
      WHERE t.organization_id = ${organizationId}::uuid
        AND (t.kind <> 'REFUND' OR coalesce(t.reference_type, '') NOT IN ('payment_refund', 'payment_refund_revert'))
        AND t.kind IN ('TOPUP', 'ADMIN_ADJUST', 'REFUND', 'CHARGEBACK')
    ) received
  `;
  return {
    orgHasPaid: row?.org_has_paid === true,
    maturedTopupAtoms: row ? BigInt(row.org_matured_topup_atoms) : 0n,
    chargedBack: row?.org_charged_back === true,
  };
}

function mapApiKeyRow(row: ApiKeyRow, payment: OrgPaymentSummary): AuthenticatedApiKey {
  const expiresAtMs = row.expires_at ? Date.parse(row.expires_at) : null;
  return {
    id: row.id,
    organizationId: row.organization_id,
    memberUserId: row.member_user_id ?? null,
    memberRole: row.member_role ?? null,
    memberSuspended: row.member_suspended === true,
    memberUserDisabled: row.member_user_disabled === true,
    customerGroupId: row.customer_group_id ?? null,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    name: row.name,
    allowedModels: Array.isArray(row.allowed_models) ? row.allowed_models : null,
    allowedIpCidrs: Array.isArray(row.allowed_ip_cidrs)
      ? row.allowed_ip_cidrs.filter((item): item is string => typeof item === "string")
      : [],
    tags: Array.isArray(row.tags)
      ? row.tags.filter((item): item is string => typeof item === "string")
      : [],
    rpmLimit: row.rpm_limit,
    tpmLimit: row.tpm_limit !== null ? BigInt(row.tpm_limit) : null,
    maxConcurrency: row.max_concurrency,
    spendLimitAtoms: row.spend_limit_atoms !== null ? BigInt(row.spend_limit_atoms) : null,
    spendLimitWindow: row.spend_limit_window,
    enabled: row.enabled,
    expiresAtMs: expiresAtMs !== null && Number.isFinite(expiresAtMs) ? expiresAtMs : null,
    orgSettlementCurrency: row.settlement_currency,
    orgMinBalanceAtoms: BigInt(row.min_balance_atoms),
    orgMaxConcurrency: row.org_max_concurrency,
    orgRpmLimit: row.org_rpm_limit ?? null,
    orgTpmLimit:
      row.org_tpm_limit !== null && row.org_tpm_limit !== undefined
        ? BigInt(row.org_tpm_limit)
        : null,
    orgAllowedIpCidrs: Array.isArray(row.org_allowed_ip_cidrs)
      ? row.org_allowed_ip_cidrs.filter((item): item is string => typeof item === "string")
      : [],
    orgDisabled: row.org_disabled,
    orgHasPaid: payment.orgHasPaid,
    orgOverdraft: {
      limitAtoms:
        row.org_overdraft_limit_atoms === null ? null : BigInt(row.org_overdraft_limit_atoms),
      maturedTopupAtoms: payment.maturedTopupAtoms,
      chargedBack: payment.chargedBack,
    },
  };
}

export function createApiKeyCache(db: SQL, options: ApiKeyCacheOptions = {}): ApiKeyCache {
  const {
    ttlMs = 30_000,
    maxEntries = 10_000,
    negativeTtlMs = 5_000,
    maxNegativeEntries = 1_000,
    topupHoldDays = () => BILLING_POLICY_RANGES.overdraft_topup_hold_days.max,
  } = options;
  const entries = new Map<string, CacheEntry>();
  const rawEntries = new Map<string, RawCacheEntry>();
  const rawKeyByHash = new Map<string, string>();
  const negativeCache = new Map<string, number>();
  const inFlight = new Map<string, Promise<AuthenticatedApiKey | null>>();
  const orgPaymentCache = new Map<string, OrgPaymentCacheEntry>();
  const orgPaymentInFlight = new Map<string, Promise<OrgPaymentCacheEntry>>();
  const mruPromoteThreshold = Math.floor(maxEntries / 2);
  const effectiveTtlMs = () =>
    ttlMs >= 5_000 ? ttlMs - Math.floor(Math.random() * Math.floor(ttlMs * 0.2)) : ttlMs;

  function setOrgPayment(
    cacheKey: string,
    summary: OrgPaymentSummary,
    nowMs: number,
  ): OrgPaymentCacheEntry {
    if (orgPaymentCache.has(cacheKey)) {
      orgPaymentCache.delete(cacheKey);
    } else if (orgPaymentCache.size >= maxEntries) {
      const oldest = orgPaymentCache.keys().next().value;
      if (oldest !== undefined) orgPaymentCache.delete(oldest);
    }
    const entry: OrgPaymentCacheEntry = { summary, expiresAtMs: nowMs + effectiveTtlMs() };
    orgPaymentCache.set(cacheKey, entry);
    return entry;
  }

  async function getOrgPaymentSummary(
    organizationId: string,
    settlementCurrency: SettlementCurrency,
  ): Promise<OrgPaymentCacheEntry> {
    const holdDays = topupHoldDays();
    const cacheKey = `${organizationId}\0${settlementCurrency}\0${holdDays}`;
    const nowMs = Date.now();
    const cached = orgPaymentCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMs > nowMs) {
        if (orgPaymentCache.size >= mruPromoteThreshold) {
          orgPaymentCache.delete(cacheKey);
          orgPaymentCache.set(cacheKey, cached);
        }
        return cached;
      }
      orgPaymentCache.delete(cacheKey);
    }
    const pending = orgPaymentInFlight.get(cacheKey);
    if (pending) return pending;

    let flight: Promise<OrgPaymentCacheEntry> | undefined;
    flight = (async (): Promise<OrgPaymentCacheEntry> => {
      const summary = await loadOrgPaymentSummary(db, organizationId, settlementCurrency, holdDays);
      const loadedAtMs = Date.now();
      if (orgPaymentInFlight.get(cacheKey) === flight) {
        return setOrgPayment(cacheKey, summary, loadedAtMs);
      }
      return { summary, expiresAtMs: loadedAtMs + ttlMs };
    })();
    orgPaymentInFlight.set(cacheKey, flight);
    try {
      return await flight;
    } finally {
      if (orgPaymentInFlight.get(cacheKey) === flight) {
        orgPaymentInFlight.delete(cacheKey);
      }
    }
  }

  function deleteRawByHash(keyHash: string): void {
    const existingRaw = rawKeyByHash.get(keyHash);
    if (existingRaw !== undefined) {
      rawKeyByHash.delete(keyHash);
      rawEntries.delete(existingRaw);
    }
  }

  function setPositive(
    keyHash: string,
    record: AuthenticatedApiKey,
    completedAtMs: number,
    paymentExpiresAtMs?: number,
  ): void {
    negativeCache.delete(keyHash);
    if (entries.has(keyHash)) {
      entries.delete(keyHash);
    } else if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) {
        entries.delete(oldest);
        deleteRawByHash(oldest);
      }
    }
    const defaultExpiry = completedAtMs + effectiveTtlMs();
    const expiresAtMs =
      paymentExpiresAtMs === undefined
        ? defaultExpiry
        : Math.min(defaultExpiry, paymentExpiresAtMs);
    entries.set(keyHash, { record, expiresAtMs });
  }

  function setNegative(keyHash: string, nowMs: number): void {
    entries.delete(keyHash);
    deleteRawByHash(keyHash);
    if (negativeCache.has(keyHash)) {
      negativeCache.delete(keyHash);
    } else if (negativeCache.size >= maxNegativeEntries) {
      const oldest = negativeCache.keys().next().value;
      if (oldest !== undefined) negativeCache.delete(oldest);
    }
    negativeCache.set(keyHash, nowMs + negativeTtlMs);
  }

  function setRaw(
    rawKey: string,
    keyPepper: string,
    keyHash: string,
    record: AuthenticatedApiKey,
    expiresAtMs: number,
  ): void {
    const prevRawForHash = rawKeyByHash.get(keyHash);
    if (prevRawForHash !== undefined && prevRawForHash !== rawKey) {
      rawEntries.delete(prevRawForHash);
    }
    if (rawEntries.has(rawKey)) {
      rawEntries.delete(rawKey);
    } else if (rawEntries.size >= maxEntries) {
      const oldestRaw = rawEntries.keys().next().value;
      if (oldestRaw !== undefined) {
        const oldestEntry = rawEntries.get(oldestRaw);
        rawEntries.delete(oldestRaw);
        if (oldestEntry && rawKeyByHash.get(oldestEntry.keyHash) === oldestRaw) {
          rawKeyByHash.delete(oldestEntry.keyHash);
        }
      }
    }
    rawEntries.set(rawKey, { keyPepper, keyHash, record, expiresAtMs });
    rawKeyByHash.set(keyHash, rawKey);
  }

  return {
    getByRawKey(rawKey: string, keyPepper: string): RawApiKeyLookupResult | undefined {
      const cached = rawEntries.get(rawKey);
      if (!cached) return undefined;
      const nowMs = Date.now();
      if (cached.expiresAtMs <= nowMs) {
        rawEntries.delete(rawKey);
        if (rawKeyByHash.get(cached.keyHash) === rawKey) {
          rawKeyByHash.delete(cached.keyHash);
        }
        return undefined;
      }
      if (cached.keyPepper !== keyPepper) return undefined;
      if (rawEntries.size >= mruPromoteThreshold) {
        rawEntries.delete(rawKey);
        rawEntries.set(rawKey, cached);
      }
      return { keyHash: cached.keyHash, record: cached.record };
    },

    rememberRawKey(
      rawKey: string,
      keyPepper: string,
      keyHash: string,
      record: AuthenticatedApiKey,
    ): void {
      const existing = entries.get(keyHash);
      if (!existing || existing.record !== record || existing.expiresAtMs <= Date.now()) return;
      setRaw(rawKey, keyPepper, keyHash, record, existing.expiresAtMs);
    },

    async get(keyHash: string): Promise<AuthenticatedApiKey | null> {
      const nowMs = Date.now();
      const cached = entries.get(keyHash);
      if (cached) {
        if (cached.expiresAtMs > nowMs) {
          if (entries.size >= mruPromoteThreshold) {
            entries.delete(keyHash);
            entries.set(keyHash, cached);
          }
          return cached.record;
        }
        entries.delete(keyHash);
        deleteRawByHash(keyHash);
      }
      const negExp = negativeCache.get(keyHash);
      if (negExp !== undefined) {
        if (negExp > nowMs) return null;
        negativeCache.delete(keyHash);
      }
      const pending = inFlight.get(keyHash);
      if (pending) return pending;

      let flight: Promise<AuthenticatedApiKey | null> | undefined;
      flight = (async (): Promise<AuthenticatedApiKey | null> => {
        const row = await loadApiKeyBaseRow(db, keyHash);
        const completedAtMs = Date.now();
        if (!row) {
          if (inFlight.get(keyHash) === flight) {
            setNegative(keyHash, completedAtMs);
          }
          return null;
        }
        const paymentEntry: OrgPaymentCacheEntry | null =
          row.org_matured_topup_atoms !== undefined
            ? null
            : await getOrgPaymentSummary(row.organization_id, row.settlement_currency);
        const payment: OrgPaymentSummary = paymentEntry
          ? paymentEntry.summary
          : {
              orgHasPaid: row.org_has_paid === true,
              maturedTopupAtoms: BigInt(row.org_matured_topup_atoms!),
              chargedBack: row.org_charged_back === true,
            };
        const record = mapApiKeyRow(row, payment);
        if (inFlight.get(keyHash) === flight) {
          setPositive(keyHash, record, Date.now(), paymentEntry?.expiresAtMs);
        }
        return record;
      })();

      inFlight.set(keyHash, flight);
      try {
        return await flight;
      } finally {
        if (inFlight.get(keyHash) === flight) {
          inFlight.delete(keyHash);
        }
      }
    },

    invalidate(keyHash: string): void {
      const existing = entries.get(keyHash);
      const rawKey = rawKeyByHash.get(keyHash);
      const orgId =
        existing?.record.organizationId ??
        (rawKey !== undefined ? rawEntries.get(rawKey)?.record.organizationId : undefined);
      entries.delete(keyHash);
      deleteRawByHash(keyHash);
      negativeCache.delete(keyHash);
      inFlight.delete(keyHash);
      if (orgId !== undefined) {
        const prefix = `${orgId}\0`;
        for (const cacheKey of orgPaymentCache.keys()) {
          if (cacheKey.startsWith(prefix)) orgPaymentCache.delete(cacheKey);
        }
        for (const cacheKey of orgPaymentInFlight.keys()) {
          if (cacheKey.startsWith(prefix)) orgPaymentInFlight.delete(cacheKey);
        }
      }
    },

    clear(): void {
      entries.clear();
      rawEntries.clear();
      rawKeyByHash.clear();
      negativeCache.clear();
      inFlight.clear();
      orgPaymentCache.clear();
      orgPaymentInFlight.clear();
    },
  };
}
