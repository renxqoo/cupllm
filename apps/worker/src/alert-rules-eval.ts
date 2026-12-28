import { parseRollupWatermark } from "@gateway/billing";
import { fastUuidV7, type AlertRuleKind } from "@gateway/db";
import type { SQL } from "bun";

type CandidateRuleRow = {
  id: string;
  organization_id: string;
  kind: AlertRuleKind;
  threshold_atoms: string;
  webhook_url: string | null;
  notify_email: string | null;
  cooldown_seconds: number;
  currency: string;
};

type LiveBalanceRow = {
  cash_atoms: string;
  frozen_debt: boolean;
  grant_atoms: string;
  sub_atoms: string;
};

const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

function formatAlertSubject(kind: AlertRuleKind, orgId: string): string {
  return `[Super Token Gateway] ${kind} alert for organization ${orgId}`;
}

async function evaluateRuleMetric(
  db: SQL,
  rule: CandidateRuleRow,
  nowMs: number,
  nowIso: string,
): Promise<{ triggered: boolean; currentValue: string; event: string }> {
  const threshold = BigInt(rule.threshold_atoms);
  if (rule.kind === "LOW_BALANCE") {
    const [bal] = await db<LiveBalanceRow[]>`
      SELECT
        w.cash_atoms::text,
        w.frozen_debt,
        coalesce((
          SELECT sum(wg.remaining_atoms)::bigint
          FROM public.wallet_grants wg
          WHERE wg.organization_id = w.organization_id
            AND wg.remaining_atoms > 0
            AND (wg.expires_at IS NULL OR wg.expires_at > ${nowIso}::timestamptz)
        ), 0)::text AS grant_atoms,
        coalesce((
          SELECT sum(sub.remaining_atoms)::bigint
          FROM public.subscriptions sub
          WHERE sub.organization_id = w.organization_id
            AND sub.status = 'ACTIVE'
            AND sub.remaining_atoms > 0
            AND sub.period_end > ${nowIso}::timestamptz
        ), 0)::text AS sub_atoms
      FROM public.wallets w
      WHERE w.organization_id = ${rule.organization_id}::uuid
    `;
    if (!bal) return { triggered: false, currentValue: "0", event: "alert.low_balance" };
    const cash = BigInt(bal.cash_atoms);
    const grants = BigInt(bal.grant_atoms);
    const subs = BigInt(bal.sub_atoms);
    const avail = bal.frozen_debt || cash < 0n ? 0n : cash + grants + subs;
    return {
      triggered: avail <= threshold,
      currentValue: avail.toString(),
      event: "alert.low_balance",
    };
  }

  if (rule.kind === "DAILY_SPEND") {
    const todayDay = nowIso.slice(0, 10);
    const todayStartIso = `${todayDay}T00:00:00.000Z`;
    const spentStr = await db.begin("isolation level repeatable read read only", async (tx) => {
      const [wmRow] = await tx<{ value: unknown }[]>`
        SELECT value
        FROM public.platform_settings
        WHERE key = 'usage_rollup_watermark'
      `;
      const wm = parseRollupWatermark(wmRow?.value);
      const wmXid = BigInt(wm.last_commit_xid);
      const loStr = (wm.last_id === MAX_UUID ? wmXid + 1n : wmXid).toString();
      const [row] = await tx<{ spent: string }[]>`
        SELECT (
          coalesce((
            SELECT sum(r.customer_cost_atoms - r.refunded_atoms)
            FROM public.usage_daily_rollups r
            WHERE r.organization_id = ${rule.organization_id}::uuid
              AND r.day = ${todayDay}::date
          ), 0)
          + coalesce((
            SELECT sum(uc.customer_cost_atoms)
            FROM public.usage_charges uc
            WHERE uc.organization_id = ${rule.organization_id}::uuid
              AND uc.created_at >= ${todayStartIso}::timestamptz
              AND uc.created_at <= ${nowIso}::timestamptz
              AND public.xid8_to_int8(uc.commit_xid) >= ${loStr}::bigint
              AND (
                public.xid8_to_int8(uc.commit_xid) > ${wm.last_commit_xid}::bigint
                OR uc.id > ${wm.last_id}::uuid
              )
          ), 0)
        )::text AS spent
      `;
      return row?.spent ?? "0";
    });
    const rawSpent = BigInt(spentStr);
    const spent = rawSpent < 0n ? 0n : rawSpent;
    return {
      triggered: spent >= threshold,
      currentValue: spent.toString(),
      event: "alert.daily_spend",
    };
  }

  const windowStartIso = new Date(nowMs - 15 * 60_000).toISOString();
  const [errRow] = await db<{ total_count: string; error_count: string }[]>`
    WITH combined AS (
      SELECT l.request_id, (l.http_status >= 500) AS is_err
      FROM public.inference_request_logs l
      WHERE l.organization_id = ${rule.organization_id}::uuid
        AND l.started_at >= ${windowStartIso}::timestamptz
        AND l.started_at <= ${nowIso}::timestamptz
      UNION ALL
      SELECT uc.request_id, (uc.status = 'ERROR') AS is_err
      FROM public.usage_charges uc
      WHERE uc.organization_id = ${rule.organization_id}::uuid
        AND uc.created_at >= ${windowStartIso}::timestamptz
        AND uc.created_at <= ${nowIso}::timestamptz
        AND NOT EXISTS (
          SELECT 1
          FROM public.inference_request_logs l2
          WHERE l2.request_id = uc.request_id
            AND l2.started_at >= ${windowStartIso}::timestamptz
            AND l2.started_at <= ${nowIso}::timestamptz
        )
    )
    SELECT
      count(*)::text AS total_count,
      count(*) FILTER (WHERE is_err)::text AS error_count
    FROM combined
  `;
  const totalCount = Number(errRow?.total_count ?? "0");
  const errorCount = Number(errRow?.error_count ?? "0");
  if (totalCount < 10) {
    return { triggered: false, currentValue: "0", event: "alert.error_rate" };
  }
  const rateBps = Math.floor((errorCount * 10_000) / totalCount);
  return {
    triggered: BigInt(rateBps) >= threshold,
    currentValue: String(rateBps),
    event: "alert.error_rate",
  };
}

