/**
 * Members admin page. Admin-only.
 *
 * Lives at /dashboard/:slug/members. Admin can:
 *   - View all members of the brokerage with their role
 *   - Invite a new member by email (Supabase sends a magic-link email so
 *     the user sets their own password — admins never type other people's
 *     passwords)
 *   - Change a member's role (admin / agent / observer)
 *   - Remove a member (deletes the brokerage_members row; auth.users row
 *     stays in case they belong to other brokerages in future)
 *
 * Guardrails:
 *   - Last admin cannot be removed or demoted (prevents lock-out)
 *   - Admin cannot remove themselves (uses last-admin rule + a self-check)
 *   - URL :slug MUST match the logged-in user's brokerageSlug — no
 *     cross-tenant access via URL tweaking
 *
 * Audit:
 *   - Every action writes an audit_log row (event_type = members_*)
 */

import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { Hono } from "hono";
import { raw } from "hono/html";
import {
  AuthError,
  type BrokerageMemberRow,
  type BrokerageMembership,
  addBrokerageMember,
  changeBrokerageMemberRole,
  countBrokerageAdmins,
  findUserByEmail,
  inviteUser,
  linkAgentToUserByEmail,
  listBrokerageMembers,
  removeBrokerageMember,
} from "../lib/auth";
import { type DashboardEnv, requireRole } from "../lib/auth-middleware";
import { type OperatorLocale, bidiIsolate, formatDate, t } from "../lib/i18n";
import { localeFromContext } from "../lib/i18n-hono";
import { localeSwitcherHtml, pageShell } from "../lib/layout";

export interface MembersRouteDeps {
  db: Database;
  log: Logger;
}

