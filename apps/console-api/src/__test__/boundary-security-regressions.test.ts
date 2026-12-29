import { describe, expect, test } from "bun:test";
import { hashSessionToken } from "../security.ts";
import {
  TEST_ADMIN_ORIGIN,
  TEST_CLIENT_ORIGIN,
  TEST_KEY_PEPPER,
  createMockSql,
  createTestConsoleApps,
} from "./mock-sql.ts";

const USER_1 = "01960000-0000-7000-8000-000000000101";
const ORG_1 = "01960000-0000-7000-8000-000000000201";
const ORDER_1 = "01960000-0000-7000-8000-000000000301";
const MAIL_1 = "01960000-0000-7000-8000-000000000401";

function sessionRow(overrides?: Record<string, unknown>) {
  return {
    session_id: "01960000-0000-7000-8000-000000000501",
    audience: "client",
    expires_at: "2099-01-01T00:00:00.000Z",
    user_id: USER_1,
    email: "user@example.com",
    email_verified: true,
    name: "User",
    avatar_url: null,
    role: "USER",
    disabled: false,
    ...overrides,
  };
}

describe("console-api boundary and exception security regressions", () => {
  test("symptom EB-02 and EB-13(4): password-reset/confirm on unverified account sanitizes attacker persistence, revokes API keys, and marks superseded mail_jobs FAILED", async () => {
    const rawToken = "p".repeat(32);
    const tokenHash = hashSessionToken(rawToken, TEST_KEY_PEPPER);
    const queries: { sql: string; vals: readonly unknown[] }[] = [];

    const db = createMockSql((sql, vals) => {
      queries.push({ sql, vals });
      if (sql.includes("FROM public.mail_jobs") && sql.includes("token_hash")) {
        if (vals[0] === tokenHash) {
          return [
            {
              id: MAIL_1,
              template: "PASSWORD_RESET",
              recipient_email: "victim@example.com",
              payload: {
                user_id: USER_1,
                expires_at: "2099-01-01T00:00:00.000Z",
                used_at: null,
              },
            },
          ];
        }
        return [];
      }
      if (sql.startsWith("SELECT id, disabled") && sql.includes("FROM public.users")) {
        return [{ id: USER_1, disabled: false, email_verified: false }];
      }
      if (sql.startsWith("UPDATE public.api_keys")) {
        return [{ key_hash: "attacker-key-hash-1" }];
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    try {
      const res = await apps.clientApp.fetch(
        new Request("http://localhost/api/v1/auth/password-reset/confirm", {
          method: "POST",
          headers: { origin: TEST_CLIENT_ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ token: rawToken, new_password: "VictimStrongPassword123!" }),
        }),
        { peerIp: "198.51.100.81" },
      );
      expect(res.status).toBe(200);

      expect(queries.some((q) => q.sql.includes("UPDATE public.api_keys"))).toBe(true);
      expect(queries.some((q) => q.sql.includes("DELETE FROM public.alert_rules"))).toBe(true);
      expect(queries.some((q) => q.sql.includes("UPDATE public.org_routing_preferences"))).toBe(
        true,
      );
      expect(queries.some((q) => q.sql.includes("UPDATE public.org_billing_profiles"))).toBe(true);
      expect(
        queries.some(
          (q) =>
            q.sql.includes("allowed_ip_cidrs = '{}'::text[]") &&
            q.sql.includes("enforce_ip_allowlist_on_console = false"),
        ),
      ).toBe(true);
      expect(
        queries.some(
          (q) =>
            q.sql.includes("UPDATE public.mail_jobs") &&
            q.sql.includes("status = CASE WHEN status = 'PENDING' THEN 'FAILED' ELSE status END"),
        ),
      ).toBe(true);
      expect(await apps.deps.quotaGuard.isKeyRevoked("attacker-key-hash-1")).toBe(true);
    } finally {
      await apps.close();
    }
  });

  test("symptom BV-18: checkout topup rejects foreign-origin return_url and cancel_url with 400 invalid_redirect_url", async () => {
    const db = createMockSql((sql) => {
      if (sql.includes("FROM public.sessions s")) return [sessionRow()];
      if (sql.includes("FROM public.org_members")) {
        return [
          {
            role: "OWNER",
            suspended: false,
            allowed_ip_cidrs: [],
            enforce_ip_allowlist_on_console: false,
          },
        ];
      }
      return [];
    });
    const apps = createTestConsoleApps(db);
    try {
      const evilReturn = await apps.clientApp.fetch(
        new Request(`http://localhost/api/v1/orgs/${ORG_1}/orders/topup`, {
          method: "POST",
          headers: {
            cookie: "stg_client_session=tok",
            origin: TEST_CLIENT_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            provider: "stripe",
            fiat_currency: "USD",
            fiat_amount_cents: 1000,
            return_url: "https://evil.example.net/phish",
          }),
        }),
        { peerIp: "198.51.100.82" },
      );
      expect(evilReturn.status).toBe(400);
      const body1 = (await evilReturn.json()) as { error: { code: string } };
      expect(body1.error.code).toBe("invalid_redirect_url");

      const evilCancel = await apps.clientApp.fetch(
        new Request(`http://localhost/api/v1/orgs/${ORG_1}/orders/topup`, {
          method: "POST",
          headers: {
            cookie: "stg_client_session=tok",
            origin: TEST_CLIENT_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            provider: "stripe",
            fiat_currency: "USD",
            fiat_amount_cents: 1000,
            cancel_url: "https://evil.example.net/cancel",
          }),
        }),
        { peerIp: "198.51.100.82" },
      );
      expect(evilCancel.status).toBe(400);
      const body2 = (await evilCancel.json()) as { error: { code: string } };
      expect(body2.error.code).toBe("invalid_redirect_url");
    } finally {
      await apps.close();
    }
  });

  test("symptom BV-17: org redeem endpoint rate-limits brute-force attempts and returns 429", async () => {
    const db = createMockSql((sql) => {
      if (sql.includes("FROM public.sessions s")) return [sessionRow()];
      if (sql.includes("FROM public.org_members")) {
        return [
          {
            role: "OWNER",
            suspended: false,
            allowed_ip_cidrs: [],
            enforce_ip_allowlist_on_console: false,
          },
        ];
      }
      return [];
    });
    const apps = createTestConsoleApps(db);
    try {
      let lastStatus = 0;
      for (let i = 0; i < 25; i++) {
        const res = await apps.clientApp.fetch(
          new Request(`http://localhost/api/v1/orgs/${ORG_1}/redeem`, {
            method: "POST",
            headers: {
              cookie: "stg_client_session=tok",
              origin: TEST_CLIENT_ORIGIN,
              "content-type": "application/json",
            },
            body: JSON.stringify({ code: `GUESS-${i}` }),
          }),
          { peerIp: "198.51.100.83" },
        );
        lastStatus = res.status;
        if (res.status === 429) break;
      }
      expect(lastStatus).toBe(429);
    } finally {
      await apps.close();
    }
  });

  test("symptom BV-16: console-api rejects oversized JSON bodies above 256 KiB with 413 body_too_large", async () => {
    const db = createMockSql(() => []);
    const apps = createTestConsoleApps(db);
    try {
      const oversized = JSON.stringify({
        email: "a@example.com",
        pad: "x".repeat(300_000),
      });
      const res = await apps.clientApp.fetch(
        new Request("http://localhost/api/v1/auth/password-reset/request", {
          method: "POST",
          headers: { origin: TEST_CLIENT_ORIGIN, "content-type": "application/json" },
          body: oversized,
        }),
        { peerIp: "198.51.100.84" },
      );
      expect(res.status).toBe(413);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("body_too_large");
    } finally {
      await apps.close();
    }
  });

  test("symptom EB-11: admin order refund endpoint rejects CHARGEBACK without external_refund_id with 400", async () => {
    const db = createMockSql((sql) => {
      if (sql.includes("FROM public.sessions s")) {
        return [sessionRow({ audience: "admin", role: "SUPER_ADMIN" })];
      }
      return [];
    });
    const apps = createTestConsoleApps(db);
    try {
      const res = await apps.adminApp.fetch(
        new Request(`http://localhost/admin/v1/orders/${ORDER_1}/refund`, {
          method: "POST",
          headers: {
            cookie: "stg_admin_session=tok",
            origin: TEST_ADMIN_ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            kind: "CHARGEBACK",
            fiat_cents: 1000,
            idempotency_key: "cb-idem-missing-ext-1",
            reason: "dispute",
          }),
        }),
        { peerIp: "198.51.100.85" },
      );
      expect(res.status).toBe(400);
    } finally {
      await apps.close();
    }
  });
});
