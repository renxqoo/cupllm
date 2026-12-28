import { GatewayError } from "@gateway/contracts";
import type { OrgMemberRole, SessionAudience } from "@gateway/db";
import { inCidrs } from "@gateway/runtime";
import type { SQL } from "bun";
import type { Context, MiddlewareHandler } from "hono";
import type { ConsoleDeps, ConsoleEnv } from "../deps.ts";
import { errorJson, getClientIp } from "../http.ts";
import { resolveSessionFromRequest } from "../security.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrgMembership = {
  readonly organizationId: string;
  readonly role: OrgMemberRole;
};

function createAudienceGuard(audience: SessionAudience): MiddlewareHandler<ConsoleEnv> {
  return async (c, next) => {
    const auth = c.get("auth");
    if (!auth || auth.session.audience !== audience) {
      return errorJson(c, 401, "unauthorized", "Authentication required");
    }
    await next();
  };
}

export const requireClientAuth: MiddlewareHandler<ConsoleEnv> = createAudienceGuard("client");
export const requireAdminAuth: MiddlewareHandler<ConsoleEnv> = createAudienceGuard("admin");

export function createOrgIpAllowlistMiddleware(deps: ConsoleDeps): MiddlewareHandler<ConsoleEnv> {
  return async (c, next) => {
    const rawOrgId = c.req.param("orgId")?.trim() ?? "";
    if (!UUID_RE.test(rawOrgId)) {
      await next();
      return;
    }
    let auth = c.get("auth");
    if (!auth || auth.session.audience !== "client") {
      const resolved = await resolveSessionFromRequest({
        db: deps.db,
        config: deps.config,
        audience: "client",
        cookieHeader: c.req.header("cookie"),
      });
      if (!resolved.ok) {
        return errorJson(c, resolved.status, resolved.code, resolved.message);
      }
      auth = resolved.auth;
      c.set("auth", auth);
    }
    const [row] = await deps.db<
      {
        allowed_ip_cidrs: string[] | null;
        enforce_ip_allowlist_on_console: boolean;
        role?: OrgMemberRole | undefined;
        suspended?: boolean | undefined;
      }[]
    >`
      SELECT o.allowed_ip_cidrs, o.enforce_ip_allowlist_on_console, m.role, m.suspended
      FROM public.organizations o
      JOIN public.org_members m
        ON m.organization_id = o.id
        AND m.user_id = ${auth.user.id}::uuid
      WHERE o.id = ${rawOrgId}::uuid
      LIMIT 1
    `;
    if (row && row.role !== undefined && row.suspended !== undefined) {
      c.set("orgMembership", {
        organizationId: rawOrgId,
        userId: auth.user.id,
        role: row.role,
        suspended: Boolean(row.suspended),
      });
    }
    const cidrs = Array.isArray(row?.allowed_ip_cidrs) ? row.allowed_ip_cidrs : [];
    if (row && row.suspended !== true && row.enforce_ip_allowlist_on_console && cidrs.length > 0) {
      const clientIp = getClientIp(c);
      if (!clientIp || !inCidrs(clientIp, cidrs)) {
        return errorJson(
          c,
          403,
          "org_ip_not_allowed",
          "Client IP is not permitted by organization console IP allowlist",
          { client_ip: clientIp, organization_id: rawOrgId },
        );
      }
    }
    await next();
  };
}

function assertOrgMembership(
  organizationId: string,
  row: { readonly role: OrgMemberRole; readonly suspended: boolean } | undefined,
  allowedRoles?: readonly OrgMemberRole[],
): OrgMembership {
  if (!row) {
    throw new GatewayError(403, "forbidden", "You do not have access to this organization");
  }
  if (row.suspended) {
    throw new GatewayError(
      403,
      "member_suspended",
      "Your membership in this organization is suspended",
    );
  }
  if (allowedRoles && !allowedRoles.includes(row.role)) {
    throw new GatewayError(403, "forbidden", "Insufficient organization permissions");
  }
  return { organizationId, role: row.role };
}

export async function requireOrgRole(
  c: Context<ConsoleEnv> | undefined,
  db: SQL,
  organizationId: string,
  userId: string,
  allowedRoles?: readonly OrgMemberRole[],
): Promise<OrgMembership> {
  const cached = c?.get("orgMembership");
  if (cached && cached.organizationId === organizationId && cached.userId === userId) {
    return assertOrgMembership(organizationId, cached, allowedRoles);
  }
  const [row] = await db<{ role: OrgMemberRole; suspended: boolean }[]>`
    SELECT role, suspended
    FROM public.org_members
    WHERE organization_id = ${organizationId}::uuid AND user_id = ${userId}::uuid
  `;
  const membership = assertOrgMembership(organizationId, row, allowedRoles);
  if (c && row) {
    c.set("orgMembership", {
      organizationId,
      userId,
      role: row.role,
      suspended: Boolean(row.suspended),
    });
  }
  return membership;
}
