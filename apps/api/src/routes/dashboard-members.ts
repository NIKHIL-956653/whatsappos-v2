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
    const flash = c.req.query("ok") ?? c.req.query("error") ?? "";
    const flashKind = c.req.query("error") ? "error" : c.req.query("ok") ? "ok" : "";
    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    return c.html(membersPage(user, members, { flash, flashKind }));
  });

  route.post("/dashboard/:slug/members", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);
    const form = await c.req.formData();
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    const role = String(form.get("role") ?? "agent") as "admin" | "agent" | "observer";

    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return c.redirect(membersUrl(slug, { error: "Enter a valid email address." }), 303);
    }
    if (!["admin", "agent", "observer"].includes(role)) {
      return c.redirect(membersUrl(slug, { error: "Invalid role." }), 303);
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
    return c.redirect(membersUrl(slug, { ok: `Invited ${email} as ${role}.` }), 303);
  });

  route.post("/dashboard/:slug/members/:id/role", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    const membershipId = c.req.param("id");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);
    const form = await c.req.formData();
    const newRole = String(form.get("role") ?? "") as "admin" | "agent" | "observer";

    if (!["admin", "agent", "observer"].includes(newRole)) {
      return c.redirect(membersUrl(slug, { error: "Invalid role." }), 303);
    }

    // Last-admin guard: if this membership is currently admin AND newRole != admin
    // AND it's the only admin, block.
    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    const target = members.find((m) => m.membershipId === membershipId);
    if (!target) return c.redirect(membersUrl(slug, { error: "Member not found." }), 303);
    if (target.role === "admin" && newRole !== "admin") {
      const adminCount = await countBrokerageAdmins(deps.db, user.brokerageId);
      if (adminCount <= 1) {
        return c.redirect(
          membersUrl(slug, { error: "Can't demote the last admin. Promote someone else first." }),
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
    return c.redirect(membersUrl(slug, { ok: `Role updated to ${newRole}.` }), 303);
  });

  route.post("/dashboard/:slug/members/:id/remove", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    const membershipId = c.req.param("id");
    if (slug !== user.brokerageSlug)
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/members`, 303);

    const members = await listBrokerageMembers(deps.db, user.brokerageId);
    const target = members.find((m) => m.membershipId === membershipId);
    if (!target) return c.redirect(membersUrl(slug, { error: "Member not found." }), 303);
    if (target.userId === user.userId) {
      return c.redirect(membersUrl(slug, { error: "You can't remove yourself." }), 303);
    }
    if (target.role === "admin") {
      const adminCount = await countBrokerageAdmins(deps.db, user.brokerageId);
      if (adminCount <= 1) {
        return c.redirect(
          membersUrl(slug, { error: "Can't remove the last admin. Promote someone else first." }),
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
    return c.redirect(membersUrl(slug, { ok: `Removed ${target.email ?? "member"}.` }), 303);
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

function membersPage(
  user: BrokerageMembership,
  members: BrokerageMemberRow[],
  flash: { flash: string; flashKind: string },
): string {
  const slugEnc = encodeURIComponent(user.brokerageSlug);
  const flashHtml = flash.flash
    ? `<div class="flash ${flash.flashKind === "error" ? "flash-error" : "flash-ok"}">${escapeHtml(flash.flash)}</div>`
    : "";
  const rows = members.map((m) => renderMemberRow(m, user, slugEnc)).join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Members · ${escapeHtml(user.brokerageName)} · Autometa</title>
  <style>
    :root { --brand:#0B4A3A; --brand-soft:#cfe0d9; --brand-tint:#e8efeb; --accent:#D4623E;
      --bg:#f7f5f0; --card:#fff; --line:#e3ddd0; --fg:#1f2a26; --fg-soft:#3a4842; --muted:#6a7570;
      --danger:#8a1d1d; --danger-bg:#fdecec; --danger-line:#f0c2c2; --ok-bg:#e8f3ed; --ok-line:#cfe0d9; }
    *,*::before,*::after { box-sizing: border-box; }
    body { margin:0; min-height:100vh; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
      background:var(--bg); color:var(--fg); padding:24px; }
    .container { max-width:920px; margin:0 auto; }
    .crumb { font-size:13px; color:var(--muted); margin-bottom:8px; }
    .crumb a { color:var(--muted); text-decoration:none; }
    .crumb a:hover { color:var(--brand); }
    h1 { font-size:24px; margin:0 0 6px; letter-spacing:-0.01em; }
    .lede { color:var(--muted); font-size:14px; margin:0 0 24px; }
    .card { background:var(--card); border-radius:14px; box-shadow:0 4px 16px rgba(11,74,58,0.06); padding:24px; margin-bottom:20px; }
    h2 { font-size:16px; margin:0 0 14px; font-weight:600; }
    label { display:block; font-size:12px; font-weight:600; margin:0 0 6px; color:var(--fg-soft); }
    input, select { width:100%; padding:9px 11px; font-size:14px; border:1px solid var(--line);
      border-radius:8px; background:#fafaf7; font-family:inherit; }
    input:focus, select:focus { outline:2px solid var(--brand); outline-offset:1px; border-color:var(--brand); }
    .invite-grid { display:grid; grid-template-columns:1fr 200px auto; gap:10px; align-items:end; }
    @media (max-width:600px) { .invite-grid { grid-template-columns:1fr; } }
    button.primary { padding:10px 16px; background:var(--brand); color:#fff; border:none; border-radius:8px;
      font-size:14px; font-weight:600; cursor:pointer; font-family:inherit; }
    button.primary:hover { background:#0e5c48; }
    button.ghost { padding:6px 10px; background:transparent; color:var(--muted); border:1px solid var(--line);
      border-radius:6px; font-size:12px; font-weight:500; cursor:pointer; font-family:inherit; }
    button.ghost.danger { color:var(--danger); border-color:var(--danger-line); }
    button.ghost:hover { background:var(--brand-tint); color:var(--brand); border-color:var(--brand-soft); }
    button.ghost.danger:hover { background:var(--danger-bg); border-color:var(--danger); color:var(--danger); }
    table { width:100%; border-collapse:collapse; }
    th { text-align:left; font-size:11px; text-transform:uppercase; letter-spacing:0.06em;
      color:var(--muted); padding:8px 8px 12px; border-bottom:1px solid var(--line); font-weight:600; }
    td { padding:14px 8px; border-bottom:1px solid var(--line); font-size:14px; vertical-align:middle; }
    tr:last-child td { border-bottom:none; }
    .role-badge { display:inline-block; padding:2px 9px; border-radius:999px; font-size:11px; font-weight:600;
      letter-spacing:0.02em; }
    .role-admin { background:var(--brand-soft); color:var(--brand); }
    .role-agent { background:#f7e7d8; color:#8a4a1d; }
    .role-observer { background:#e3ddd0; color:#3a4842; }
    .me-pill { display:inline-block; padding:1px 6px; border-radius:4px; background:#e8f3ed; color:var(--brand);
      font-size:10px; font-weight:600; margin-left:6px; vertical-align:middle; }
    .row-actions { display:flex; gap:6px; justify-content:flex-end; }
    .row-actions form { display:inline-flex; gap:6px; }
    .row-actions select { padding:5px 7px; font-size:12px; width:auto; min-width:110px; }
    .flash { padding:10px 14px; border-radius:8px; font-size:13px; margin-bottom:18px; border:1px solid; }
    .flash-ok { background:var(--ok-bg); border-color:var(--ok-line); color:var(--brand); }
    .flash-error { background:var(--danger-bg); border-color:var(--danger-line); color:var(--danger); }
    .empty { padding:24px; text-align:center; color:var(--muted); font-size:14px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="crumb"><a href="/dashboard/${slugEnc}">${escapeHtml(user.brokerageName)}</a> &rsaquo; Members</div>
    <h1>Members</h1>
    <p class="lede">Manage who can log in and what they can do.</p>
    ${flashHtml}

    <div class="card">
      <h2>Invite a member</h2>
      <form method="POST" action="/dashboard/${slugEnc}/members">
        <div class="invite-grid">
          <div>
            <label for="invite-email">Email</label>
            <input id="invite-email" name="email" type="email" autocomplete="off" required placeholder="agent@example.com" />
          </div>
          <div>
            <label for="invite-role">Role</label>
            <select id="invite-role" name="role">
              <option value="agent" selected>Agent — sees only their own leads</option>
              <option value="admin">Admin — full access</option>
              <option value="observer">Observer — read-only metrics</option>
            </select>
          </div>
          <button type="submit" class="primary">Send invite</button>
        </div>
      </form>
      <p class="lede" style="margin-top:12px;font-size:12px;">
        They'll receive an email with a link to set their password.
        If their email matches an existing agent profile, the accounts will be linked automatically.
      </p>
    </div>

    <div class="card">
      <h2>Current members (${members.length})</h2>
      ${
        members.length === 0
          ? `<div class="empty">No members yet. Invite someone above.</div>`
          : `<table>
            <thead>
              <tr><th>Email</th><th>Role</th><th>Joined</th><th></th></tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>`
      }
    </div>
  </div>
</body>
</html>`;
}

function renderMemberRow(
  m: BrokerageMemberRow,
  viewer: BrokerageMembership,
  slugEnc: string,
): string {
  const isMe = m.userId === viewer.userId;
  const joined = formatDate(m.createdAt);
  const roleBadge = `<span class="role-badge role-${m.role}">${capitalize(m.role)}</span>`;
  const mePill = isMe ? `<span class="me-pill">YOU</span>` : "";
  const actions = isMe
    ? `<span style="color:var(--muted);font-size:12px;">—</span>`
    : `
      <form method="POST" action="/dashboard/${slugEnc}/members/${encodeURIComponent(m.membershipId)}/role">
        <select name="role" onchange="this.form.submit()" aria-label="Change role">
          <option value="admin" ${m.role === "admin" ? "selected" : ""}>Admin</option>
          <option value="agent" ${m.role === "agent" ? "selected" : ""}>Agent</option>
          <option value="observer" ${m.role === "observer" ? "selected" : ""}>Observer</option>
        </select>
      </form>
      <form method="POST" action="/dashboard/${slugEnc}/members/${encodeURIComponent(m.membershipId)}/remove"
            onsubmit="return confirm('Remove ${escapeJs(m.email ?? "this member")}? They will lose access immediately.');">
        <button type="submit" class="ghost danger">Remove</button>
      </form>`;
  return `<tr>
    <td>${escapeHtml(m.email ?? "(no email)")}${mePill}</td>
    <td>${roleBadge}</td>
    <td>${joined}</td>
    <td><div class="row-actions">${actions}</div></td>
  </tr>`;
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return iso.slice(0, 10);
  }
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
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
