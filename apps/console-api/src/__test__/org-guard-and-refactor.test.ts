import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { ConsoleEnv } from "../deps.ts";
import { handleConsoleError } from "../http.ts";
import { requireAdminAuth, requireClientAuth, requireOrgRole } from "../middleware/org-guard.ts";
import { syncPointsPerUsdSettingInTx } from "../routes/admin-fx-rates.ts";
import { createMockSql, createTestConsoleApps, makeSessionRow } from "./mock-sql.ts";

const ORG_ID = "01960000-0000-7000-8000-00000000c101";
const USER_ID = "01960000-0000-7000-8000-00000000c102";

describe("org-guard middleware caching and refactored primitives", () => {
  test("org guard caches membership from allowlist query and avoids duplicate org_members lookup", async () => {
    let role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER";
    let suspended = false;
    let enforceIp = false;
    let cidrs: string[] = [];
    let guardQueries = 0;
    let fallbackMemberQueries = 0;

    const db = createMockSql((q) => {
      if (q.includes("FROM public.sessions s")) {
        return [
          makeSessionRow({ userId: USER_ID, email: "owner@example.com", audience: "client" }),
        ];
      }
      if (q.includes("SELECT o.allowed_ip_cidrs, o.enforce_ip_allowlist_on_console")) {
        guardQueries += 1;
        return [
          {
            allowed_ip_cidrs: cidrs,
            enforce_ip_allowlist_on_console: enforceIp,
            role,
            suspended,
          },
        ];
      }
      if (q.includes("SELECT role, suspended FROM public.org_members")) {
        fallbackMemberQueries += 1;
        return [{ role, suspended }];
      }
      if (q.includes("FROM public.org_billing_profiles")) {
        return [];
      }
      return [];
    });

    const apps = createTestConsoleApps(db);
    try {
      const headers = { cookie: "stg_client_session=tok" };

      const ownerOk = await apps.clientApp.request(
        `/api/v1/orgs/${ORG_ID}/billing-profile`,
        { headers },
        { peerIp: "203.0.113.10" },
      );
      expect(ownerOk.status).toBe(200);
      expect(guardQueries).toBe(1);
      expect(fallbackMemberQueries).toBe(0);

      role = "MEMBER";
      const memberForbidden = await apps.clientApp.request(
        `/api/v1/orgs/${ORG_ID}/billing-profile`,
        { headers },
        { peerIp: "203.0.113.10" },
      );
      expect(memberForbidden.status).toBe(403);
      expect(((await memberForbidden.json()) as { error: { code: string } }).error.code).toBe(
        "forbidden",
      );
      expect(guardQueries).toBe(2);
      expect(fallbackMemberQueries).toBe(0);

      role = "OWNER";
      suspended = true;
      enforceIp = true;
      cidrs = ["198.51.100.1/32"];
      const suspendedRes = await apps.clientApp.request(
        `/api/v1/orgs/${ORG_ID}/billing-profile`,
        { headers },
        { peerIp: "203.0.113.10" },
      );
      expect(suspendedRes.status).toBe(403);
      expect(((await suspendedRes.json()) as { error: { code: string } }).error.code).toBe(
        "member_suspended",
      );
      expect(guardQueries).toBe(3);
      expect(fallbackMemberQueries).toBe(0);

      suspended = false;
      const ipBlocked = await apps.clientApp.request(
        `/api/v1/orgs/${ORG_ID}/billing-profile`,
        { headers },
        { peerIp: "203.0.113.10" },
      );
      expect(ipBlocked.status).toBe(403);
      expect(((await ipBlocked.json()) as { error: { code: string } }).error.code).toBe(
        "org_ip_not_allowed",
      );
      expect(guardQueries).toBe(4);
      expect(fallbackMemberQueries).toBe(0);
    } finally {
      await apps.close();
    }
  });

  test("requireOrgRole falls back to DB when org guard middleware did not populate context", async () => {
    let dbQueries = 0;
    const db = createMockSql((q) => {
      if (q.includes("SELECT role, suspended FROM public.org_members")) {
        dbQueries += 1;
        return [{ role: "ADMIN", suspended: false }];
      }
      return [];
    });

    const app = new Hono<ConsoleEnv>();
    app.onError((error, c) => handleConsoleError(c, error, db));
    app.get("/standalone", async (c) => {
      const first = await requireOrgRole(c, db, ORG_ID, USER_ID, ["OWNER", "ADMIN"]);
      const second = await requireOrgRole(c, db, ORG_ID, USER_ID, ["OWNER", "ADMIN"]);
      return c.json({ first, second });
    });

    const res = await app.request("/standalone");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      first: { organizationId: ORG_ID, role: "ADMIN" },
      second: { organizationId: ORG_ID, role: "ADMIN" },
    });
    expect(dbQueries).toBe(1);
  });

  test("audience guards fail closed without matching session context", async () => {
    const app = new Hono<ConsoleEnv>();
    app.get("/client-only", requireClientAuth, (c) => c.json({ ok: true }));
    app.get("/admin-only", requireAdminAuth, (c) => c.json({ ok: true }));

    const clientRes = await app.request("/client-only");
    expect(clientRes.status).toBe(401);
    expect(((await clientRes.json()) as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );

    const adminRes = await app.request("/admin-only");
    expect(adminRes.status).toBe(401);
    expect(((await adminRes.json()) as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );
  });

  test("syncPointsPerUsdSettingInTx upserts integer ratios, skips fractional ratios, and clears stale rows", async () => {
    const ops: { sql: string; vals: unknown[] }[] = [];
    const tx = createMockSql((q, vals) => {
      ops.push({ sql: q, vals });
      return [];
    });

    await syncPointsPerUsdSettingInTx(tx, { rate_numerator: "2000", rate_denominator: "2" });
    await syncPointsPerUsdSettingInTx(tx, { rate_numerator: "1000", rate_denominator: "3" });
    await syncPointsPerUsdSettingInTx(tx, null, false);
    await syncPointsPerUsdSettingInTx(tx, null, true);

    expect(ops.length).toBe(2);
    expect(ops[0]!.sql).toContain("INSERT INTO public.platform_settings");
    expect(ops[0]!.vals[0]).toBe(1000);
    expect(ops[1]!.sql).toContain(
      "DELETE FROM public.platform_settings WHERE key = 'points_per_usd'",
    );
  });
});