export function createDashboardMembersRoute(deps: MembersRouteDeps): Hono<DashboardEnv> {
  const route = new Hono<DashboardEnv>();

  // All routes here are admin-only.
  route.use("/dashboard/:slug/members", requireRole("admin"));
  route.use("/dashboard/:slug/members/*", requireRole("admin"));

  route.get("/dashboard/:slug/members", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);
    const locale = localeFromContext(c);
    const flash = c.req.query("ok") ?? c.req.query("error") ?? "";
    const flashKind = c.req.query("error") ? "error" : c.req.query("ok") ? "ok" : "";
    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    return c.html(membersPage(user, members, { flash, flashKind }, locale));
  });

  route.post("/dashboard/:slug/members", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);
    const locale = localeFromContext(c);
    const form = await c.req.formData();
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    const role = String(form.get("role") ?? "agent") as "admin" | "agent" | "observer";

    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errValidEmail") }), 303);
    }
    if (!["admin", "agent", "observer"].includes(role)) {
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errInvalidRole") }), 303);
    }

    let userId: string;
    try {
      const invite = await inviteUser(email);
      userId = invite.userId;
    } catch (err) {
      if (err instanceof AuthError && (err.status === 422 || err.status === 400)) {
        // 400 = invalid email per Supabase's domain check; 422 = user exists.
        // Try lookup first — if they exist, we can still add the membership.
        const existing = await findUserByEmail(email);
        if (existing) {
          userId = existing.id;
        } else {
          const msg = err.message.includes("email_address_invalid")
            ? `${email} isn't a valid email (Supabase rejected the domain). Use a real address.`
            : "Could not invite — user lookup failed.";
          deps.log.warn("invite 4xx, no existing user", { email, err: err.message });
          return c.redirect(membersUrl(slug, { error: msg }), 303);
        }
      } else if (err instanceof AuthError && err.status === 429) {
        deps.log.warn("invite hit Supabase email rate limit", { email });
        return c.redirect(
          membersUrl(slug, {
            error:
              "Email rate limit reached (Supabase free tier ≈ 2 invites/hour). Wait ~1 hour or set up custom SMTP in Supabase Auth settings.",
          }),
          303,
        );
      } else {
        deps.log.error("invite failed", { email, err: (err as Error).message });
        return c.redirect(
          membersUrl(slug, { error: `Invite failed: ${(err as Error).message.slice(0, 120)}` }),
          303,
        );
      }
    }

    await addBrokerageMember(deps.db, user.brokerageId, userId, role);
    const linkedAgentId = await linkAgentToUserByEmail(deps.db, user.brokerageId, email, userId);

    await writeAudit(deps.db, user.brokerageId, user.userId, "member_invited", {
      invited_user_id: userId,
      invited_email: email,
      role,
      linked_agent_id: linkedAgentId,
    });

    deps.log.info("member invited", {
      brokerageId: user.brokerageId,
      email,
      role,
      userId,
      linkedAgentId,
    });
    return c.redirect(
      membersUrl(slug, {
        ok: t(locale, "members.flashInvited", { email, role: roleLabel(locale, role) }),
      }),
      303,
    );
  });

  route.post("/dashboard/:slug/members/:id/role", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    const membershipId = c.req.param("id");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);
    const locale = localeFromContext(c);
    const form = await c.req.formData();
    const newRole = String(form.get("role") ?? "") as "admin" | "agent" | "observer";

    if (!["admin", "agent", "observer"].includes(newRole)) {
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errInvalidRole") }), 303);
    }

    // Last-admin guard: if this membership is currently admin AND newRole != admin
    // AND it's the only admin, block.
    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    const target = members.find((m) => m.membershipId === membershipId);
    if (!target)
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errMemberNotFound") }), 303);
    if (target.role === "admin" && newRole !== "admin") {
      const adminCount = await countBrokerageAdmins(deps.db, user.brokerageId);
      if (adminCount <= 1) {
        return c.redirect(
          membersUrl(slug, { error: t(locale, "members.errLastAdminDemote") }),
          303,
        );
      }
    }

    await changeBrokerageMemberRole(deps.db, membershipId, user.brokerageId, newRole);
    await writeAudit(deps.db, user.brokerageId, user.userId, "member_role_changed", {
      membership_id: membershipId,
      target_user_id: target.userId,
      from_role: target.role,
      to_role: newRole,
    });

    deps.log.info("member role changed", {
      brokerageId: user.brokerageId,
      membershipId,
      from: target.role,
      to: newRole,
    });
    return c.redirect(
      membersUrl(slug, {
        ok: t(locale, "members.flashRoleUpdated", { role: roleLabel(locale, newRole) }),
      }),
      303,
    );
  });

  route.post("/dashboard/:slug/members/:id/remove", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    const membershipId = c.req.param("id");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);

    const locale = localeFromContext(c);
    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    const target = members.find((m) => m.membershipId === membershipId);
    if (!target)
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errMemberNotFound") }), 303);
    if (target.userId === user.userId) {
      return c.redirect(membersUrl(slug, { error: t(locale, "members.errRemoveSelf") }), 303);
    }
    if (target.role === "admin") {
      const adminCount = await countBrokerageAdmins(deps.db, user.brokerageId);
      if (adminCount <= 1) {
        return c.redirect(
          membersUrl(slug, { error: t(locale, "members.errLastAdminRemove") }),
          303,
        );
      }
    }

    await removeBrokerageMember(deps.db, membershipId, user.brokerageId);
    await writeAudit(deps.db, user.brokerageId, user.userId, "member_removed", {
      membership_id: membershipId,
      target_user_id: target.userId,
      target_email: target.email,
      target_role: target.role,
    });

    deps.log.info("member removed", {
      brokerageId: user.brokerageId,
      membershipId,
      removedUserId: target.userId,
    });
    return c.redirect(
      membersUrl(slug, {
        ok: t(locale, "members.flashRemoved", { email: target.email ?? "member" }),
      }),
      303,
    );
  });

  return route;
}

function membersUrl(slug: string, flash: { ok?: string; error?: string }): string {
  const qs = flash.ok
    ? `?ok=${encodeURIComponent(flash.ok)}`
    : flash.error
      ? `?error=${encodeURIComponent(flash.error)}`
      : "";
  return `/dashboard/${encodeURIComponent(slug)}/members${qs}`;
}