export async function evaluateAlertRules(
  db: SQL,
  nowMs: number,
  nowIso: string,
): Promise<{ readonly rulesEvaluated: number; readonly rulesTriggered: number }> {
  const rules = await db<CandidateRuleRow[]>`
    SELECT
      r.id,
      r.organization_id,
      r.kind,
      r.threshold_atoms::text,
      r.webhook_url,
      r.notify_email,
      r.cooldown_seconds,
      o.settlement_currency AS currency
    FROM public.alert_rules r
    JOIN public.organizations o ON o.id = r.organization_id
    WHERE r.enabled = true
      AND o.disabled = false
      AND (
        r.last_triggered_at IS NULL
        OR r.last_triggered_at + make_interval(secs => r.cooldown_seconds) <= ${nowIso}::timestamptz
      )
    ORDER BY r.id ASC
  `;

  let rulesTriggered = 0;
  for (const rule of rules) {
    const evalResult = await evaluateRuleMetric(db, rule, nowMs, nowIso);
    if (!evalResult.triggered) continue;

    const payload: Record<string, unknown> = {
      event: evalResult.event,
      rule_id: rule.id,
      organization_id: rule.organization_id,
      kind: rule.kind,
      currency: rule.currency,
      current_value: evalResult.currentValue,
      threshold_atoms: rule.threshold_atoms,
      triggered_at: nowIso,
    };

    const recorded = await db.begin("isolation level read committed", async (tx) => {
      const claimed = await tx<{ id: string }[]>`
        UPDATE public.alert_rules
        SET last_triggered_at = ${nowIso}::timestamptz, updated_at = now()
        WHERE id = ${rule.id}::uuid
          AND enabled = true
          AND (
            last_triggered_at IS NULL
            OR last_triggered_at + make_interval(secs => cooldown_seconds) <= ${nowIso}::timestamptz
          )
        RETURNING id
      `;
      if (claimed.length === 0) return false;

      if (rule.webhook_url) {
        const deliveryId = fastUuidV7();
        await tx`
          INSERT INTO public.alert_deliveries (
            id, rule_id, organization_id, channel, status, payload, attempts, next_attempt_at
          )
          VALUES (
            ${deliveryId}::uuid,
            ${rule.id}::uuid,
            ${rule.organization_id}::uuid,
            'WEBHOOK',
            'PENDING',
            ${tx.json(payload)},
            0,
            ${nowIso}::timestamptz
          )
        `;
      }

      if (rule.notify_email) {
        const emailDeliveryId = fastUuidV7();
        await tx`
          INSERT INTO public.alert_deliveries (
            id, rule_id, organization_id, channel, status, payload, attempts, next_attempt_at
          )
          VALUES (
            ${emailDeliveryId}::uuid,
            ${rule.id}::uuid,
            ${rule.organization_id}::uuid,
            'EMAIL',
            'PENDING',
            ${tx.json(payload)},
            0,
            ${nowIso}::timestamptz
          )
        `;
        const mailId = fastUuidV7();
        await tx`
          INSERT INTO public.mail_jobs (
            id, recipient_email, template, subject, payload, status, attempts, next_attempt_at
          )
          VALUES (
            ${mailId}::uuid,
            ${rule.notify_email.toLowerCase()},
            'ALERT',
            ${formatAlertSubject(rule.kind, rule.organization_id)},
            ${tx.json({ ...payload, alert_delivery_id: emailDeliveryId })},
            'PENDING',
            0,
            ${nowIso}::timestamptz
          )
        `;
      }
      return true;
    });
    if (recorded) rulesTriggered += 1;
  }

  return { rulesEvaluated: rules.length, rulesTriggered };
}
