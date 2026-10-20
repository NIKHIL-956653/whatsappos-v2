/**
 * /dashboard/:slug/me — per-user home view.
 *
 * Behavior by role:
 *   admin     → soft-redirected to /dashboard/:slug (admins don't have a
 *               personal lead queue; they see everything via the overview)
 *   agent     → their assigned leads + today's viewings + quick links
 *   observer  → notice that they're read-only, link back to overview
 *
 * If the user has no linked agents row (i.e., agents.user_id is null for
 * everyone with their auth.users.id), we show a friendly "ask your admin
 * to link your account" page. Admin can fix this by editing the agent
 * row's email so the auto-link-by-email logic in invite picks it up.
 */

import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { Hono } from "hono";
import type { BrokerageMembership } from "../lib/auth";
import type { DashboardEnv } from "../lib/auth-middleware";

export interface MeRouteDeps {
  db: Database;
  log: Logger;
}

interface LinkedAgent {
  agentId: string;
  name: string;
  email: string | null;
  languages: string[];
  active: boolean;
}

interface MyLead {
  leadId: string;
  phone: string;
  name: string | null;
  qualificationStatus: string;
  areaPreference: string | null;
  bedrooms: string | null;
  budgetMax: string | null;
  lastMessageAt: string;
  escalated: boolean;
}

interface MyViewing {
  viewingId: string;
  scheduledAt: string;
  status: string;
  leadPhone: string;
  leadName: string | null;
  listingTitle: string;
  listingArea: string;
}

export function createDashboardMeRoute(deps: MeRouteDeps): Hono<DashboardEnv> {
  const route = new Hono<DashboardEnv>();

  route.get("/dashboard/:slug/me", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    if (slug !== user.brokerageSlug) {
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}/me`, 303);
    }

    // Admins don't have a personal queue. Send them to the overview.
    if (user.role === "admin") {
      return c.redirect(`/dashboard/${encodeURIComponent(slug)}`, 303);
    }

    const linkedAgent = await loadLinkedAgent(deps.db, user.brokerageId, user.userId);
    const myLeads = linkedAgent ? await loadMyLeads(deps.db, linkedAgent.agentId, 20) : [];
    const myViewings = linkedAgent ? await loadMyViewingsToday(deps.db, linkedAgent.agentId) : [];

    return c.html(mePage(user, linkedAgent, myLeads, myViewings));
  });

  return route;
}

async function loadLinkedAgent(
  db: Database,
  brokerageId: string,
  userId: string,
): Promise<LinkedAgent | null> {
  type Row = {
    id: string;
    name: string;
    email: string | null;
    languages: string[] | null;
    active: boolean;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT id, name, email, languages, COALESCE(active, true) AS active
    FROM agents
    WHERE brokerage_id = ${brokerageId} AND user_id = ${userId}
    LIMIT 1
  `)) as unknown as Row[];
  const r = rows[0];
  if (!r) return null;
  return {
    agentId: r.id,
    name: r.name,
    email: r.email,
    languages: r.languages ?? ["en"],
    active: r.active,
  };
}