async function writeAudit(
  db: Database,
  brokerageId: string,
  actorUserId: string,
  eventType: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO audit_log (brokerage_id, actor, event_type, metadata)
    VALUES (${brokerageId}, ${actorUserId}, ${eventType}, ${sql`${JSON.stringify(metadata)}::jsonb`})
  `);
}

function roleLabel(locale: OperatorLocale, role: string): string {
  if (role === "admin") return t(locale, "members.roleAdmin");
  if (role === "agent") return t(locale, "members.roleAgent");
  if (role === "observer") return t(locale, "members.roleObserver");
  return role;
}

// Phase 7: pageShell + catalogue strings + logical CSS only.
const MEMBERS_CSS = `
  :root { --brand-soft:#cfe0d9; --brand-tint:#e8efeb; --ok-line:#cfe0d9; --ok-bg:#e8f3ed; }
  body { padding: 24px; }
  .container { max-width:920px; margin-inline:auto; }
  .crumb { font-size:13px; color:var(--ink-faint); margin-block-end:8px; }
  .crumb a { color:var(--ink-faint); text-decoration:none; }
  .crumb a:hover { color:var(--brand); }
  h1 { font-size:24px; margin:0; margin-block-end:6px; letter-spacing:-0.01em; }
  .lede { color:var(--ink-faint); font-size:14px; margin:0; margin-block-end:24px; }
  .hint { color:var(--ink-faint); font-size:12px; margin:0; margin-block-start:12px; }
  .card { background:var(--surface); border-radius:var(--radius-lg); box-shadow:0 4px 16px rgba(11,74,58,0.06);
    padding:24px; margin-block-end:20px; }
  h2 { font-size:16px; margin:0; margin-block-end:14px; font-weight:600; }
  label { display:block; font-size:12px; font-weight:600; margin:0; margin-block-end:6px; color:var(--ink-soft); }
  input, select { width:100%; padding-block:9px; padding-inline:11px; font-size:14px; border:1px solid var(--line);
    border-radius:var(--radius); background:var(--field-bg); }
  input:focus, select:focus { outline:2px solid var(--brand); outline-offset:1px; border-color:var(--brand); }
  .invite-grid { display:grid; grid-template-columns:1fr 200px auto; gap:10px; align-items:end; }
  @media (max-width:600px) { .invite-grid { grid-template-columns:1fr; } }
  button.primary { padding-block:10px; padding-inline:16px; background:var(--brand); color:#fff; border:none;
    border-radius:var(--radius); font-size:14px; font-weight:600; cursor:pointer; }
  button.primary:hover { background:var(--brand-hover); }
  button.ghost { padding-block:6px; padding-inline:10px; background:transparent; color:var(--ink-faint);
    border:1px solid var(--line); border-radius:6px; font-size:12px; font-weight:500; cursor:pointer; }
  button.ghost.danger { color:var(--danger-ink); border-color:var(--danger-line); }
  button.ghost:hover { background:var(--brand-tint); color:var(--brand); border-color:var(--brand-soft); }
  button.ghost.danger:hover { background:var(--danger-bg); border-color:var(--danger-ink); color:var(--danger-ink); }
  table { width:100%; border-collapse:collapse; }
  th { text-align:start; font-size:11px; text-transform:uppercase; letter-spacing:0.06em;
    color:var(--ink-faint); padding-block:8px 12px; padding-inline:8px; border-block-end:1px solid var(--line); font-weight:600; }
  td { padding-block:14px; padding-inline:8px; border-block-end:1px solid var(--line); font-size:14px; vertical-align:middle; }
  tr:last-child td { border-block-end:none; }
  .role-badge { display:inline-block; padding-block:2px; padding-inline:9px; border-radius:999px; font-size:11px;
    font-weight:600; letter-spacing:0.02em; }
  .role-admin { background:var(--brand-soft); color:var(--brand); }
  .role-agent { background:#f7e7d8; color:#8a4a1d; }
  .role-observer { background:#e3ddd0; color:#3a4842; }
  .me-pill { display:inline-block; padding-block:1px; padding-inline:6px; border-radius:4px; background:var(--ok-bg);
    color:var(--brand); font-size:10px; font-weight:600; margin-inline-start:6px; vertical-align:middle; }
  .row-actions { display:flex; gap:6px; justify-content:flex-end; }
  .row-actions form { display:inline-flex; gap:6px; }
  .row-actions select { padding-block:5px; padding-inline:7px; font-size:12px; width:auto; min-width:110px; }
  .flash { padding-block:10px; padding-inline:14px; border-radius:var(--radius); font-size:13px;
    margin-block-end:18px; border:1px solid; }
  .flash-ok { background:var(--ok-bg); border-color:var(--ok-line); color:var(--brand); }
  .flash-error { background:var(--danger-bg); border-color:var(--danger-line); color:var(--danger-ink); }
  .empty { padding:24px; text-align:center; color:var(--ink-faint); font-size:14px; }
  .dash { color:var(--ink-faint); font-size:12px; }
  .locale-switch { text-align:center; font-size:12px; color:var(--ink-faint); margin-block-start:8px; }
  .locale-switch a { color:var(--ink-faint); }
`;

function membersPage(
  user: BrokerageMembership,
  members: BrokerageMemberRow[],
  flash: { flash: string; flashKind: string },
  locale: OperatorLocale,
) {
  const slugEnc = encodeURIComponent(user.brokerageSlug);
  const flashHtml = flash.flash
    ? `<div class="flash ${flash.flashKind === "error" ? "flash-error" : "flash-ok"}">${escapeHtml(flash.flash)}</div>`
    : "";
  const rows = members.map((m) => renderMemberRow(m, user, slugEnc, locale)).join("");
  const body = `<div class="container">
    <div class="crumb"><a href="/dashboard/${slugEnc}">${escapeHtml(user.brokerageName)}</a> &rsaquo; ${t(locale, "members.title")}</div>
    <h1>${t(locale, "members.title")}</h1>
    <p class="lede">${t(locale, "members.lede")}</p>
    ${flashHtml}

    <div class="card">
      <h2>${t(locale, "members.inviteHeading")}</h2>
      <form method="POST" action="/dashboard/${slugEnc}/members">
        <div class="invite-grid">
          <div>
            <label for="invite-email">${t(locale, "members.email")}</label>
            <input id="invite-email" name="email" type="email" autocomplete="off" required placeholder="agent@example.com" dir="ltr" />
          </div>
          <div>
            <label for="invite-role">${t(locale, "members.role")}</label>
            <select id="invite-role" name="role">
              <option value="agent" selected>${t(locale, "members.roleAgentOpt")}</option>
              <option value="admin">${t(locale, "members.roleAdminOpt")}</option>
              <option value="observer">${t(locale, "members.roleObserverOpt")}</option>
            </select>
          </div>
          <button type="submit" class="primary">${t(locale, "members.sendInvite")}</button>
        </div>
      </form>
      <p class="hint">${t(locale, "members.inviteHint")}</p>
    </div>

    <div class="card">
      <h2>${t(locale, "members.currentMembers", { n: members.length })}</h2>
      ${
        members.length === 0
          ? `<div class="empty">${t(locale, "members.emptyMembers")}</div>`
          : `<table>
            <thead>
              <tr><th>${t(locale, "members.thEmail")}</th><th>${t(locale, "members.thRole")}</th><th>${t(locale, "members.thJoined")}</th><th></th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>`
      }
    </div>
    ${localeSwitcherHtml(locale, `/dashboard/${slugEnc}/members`)}
  </div>`;
  return pageShell({
    locale,
    title: `${t(locale, "members.title")} · ${user.brokerageName} · Thretrix`,
    extraCss: MEMBERS_CSS,
    body: raw(body),
  });
}

function renderMemberRow(
  m: BrokerageMemberRow,
  viewer: BrokerageMembership,
  slugEnc: string,
  locale: OperatorLocale,
): string {
  const isMe = m.userId === viewer.userId;
  const joined = formatDate(new Date(m.createdAt), locale);
  const roleBadge = `<span class="role-badge role-${m.role}">${roleLabel(locale, m.role)}</span>`;
  const mePill = isMe ? `<span class="me-pill">${t(locale, "members.youPill")}</span>` : "";
  const actions = isMe
    ? `<span class="dash">—</span>`
    : `
      <form method="POST" action="/dashboard/${slugEnc}/members/${encodeURIComponent(m.membershipId)}/role">
        <select name="role" onchange="this.form.submit()" aria-label="${t(locale, "members.changeRoleAria")}">
          <option value="admin" ${m.role === "admin" ? "selected" : ""}>${t(locale, "members.roleAdmin")}</option>
          <option value="agent" ${m.role === "agent" ? "selected" : ""}>${t(locale, "members.roleAgent")}</option>
          <option value="observer" ${m.role === "observer" ? "selected" : ""}>${t(locale, "members.roleObserver")}</option>
        </select>
      </form>
      <form method="POST" action="/dashboard/${slugEnc}/members/${encodeURIComponent(m.membershipId)}/remove"
            onsubmit="return confirm('${escapeJs(t(locale, "members.confirmRemove", { email: m.email ?? "member" }))}');">
        <button type="submit" class="ghost danger">${t(locale, "members.remove")}</button>
      </form>`;
  return `<tr>
    <td>${bidiIsolate(escapeHtml(m.email ?? "(no email)"))}${mePill}</td>
    <td>${roleBadge}</td>
    <td>${joined}</td>
    <td><div class="row-actions">${actions}</div></td>
  </tr>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeJs(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}
