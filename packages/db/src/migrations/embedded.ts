import m0001 from "./0001_v6_baseline.sql" with { type: "text" };
import m0002 from "./0002_v6_business_parity.sql" with { type: "text" };
import m0003 from "./0003_v6_api_key_revocation.sql" with { type: "text" };
import m0004 from "./0004_v6_perf_10x.sql" with { type: "text" };
import m0005 from "./0005_v6_brin_and_autovacuum.sql" with { type: "text" };
import m0006 from "./0006_v6_risk_control.sql" with { type: "text" };
import m0007 from "./0007_v6_customer_domain_and_enterprise_onboarding.sql" with { type: "text" };
import m0008 from "./0008_v6_field_trial_hardening.sql" with { type: "text" };
import m0009 from "./0009_v6_price_version_lifecycle.sql" with { type: "text" };
import m0010 from "./0010_v6_deep_review_hardening.sql" with { type: "text" };
import m0011 from "./0011_v6_integrity_and_pricing_hardening.sql" with { type: "text" };
import m0012 from "./0012_v6_stored_responses.sql" with { type: "text" };
import m0013 from "./0013_v6_conversations_and_background.sql" with { type: "text" };
import m0014 from "./0014_v6_api_services.sql" with { type: "text" };
import m0015 from "./0015_v6_charge_spend_window.sql" with { type: "text" };
import m0016 from "./0016_v6_auth_fallback_state.sql" with { type: "text" };
import m0017 from "./0017_v6_paid_organizations.sql" with { type: "text" };
import m0018 from "./0018_v6_operational_visibility.sql" with { type: "text" };
import m0019 from "./0019_v6_delivery_receipts.sql" with { type: "text" };
import m0020 from "./0020_v6_settlement_recovery.sql" with { type: "text" };
import m0021 from "./0021_v6_compact_settlements.sql" with { type: "text" };
import m0022 from "./0022_v6_refund_receipts.sql" with { type: "text" };
import m0023 from "./0023_v6_cache_writes.sql" with { type: "text" };
import m0024 from "./0024_v6_settlement_hot_path.sql" with { type: "text" };
import m0025 from "./0025_v6_settlement_atom_bounds.sql" with { type: "text" };

export const EMBEDDED_MIGRATION_SOURCES: Readonly<Record<string, string>> = {
  "./migrations/0001_v6_baseline.sql": m0001,
  "./migrations/0002_v6_business_parity.sql": m0002,
  "./migrations/0003_v6_api_key_revocation.sql": m0003,
  "./migrations/0004_v6_perf_10x.sql": m0004,
  "./migrations/0005_v6_brin_and_autovacuum.sql": m0005,
  "./migrations/0006_v6_risk_control.sql": m0006,
  "./migrations/0007_v6_customer_domain_and_enterprise_onboarding.sql": m0007,
  "./migrations/0008_v6_field_trial_hardening.sql": m0008,
  "./migrations/0009_v6_price_version_lifecycle.sql": m0009,
  "./migrations/0010_v6_deep_review_hardening.sql": m0010,
  "./migrations/0011_v6_integrity_and_pricing_hardening.sql": m0011,
  "./migrations/0012_v6_stored_responses.sql": m0012,
  "./migrations/0013_v6_conversations_and_background.sql": m0013,
  "./migrations/0014_v6_api_services.sql": m0014,
  "./migrations/0015_v6_charge_spend_window.sql": m0015,
  "./migrations/0016_v6_auth_fallback_state.sql": m0016,
  "./migrations/0017_v6_paid_organizations.sql": m0017,
  "./migrations/0018_v6_operational_visibility.sql": m0018,
  "./migrations/0019_v6_delivery_receipts.sql": m0019,
  "./migrations/0020_v6_settlement_recovery.sql": m0020,
  "./migrations/0021_v6_compact_settlements.sql": m0021,
  "./migrations/0022_v6_refund_receipts.sql": m0022,
  "./migrations/0023_v6_cache_writes.sql": m0023,
  "./migrations/0024_v6_settlement_hot_path.sql": m0024,
  "./migrations/0025_v6_settlement_atom_bounds.sql": m0025,
};