async function loadMyLeads(db: Database, agentId: string, limit: number): Promise<MyLead[]> {
  type Row = {
    id: string;
    phone: string;
    name: string | null;
    qualification_status: string;
    area_preference: string | null;
    bedrooms: string | null;
    budget_max: string | null;
    last_message_at: string;
    escalated: boolean;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT id, phone, name, qualification_status, area_preference, bedrooms,
           budget_max::text AS budget_max, last_message_at, COALESCE(escalated, false) AS escalated
    FROM leads
    WHERE assigned_agent_id = ${agentId}
      AND pii_deleted_at IS NULL
      AND COALESCE(opted_out, false) = false
    ORDER BY last_message_at DESC NULLS LAST
    LIMIT ${limit}
  `)) as unknown as Row[];
  return rows.map((r) => ({
    leadId: r.id,
    phone: r.phone,
    name: r.name,
    qualificationStatus: r.qualification_status,
    areaPreference: r.area_preference,
    bedrooms: r.bedrooms,
    budgetMax: r.budget_max,
    lastMessageAt: r.last_message_at,
    escalated: r.escalated,
  }));
}

async function loadMyViewingsToday(db: Database, agentId: string): Promise<MyViewing[]> {
  type Row = {
    id: string;
    scheduled_at: string;
    status: string;
    lead_phone: string;
    lead_name: string | null;
    listing_title: string;
    listing_area: string;
  };
  const rows = (await db.execute<Row>(sql`
    SELECT v.id, v.scheduled_at, v.status,
           l.phone AS lead_phone, l.name AS lead_name,
           li.title AS listing_title, li.area AS listing_area
    FROM viewings v
    JOIN leads l ON l.id = v.lead_id
    JOIN listings li ON li.id = v.listing_id
    WHERE v.agent_id = ${agentId}
      AND v.scheduled_at::date >= current_date
      AND v.scheduled_at::date <= current_date + interval '7 days'
      AND v.status IN ('proposed','confirmed')
    ORDER BY v.scheduled_at ASC
    LIMIT 25
  `)) as unknown as Row[];
  return rows.map((r) => ({
    viewingId: r.id,
    scheduledAt: r.scheduled_at,
    status: r.status,
    leadPhone: r.lead_phone,
    leadName: r.lead_name,
    listingTitle: r.listing_title,
    listingArea: r.listing_area,
  }));
}

function mePage(
  user: BrokerageMembership,
  linked: LinkedAgent | null,
  leads: MyLead[],
  viewings: MyViewing[],
): string {
  const slugEnc = encodeURIComponent(user.brokerageSlug);
  const firstName = user.email?.split("@")[0] ?? "agent";
  const greeting = greetingFor(new Date());
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>My day · ${escapeHtml(user.brokerageName)} · Thretrix</title>
  <style>
    :root { --brand:#0B4A3A; --brand-soft:#cfe0d9; --brand-tint:#e8efeb; --accent:#D4623E;
      --bg:#f7f5f0; --card:#fff; --line:#e3ddd0; --fg:#1f2a26; --fg-soft:#3a4842; --muted:#6a7570;
      --warn:#8a4a1d; --warn-bg:#f7e7d8; --ok:#0B4A3A; --ok-bg:#e8f3ed; }
    *,*::before,*::after { box-sizing: border-box; }
    body { margin:0; min-height:100vh; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
      background:var(--bg); color:var(--fg); padding:20px; }
    .container { max-width:920px; margin:0 auto; }
    .topbar { display:flex; align-items:center; justify-content:space-between; margin-bottom:18px; }
    .brand { font-size:13px; font-weight:700; color:var(--brand); letter-spacing:0.03em; text-transform:uppercase; }
    .logout-form { display:inline; }
    .logout-form button { background:none; border:1px solid var(--line); color:var(--muted);
      padding:6px 12px; border-radius:6px; font-size:12px; cursor:pointer; font-family:inherit; }
    .logout-form button:hover { background:var(--card); color:var(--brand); border-color:var(--brand-soft); }
    h1 { font-size:28px; margin:0 0 4px; letter-spacing:-0.02em; }
    .lede { color:var(--muted); font-size:14px; margin:0 0 24px; }
    .card { background:var(--card); border-radius:14px; box-shadow:0 4px 16px rgba(11,74,58,0.05); padding:22px; margin-bottom:18px; }
    h2 { font-size:16px; margin:0 0 14px; font-weight:600; }
    .quick-actions { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-bottom:18px; }
    .quick-actions a { display:flex; align-items:center; gap:8px; padding:12px 14px; background:var(--card);
      border-radius:10px; border:1px solid var(--line); text-decoration:none; color:var(--fg);
      font-size:13px; font-weight:500; transition:all 120ms; }
    .quick-actions a:hover { border-color:var(--brand-soft); background:var(--brand-tint); color:var(--brand); }
    .quick-actions .ico { font-size:18px; color:var(--brand); width:24px; text-align:center; }
    .empty { padding:32px 16px; text-align:center; color:var(--muted); font-size:14px; }
    .empty strong { display:block; color:var(--fg-soft); font-size:15px; margin-bottom:4px; }
    table { width:100%; border-collapse:collapse; }
    th { text-align:left; font-size:11px; text-transform:uppercase; letter-spacing:0.06em;
      color:var(--muted); padding:6px 8px 10px; border-bottom:1px solid var(--line); font-weight:600; }
    td { padding:12px 8px; border-bottom:1px solid var(--line); font-size:13px; vertical-align:middle; }
    tr:last-child td { border-bottom:none; }
    tr.row-link { cursor:pointer; }
    tr.row-link:hover td { background:var(--brand-tint); }
    .status-badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:10px; font-weight:600;
      text-transform:uppercase; letter-spacing:0.04em; }
    .status-new { background:#e3ddd0; color:var(--fg-soft); }
    .status-qualifying { background:#f7e7d8; color:var(--warn); }
    .status-qualified, .status-confirmed, .status-won, .status-booked { background:var(--ok-bg); color:var(--ok); }
    .status-disqualified, .status-lost { background:#fdecec; color:#8a1d1d; }
    .status-viewing_requested, .status-proposed { background:var(--brand-tint); color:var(--brand); }
    .escalated { color:var(--accent); font-size:11px; font-weight:600; margin-left:4px; }
    .notice { padding:16px 18px; border-radius:10px; background:var(--warn-bg); border:1px solid #e9c89a;
      color:var(--warn); font-size:14px; margin-bottom:18px; }
    .notice strong { display:block; margin-bottom:4px; font-size:15px; color:#5a3210; }
    .notice a { color:var(--warn); text-decoration:underline; }
    .role-pill { display:inline-block; padding:2px 8px; border-radius:999px; background:var(--brand-tint);
      color:var(--brand); font-size:11px; font-weight:600; letter-spacing:0.04em; }
    .when-pill { display:inline-block; padding:2px 7px; border-radius:6px; background:var(--brand-soft);
      color:var(--brand); font-size:11px; font-weight:600; }
    .lang-list { display:inline; color:var(--muted); font-size:12px; margin-left:6px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="topbar">
      <div class="brand">${escapeHtml(user.brokerageName)}</div>
      <form class="logout-form" method="POST" action="/logout"><button type="submit">Sign out</button></form>
    </div>
    <h1>${greeting}${linked ? `, ${escapeHtml(linked.name.split(" ")[0] ?? firstName)}` : ""}</h1>
    <p class="lede">
      ${
        user.role === "observer"
          ? "You have read-only access. Use the overview to see brokerage metrics."
          : linked
            ? "Here's what's on your plate today."
            : "Your account isn't linked to an agent profile yet."
      }
      <span class="role-pill">${user.role}</span>
    </p>

    ${renderObserverNotice(user, slugEnc)}
    ${renderNotLinkedNotice(linked, user, slugEnc)}

    ${linked ? renderQuickActions(slugEnc) : ""}

    <div class="card">
      <h2>Viewings — next 7 days</h2>
      ${renderViewings(viewings)}
    </div>

    <div class="card">
      <h2>My leads</h2>
      ${renderLeads(leads, slugEnc)}
    </div>
  </div>
</body>
</html>`;
}

function renderObserverNotice(user: BrokerageMembership, slugEnc: string): string {
  if (user.role !== "observer") return "";
  return `<div class="notice">
    <strong>Observer access</strong>
    You can view metrics and leads but can't edit anything.
    <a href="/dashboard/${slugEnc}">Open the overview</a>.
  </div>`;
}

function renderNotLinkedNotice(
  linked: LinkedAgent | null,
  user: BrokerageMembership,
  slugEnc: string,
): string {
  if (linked || user.role === "observer") return "";
  return `<div class="notice">
    <strong>Account not linked to an agent profile</strong>
    Your login (${escapeHtml(user.email ?? "")}) doesn't match any agent in this brokerage.
    Ask your admin to either update an agent's email to match yours, or invite you again
    with the same email used on the agent profile. Until then this page is empty.
    <br><br><a href="/dashboard/${slugEnc}">Back to overview</a>.
  </div>`;
}

function renderQuickActions(slugEnc: string): string {
  return `<div class="quick-actions">
    <a href="/dashboard/${slugEnc}/escalations"><span class="ico">!</span>Escalations</a>
    <a href="/dashboard/${slugEnc}/listings"><span class="ico">⌂</span>Browse listings</a>
    <a href="/dashboard/${slugEnc}"><span class="ico">▦</span>Brokerage overview</a>
  </div>`;
}

function renderViewings(viewings: MyViewing[]): string {
  if (viewings.length === 0) {
    return `<div class="empty"><strong>Nothing scheduled.</strong>No viewings in the next 7 days.</div>`;
  }
  const rows = viewings
    .map((v) => {
      const when = formatViewingTime(v.scheduledAt);
      return `<tr>
        <td><span class="when-pill">${escapeHtml(when)}</span></td>
        <td><strong>${escapeHtml(v.listingTitle)}</strong><br><span class="lang-list">${escapeHtml(v.listingArea)}</span></td>
        <td>${escapeHtml(v.leadName ?? v.leadPhone)}</td>
        <td><span class="status-badge status-${v.status}">${v.status}</span></td>
      </tr>`;
    })
    .join("");
  return `<table>
    <thead><tr><th>When</th><th>Property</th><th>Lead</th><th>Status</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderLeads(leads: MyLead[], slugEnc: string): string {
  if (leads.length === 0) {
    return `<div class="empty"><strong>No leads assigned to you.</strong>New leads get auto-assigned via round-robin when a booking is requested.</div>`;
  }
  const rows = leads
    .map((l) => {
      const href = `/dashboard/${slugEnc}/leads/${encodeURIComponent(l.phone)}`;
      const budget = l.budgetMax ? `AED ${Number(l.budgetMax).toLocaleString("en-GB")}` : "—";
      const escalated = l.escalated ? `<span class="escalated">⚠ ESCALATED</span>` : "";
      return `<tr class="row-link" onclick="location.href='${href}'">
        <td><strong>${escapeHtml(l.name ?? l.phone)}</strong>${escalated}<br><span class="lang-list">${escapeHtml(l.phone)}</span></td>
        <td>${escapeHtml(l.areaPreference ?? "—")} ${l.bedrooms ? `· ${escapeHtml(l.bedrooms)}` : ""}</td>
        <td>${escapeHtml(budget)}</td>
        <td><span class="status-badge status-${l.qualificationStatus}">${l.qualificationStatus}</span></td>
        <td><span class="lang-list">${formatRelative(l.lastMessageAt)}</span></td>
      </tr>`;
    })
    .join("");
  return `<table>
    <thead><tr><th>Lead</th><th>Looking for</th><th>Budget</th><th>Status</th><th>Last msg</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function greetingFor(d: Date): string {
  const h = d.getUTCHours() + 4; // Dubai = UTC+4
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function formatViewingTime(iso: string): string {
  try {
    const d = new Date(iso);
    const day = d.toLocaleDateString("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      timeZone: "Asia/Dubai",
    });
    const t = d.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Asia/Dubai",
    });
    return `${day} · ${t}`;
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

function formatRelative(iso: string): string {
  try {
    const ms = Date.now() - new Date(iso).getTime();
    const m = Math.floor(ms / 60000);
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const days = Math.floor(h / 24);
    return `${days}d ago`;
  } catch {
    return iso.slice(0, 10);
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
