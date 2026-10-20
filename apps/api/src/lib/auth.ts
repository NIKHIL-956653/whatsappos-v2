/**
 * Auth foundation. Email + password sign-in via Supabase Auth's REST API;
 * session is the Supabase-issued access token (ES256 JWT via the new
 * asymmetric signing keys) stored as an HttpOnly cookie. Verification
 * happens locally against the public JWKS — no Supabase round-trip per
 * request.
 *
 * Phase 1 (shipped): "is this user logged in, and which brokerage are
 * they a member of."
 * Phase 2 (in flight): role-based route protection (see auth-middleware.ts)
 * + member admin (invite/remove via Supabase Auth Admin API, below).
 */

import { type Database, sql } from "@whatsappos/db";
import { getEnv } from "@whatsappos/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify } from "jose";

const SESSION_COOKIE = "dashboard_session";

export const SESSION_COOKIE_NAME = SESSION_COOKIE;

export interface SupabaseSignInResult {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: { id: string; email: string | null };
}

/**
 * POST to Supabase Auth's password grant endpoint. Returns the session on
 * success, throws on auth failure. The returned access_token is the JWT we
 * persist in the cookie.
 */
export async function signInWithPassword(
  email: string,
  password: string,
): Promise<SupabaseSignInResult> {
  const env = getEnv();
  const url = `${env.SUPABASE_URL}/auth/v1/token?grant_type=password`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_ANON_KEY,
    },
    body: JSON.stringify({ email, password }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new AuthError(`sign-in failed: ${resp.status} ${body}`, resp.status);
  }
  return (await resp.json()) as SupabaseSignInResult;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

export interface SessionClaims {
  sub: string; // Supabase auth.users.id
  email?: string;
  exp: number;
  role?: string; // Supabase's "authenticated" role, NOT our brokerage role
}

/**
 * JWKS cache. createRemoteJWKSet handles HTTP fetching + key rotation
 * + caching internally. We construct it once per process and reuse it.
 */
let jwksCache: ReturnType<typeof createRemoteJWKSet> | undefined;
function getJWKS() {
  if (!jwksCache) {
    const env = getEnv();
    jwksCache = createRemoteJWKSet(new URL(`${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
  }
  return jwksCache;
}

/**
 * Verifies the session cookie's JWT against Supabase's public JWKS. Works
 * with both the new asymmetric signing keys (ES256/EdDSA) AND the legacy
 * HS256 shared secret (Supabase exposes both during the migration window).
 * Returns the decoded claims on success, null on missing/invalid/expired.
 */
export async function getSessionClaims(c: Context): Promise<SessionClaims | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, getJWKS(), {
      // Supabase tokens have aud="authenticated" and issuer ending in /auth/v1
      audience: "authenticated",
    });
    const claims = payload as unknown as SessionClaims;
    if (!claims.sub) return null;
    return claims;
  } catch {
    return null;
  }
}

export interface BrokerageMembership {
  userId: string;
  email: string | null;
  brokerageId: string;
  brokerageSlug: string;
  brokerageName: string;
  role: "admin" | "agent" | "observer";
}

/**
 * Looks up the user's first brokerage membership. Phase 1 has a single
 * brokerage per user; Phase 2 will return a list and add a picker.
 */
export async function loadBrokerageMembership(
  db: Database,
  userId: string,
): Promise<BrokerageMembership | null> {
  type Row = {
    user_id: string;
    role: "admin" | "agent" | "observer";
    brokerage_id: string;
    brokerage_slug: string;
    brokerage_name: string;
    user_email: string | null;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT
      bm.user_id,
      bm.role,
      b.id   AS brokerage_id,
      b.slug AS brokerage_slug,
      b.name AS brokerage_name,
      u.email AS user_email
    FROM brokerage_members bm
    JOIN brokerages b ON b.id = bm.brokerage_id
    LEFT JOIN auth.users u ON u.id = bm.user_id
    WHERE bm.user_id = ${userId}
    ORDER BY bm.created_at ASC
    LIMIT 1
  `)) as unknown as Row[];
  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    email: row.user_email,
    brokerageId: row.brokerage_id,
    brokerageSlug: row.brokerage_slug,
    brokerageName: row.brokerage_name,
    role: row.role,
  };
}

/**
 * Convenience: read claims from cookie + look up brokerage membership in one
 * call. Returns null if either step fails. Used by the middleware and by
 * dashboard handlers that need to know who the logged-in user is.
 */
export async function getCurrentUser(
  c: Context,
  db: Database,
): Promise<BrokerageMembership | null> {
  const claims = await getSessionClaims(c);
  if (!claims) return null;
  return loadBrokerageMembership(db, claims.sub);
}

// ============================================================
// Member admin (Phase 2). Wraps Supabase Auth's admin API.
// All callers MUST verify the actor is a brokerage admin BEFORE
// invoking these — these helpers do NOT check authorization.
// ============================================================

export interface InviteUserResult {
  userId: string;
  email: string;
  invitedAt: string;
}

