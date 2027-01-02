\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  role_name TEXT;
BEGIN
  IF to_regclass('public.schema_migrations') IS NULL
     OR to_regclass('public.usage_charges') IS NULL THEN
    RAISE EXCEPTION 'Apply v6 baseline migration before applying roles.sql';
  END IF;

  FOREACH role_name IN ARRAY ARRAY['stg_gateway', 'stg_worker', 'stg_console'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', role_name);
    ELSIF EXISTS (
      SELECT 1 FROM pg_roles WHERE rolname = role_name AND
        (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
    ) OR EXISTS (SELECT 1 FROM pg_auth_members WHERE member = to_regrole(role_name)::oid) THEN
      RAISE EXCEPTION 'unsafe preexisting capability role %', role_name;
    END IF;
  END LOOP;

  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stg_gateway, stg_worker, stg_console', current_database());
END;
$$;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stg_gateway, stg_worker, stg_console;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, stg_gateway, stg_worker, stg_console;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, stg_gateway, stg_worker, stg_console;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, stg_gateway, stg_worker, stg_console;

GRANT SELECT ON public.schema_migrations TO stg_gateway, stg_worker, stg_console;
GRANT EXECUTE ON FUNCTION public.xid8_to_int8(xid8) TO stg_gateway, stg_worker, stg_console;
GRANT EXECUTE ON FUNCTION public.checked_settlement_atoms(text, bigint) TO stg_gateway, stg_worker;
GRANT EXECUTE ON FUNCTION public.settle_simple_cash_batch(
  integer,
  uuid[], uuid[], text[], uuid[], uuid[], uuid[], uuid[], uuid[], text[],
  bigint[], bigint[], text[], bigint[], bigint[], integer[], text[], text[], integer[], integer[],
  uuid[], text[], bigint[], uuid[], text[], integer[], text[],
  uuid[], text[], text[], bigint[]
) TO stg_gateway, stg_worker;

GRANT SELECT ON
  public.api_key_spend_buckets,
  public.api_keys,
  public.api_service_channels,
  public.api_service_endpoints,
  public.api_services,
  public.async_tasks,
  public.channel_health_events,
  public.channel_keys,
  public.channel_runtime_overrides,
  public.channels,
  public.currencies,
  public.enterprise_member_allocations,
  public.fx_rate_versions,
  public.model_routes,
  public.models,
  public.org_members,
  public.org_pricing_overrides,
  public.org_routing_preferences,
  public.organizations,
  public.platform_settings,
  public.price_versions,
  public.pricing_modifiers,
  public.pricing_snapshots,
  public.rate_limit_overrides,
  public.subscriptions,
  public.usage_charges,
  public.users,
  public.wallet_grants,
  public.wallet_transactions,
  public.wallets
  TO stg_gateway;
GRANT SELECT (id, organization_id, kind, status, refunded_credit_atoms) ON public.payment_orders TO stg_gateway;
GRANT UPDATE (last_used_at) ON public.api_keys TO stg_gateway;
GRANT UPDATE (cooldown_until, consecutive_failures, last_error_code) ON public.channel_keys TO stg_gateway;
GRANT UPDATE (cash_atoms, balance_version, updated_at) ON public.wallets TO stg_gateway;
GRANT INSERT, UPDATE (remaining_atoms) ON public.wallet_grants TO stg_gateway;
GRANT UPDATE (remaining_atoms, updated_at) ON public.subscriptions TO stg_gateway;
GRANT UPDATE (spent_atoms, allocation_version) ON public.enterprise_member_allocations TO stg_gateway;
GRANT INSERT ON public.admin_audit_logs, public.inference_request_logs TO stg_gateway;
GRANT SELECT (request_id, started_at) ON public.inference_request_logs TO stg_gateway;
GRANT INSERT, UPDATE (cache_write_5m_tokens, cache_write_1h_tokens, cache_write_12h_tokens, refunded_atoms, subsidy_atoms, supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms)
  ON public.usage_charges TO stg_gateway;
GRANT INSERT, UPDATE (
  balance_version, batch_count, batch_request_ids, cash_delta_atoms,
  grant_breakdown, grant_delta_atoms, sub_delta_atoms
) ON public.wallet_transactions TO stg_gateway;
GRANT INSERT, UPDATE (spent_atoms, spend_version, updated_at) ON public.api_key_spend_buckets TO stg_gateway;
GRANT INSERT, UPDATE (snapshot) ON public.pricing_snapshots TO stg_gateway;
GRANT SELECT, INSERT, UPDATE (cache_write_5m_tokens, cache_write_1h_tokens, cache_write_12h_tokens, refunded_atoms, subsidy_atoms, supplier_cost_usd_atoms)
  ON public.usage_daily_rollups TO stg_gateway;
GRANT INSERT, UPDATE (
  charge_id, completed_at, failure_category, refund_eligibility, refund_tx_id,
  result_json, status, updated_at, upstream_billed, user_cancelled
) ON public.async_tasks TO stg_gateway;
GRANT SELECT, INSERT, DELETE, UPDATE (expires_at, payload, status, heartbeat_at)
  ON public.stored_responses TO stg_gateway;
GRANT SELECT, INSERT ON public.stored_response_events TO stg_gateway;
GRANT SELECT, INSERT, DELETE, UPDATE (metadata, bytes) ON public.conversations TO stg_gateway;
GRANT SELECT, INSERT, DELETE ON public.conversation_items, public.provider_files TO stg_gateway;
GRANT SELECT, INSERT, UPDATE ON public.system_events TO stg_gateway;
GRANT SELECT (request_id, organization_id) ON public.pending_settlements TO stg_console;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pending_settlements TO stg_gateway, stg_worker;
GRANT SELECT, INSERT ON public.system_event_receipts TO stg_gateway, stg_console, stg_worker;
GRANT DELETE ON public.system_event_receipts TO stg_worker;

GRANT SELECT ON
  public.alert_deliveries,
  public.alert_rules,
  public.api_key_spend_buckets,
  public.api_keys,
  public.async_tasks,
  public.channel_health_events,
  public.channel_keys,
  public.channel_runtime_overrides,
  public.channels,
  public.currencies,
  public.enterprise_member_allocations,
  public.fx_rate_versions,
  public.inference_request_logs,
  public.mail_jobs,
  public.models,
  public.org_members,
  public.org_pricing_overrides,
  public.organizations,
  public.payment_orders,
  public.plans,
  public.platform_settings,
  public.price_versions,
  public.pricing_modifiers,
  public.referral_rewards,
  public.subscriptions,
  public.usage_charges,
  public.usage_charges_archived_months,
  public.usage_daily_rollups,
  public.usage_monitor_findings,
  public.wallet_grants,
  public.wallet_transactions,
  public.wallets
  TO stg_worker;
GRANT INSERT ON
  public.admin_audit_logs,
  public.price_versions,
  public.usage_monitor_findings
  TO stg_worker;
GRANT INSERT, UPDATE (value, updated_at) ON public.platform_settings TO stg_worker;
GRANT SELECT, INSERT, UPDATE (snapshot) ON public.pricing_snapshots TO stg_worker;
GRANT UPDATE (id) ON public.models TO stg_worker;
GRANT UPDATE (enabled, auto_disabled_reason, upstream_balance_snapshot) ON public.channels TO stg_worker;
GRANT UPDATE (cooldown_until, consecutive_failures, last_error_code) ON public.channel_keys TO stg_worker;
GRANT INSERT, DELETE ON public.channel_health_events TO stg_worker;
GRANT DELETE ON public.channel_runtime_overrides TO stg_worker;
GRANT INSERT, UPDATE (status, allowance_atoms, remaining_atoms, period_start, period_end, plan_id, next_allowance_reset_at, updated_at)
  ON public.subscriptions TO stg_worker;
GRANT UPDATE (cash_atoms, balance_version, updated_at) ON public.wallets TO stg_worker;
GRANT INSERT, UPDATE (remaining_atoms, expired_at) ON public.wallet_grants TO stg_worker;
GRANT UPDATE (spent_atoms, allocation_version) ON public.enterprise_member_allocations TO stg_worker;
GRANT INSERT, UPDATE (cache_write_5m_tokens, cache_write_1h_tokens, cache_write_12h_tokens, refunded_atoms, subsidy_atoms, supplier_currency, supplier_cost_atoms, supplier_cost_usd_atoms)
  ON public.usage_charges TO stg_worker;
GRANT INSERT, UPDATE (
  balance_version, batch_count, batch_request_ids, cash_delta_atoms,
  grant_breakdown, grant_delta_atoms, sub_delta_atoms
) ON public.wallet_transactions TO stg_worker;
GRANT INSERT, UPDATE (spent_atoms, spend_version, updated_at) ON public.api_key_spend_buckets TO stg_worker;
GRANT UPDATE (
  completed_at, failure_category, refund_eligibility, refund_tx_id,
  result_json, status, updated_at, upstream_billed
) ON public.async_tasks TO stg_worker;
GRANT UPDATE (last_triggered_at, updated_at) ON public.alert_rules TO stg_worker;
GRANT INSERT, UPDATE (attempts, delivered_at, last_error, last_http_status, next_attempt_at, status)
  ON public.alert_deliveries TO stg_worker;
GRANT INSERT, UPDATE (attempts, last_error, next_attempt_at, payload, sent_at, status)
  ON public.mail_jobs TO stg_worker;
GRANT INSERT, UPDATE ON public.usage_daily_rollups TO stg_worker;
GRANT SELECT, UPDATE (expires_at), DELETE ON public.stored_responses TO stg_worker;
GRANT SELECT, DELETE ON public.stored_response_events TO stg_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.system_events TO stg_worker;
GRANT EXECUTE ON FUNCTION
  public.prepare_usage_charges_month(date),
  public.prepare_inference_request_logs_month(date),
  public.drop_expired_inference_request_logs_partitions(integer)
  TO stg_worker;

GRANT SELECT, UPDATE (spent_atoms, spend_version, updated_at) ON public.api_key_spend_buckets TO stg_console;
GRANT SELECT ON
  public.inference_request_logs,
  public.pricing_snapshots,
  public.usage_charges_archived_months
  TO stg_console;
GRANT SELECT, INSERT ON
  public.admin_audit_logs,
  public.alert_deliveries,
  public.channel_health_events,
  public.payment_refund_receipts,
  public.redeem_code_claims,
  public.wallet_transactions
  TO stg_console;
GRANT SELECT, INSERT, DELETE ON public.sessions TO stg_console;
GRANT SELECT, INSERT, UPDATE ON
  public.api_keys,
  public.enterprise_member_allocations,
  public.fx_rate_versions,
  public.invoices,
  public.mail_jobs,
  public.org_billing_profiles,
  public.org_routing_preferences,
  public.organizations,
  public.payment_orders,
  public.payment_refunds,
  public.plans,
  public.price_versions,
  public.redeem_codes,
  public.referral_rewards,
  public.subscriptions,
  public.system_events,
  public.usage_daily_rollups,
  public.users,
  public.wallet_grants,
  public.wallets
  TO stg_console;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.alert_rules,
  public.api_service_channels,
  public.api_service_endpoints,
  public.api_services,
  public.auth_fallback_states,
  public.channel_keys,
  public.channel_runtime_overrides,
  public.channels,
  public.currencies,
  public.enterprise_applications,
  public.model_routes,
  public.models,
  public.oauth_accounts,
  public.org_invitations,
  public.org_members,
  public.org_pricing_overrides,
  public.platform_settings,
  public.pricing_modifiers,
  public.rate_limit_overrides
  TO stg_console;
GRANT SELECT, UPDATE (
  completed_at, failure_category, refund_eligibility, refund_tx_id,
  status, updated_at, upstream_billed, user_cancelled
) ON public.async_tasks TO stg_console;
GRANT SELECT, INSERT, UPDATE (resolved_at, resolved_by_user_id, status) ON public.usage_monitor_findings TO stg_console;
GRANT SELECT, UPDATE (refunded_atoms) ON public.usage_charges TO stg_console;

COMMIT;