/**
 * Sends an email invite via Supabase Auth's admin invite endpoint. The
 * invitee gets a magic link to set their password and sign in. Returns
 * the created auth.users row id so the caller can insert the
 * brokerage_members membership row.
 *
 * If the user already exists in auth.users (e.g. they were invited by
 * another brokerage before), Supabase returns 422 — we surface that as
 * AuthError(422) so the caller can fall back to looking up the user id
 * via the listUsers endpoint and just inserting the membership row.
 */
export async function inviteUser(email: string): Promise<InviteUserResult> {
  const env = getEnv();
  const url = `${env.SUPABASE_URL}/auth/v1/invite`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify({ email }),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new AuthError(`invite failed: ${resp.status} ${body}`, resp.status);
  }
  const json = (await resp.json()) as { id: string; email: string; invited_at?: string };
  return {
    userId: json.id,
    email: json.email,
    invitedAt: json.invited_at ?? new Date().toISOString(),
  };
}

/**
 * Looks up a Supabase auth user by email. Used when invite returns 422
 * (user already exists) and we want to add them to a new brokerage.
 * Returns null if no match.
 */
export async function findUserByEmail(
  email: string,
): Promise<{ id: string; email: string } | null> {
  const env = getEnv();
  // Admin listUsers supports filter by email via querystring.
  const url = `${env.SUPABASE_URL}/auth/v1/admin/users?email=${encodeURIComponent(email)}`;
  const resp = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  });
  if (!resp.ok) return null;
  const json = (await resp.json()) as { users?: Array<{ id: string; email: string }> };
  const match = json.users?.find((u) => u.email?.toLowerCase() === email.toLowerCase());
  return match ?? null;
}

export interface BrokerageMemberRow {
  membershipId: string;
  userId: string;
  email: string | null;
  role: "admin" | "agent" | "observer";
  createdAt: string;
}

/**
 * List all members of a brokerage. Used by the Members admin page.
 */
export async function listBrokerageMembers(
  db: Database,
  brokerageId: string,
): Promise<BrokerageMemberRow[]> {
  type Row = {
    membership_id: string;
    user_id: string;
    role: "admin" | "agent" | "observer";
    created_at: string;
    email: string | null;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT bm.id AS membership_id, bm.user_id, bm.role, bm.created_at, u.email
    FROM brokerage_members bm
    LEFT JOIN auth.users u ON u.id = bm.user_id
    WHERE bm.brokerage_id = ${brokerageId}
    ORDER BY bm.created_at ASC
  `)) as unknown as Row[];
  return rows.map((r) => ({
    membershipId: r.membership_id,
    userId: r.user_id,
    email: r.email,
    role: r.role,
    createdAt: r.created_at,
  }));
}

/**
 * Add a member row. Caller is responsible for ensuring the user exists
 * in auth.users (use inviteUser or findUserByEmail first).
 */
export async function addBrokerageMember(
  db: Database,
  brokerageId: string,
  userId: string,
  role: "admin" | "agent" | "observer",
): Promise<void> {
  await db.execute(sql`
    INSERT INTO brokerage_members (brokerage_id, user_id, role)
    VALUES (${brokerageId}, ${userId}, ${role})
    ON CONFLICT (user_id, brokerage_id) DO UPDATE SET role = EXCLUDED.role
  `);
}

export async function changeBrokerageMemberRole(
  db: Database,
  membershipId: string,
  brokerageId: string,
  newRole: "admin" | "agent" | "observer",
): Promise<void> {
  await db.execute(sql`
    UPDATE brokerage_members SET role = ${newRole}
    WHERE id = ${membershipId} AND brokerage_id = ${brokerageId}
  `);
}

export async function removeBrokerageMember(
  db: Database,
  membershipId: string,
  brokerageId: string,
): Promise<void> {
  await db.execute(sql`
    DELETE FROM brokerage_members
    WHERE id = ${membershipId} AND brokerage_id = ${brokerageId}
  `);
}

/**
 * Returns the count of remaining admins in a brokerage. Used to prevent
 * removing or demoting the last admin (would leave the brokerage with no
 * one who can manage it).
 */
export async function countBrokerageAdmins(db: Database, brokerageId: string): Promise<number> {
  type Row = { n: number };
  const rows = (await db.execute<Row>(sql`
    SELECT COUNT(*)::int AS n FROM brokerage_members
    WHERE brokerage_id = ${brokerageId} AND role = 'admin'
  `)) as unknown as Row[];
  return rows[0]?.n ?? 0;
}

/**
 * If an existing agents row has the same email as an invited user,
 * link them by setting agents.user_id. Returns the agent id linked, or
 * null if no email match. Idempotent.
 */
export async function linkAgentToUserByEmail(
  db: Database,
  brokerageId: string,
  email: string,
  userId: string,
): Promise<string | null> {
  type Row = { id: string };
  const rows = (await db.execute<Row>(sql`
    UPDATE agents SET user_id = ${userId}
    WHERE brokerage_id = ${brokerageId}
      AND lower(email) = lower(${email})
      AND user_id IS NULL
    RETURNING id
  `)) as unknown as Row[];
  return rows[0]?.id ?? null;
}
