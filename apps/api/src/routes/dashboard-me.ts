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
import { raw } from "hono/html";
import type { BrokerageMembership } from "../lib/auth";
import type { DashboardEnv } from "../lib/auth-middleware";
import {
  type OperatorLocale,
  bidiIsolate,
  formatAed,
  formatDateTime,
  formatRelative,
  statusLabel,
  t,
} from "../lib/i18n";
import { localeFromContext } from "../lib/i18n-hono";
import { localeSwitcherHtml, pageShell } from "../lib/layout";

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

    const locale = localeFromContext(c);
    const linkedAgent = await loadLinkedAgent(deps.db, user.brokerageId, user.userId);
    const myLeads = linkedAgent ? await loadMyLeads(deps.db, linkedAgent.agentId, 20) : [];
    const myViewings = linkedAgent ? await loadMyViewingsToday(deps.db, linkedAgent.agentId) : [];

    return c.html(mePage(user, linkedAgent, myLeads, myViewings, locale));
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

// Phase 7: rendered through pageShell — lang/dir from the operator locale,
// catalogue strings, logical CSS only, Latin runs bidi-isolated so phones
// and listing titles don't visually reorder inside the RTL page.
const ME_CSS = `
  :root { --brand-soft:#cfe0d9; --brand-tint:#e8efeb; --accent:#D4623E;
    --warn:#8a4a1d; --warn-bg:#f7e7d8; --ok:#0B4A3A; --ok-bg:#e8f3ed; }
  body { padding: 20px; }
  .container { max-width: 920px; margin-inline: auto; }
  .topbar { display:flex; align-items:center; justify-content:space-between; margin-block-end:18px; }
  .brand { font-size:13px; font-weight:700; color:var(--brand); letter-spacing:0.03em; text-transform:uppercase; }
  .logout-form { display:inline; }
  .logout-form button { background:none; border:1px solid var(--line); color:var(--ink-faint);
    padding-block:6px; padding-inline:12px; border-radius:6px; font-size:12px; cursor:pointer; }
  .logout-form button:hover { background:var(--surface); color:var(--brand); border-color:var(--brand-soft); }
  h1 { font-size:28px; margin:0; margin-block-end:4px; letter-spacing:-0.02em; }
  .lede { color:var(--ink-faint); font-size:14px; margin:0; margin-block-end:24px; }
  .card { background:var(--surface); border-radius:var(--radius-lg); box-shadow:0 4px 16px rgba(11,74,58,0.05);
    padding:22px; margin-block-end:18px; }
  h2 { font-size:16px; margin:0; margin-block-end:14px; font-weight:600; }
  .quick-actions { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-block-end:18px; }
  .quick-actions a { display:flex; align-items:center; gap:8px; padding-block:12px; padding-inline:14px;
    background:var(--surface); border-radius:10px; border:1px solid var(--line); text-decoration:none;
    color:var(--ink); font-size:13px; font-weight:500; transition:all 120ms; }
  .quick-actions a:hover { border-color:var(--brand-soft); background:var(--brand-tint); color:var(--brand); }
  .quick-actions .ico { font-size:18px; color:var(--brand); width:24px; text-align:center; }
  .empty { padding-block:32px; padding-inline:16px; text-align:center; color:var(--ink-faint); font-size:14px; }
  .empty strong { display:block; color:var(--ink-soft); font-size:15px; margin-block-end:4px; }
  table { width:100%; border-collapse:collapse; }
  th { text-align:start; font-size:11px; text-transform:uppercase; letter-spacing:0.06em;
    color:var(--ink-faint); padding-block:6px 10px; padding-inline:8px; border-block-end:1px solid var(--line); font-weight:600; }
  td { padding-block:12px; padding-inline:8px; border-block-end:1px solid var(--line); font-size:13px; vertical-align:middle; }
  tr:last-child td { border-block-end:none; }
  tr.row-link { cursor:pointer; }
  tr.row-link:hover td { background:var(--brand-tint); }
  .status-badge { display:inline-block; padding-block:2px; padding-inline:8px; border-radius:999px;
    font-size:10px; font-weight:600; text-transform:uppercase; letter-spacing:0.04em; }
  .status-new { background:#e3ddd0; color:var(--ink-soft); }
  .status-qualifying { background:#f7e7d8; color:var(--warn); }
  .status-qualified, .status-confirmed, .status-won, .status-booked { background:var(--ok-bg); color:var(--ok); }
  .status-disqualified, .status-lost { background:var(--danger-bg); color:var(--danger-ink); }
  .status-viewing_requested, .status-proposed { background:var(--brand-tint); color:var(--brand); }
  .escalated { color:var(--accent); font-size:11px; font-weight:600; margin-inline-start:4px; }
  .notice { padding-block:16px; padding-inline:18px; border-radius:10px; background:var(--warn-bg);
    border:1px solid #e9c89a; color:var(--warn); font-size:14px; margin-block-end:18px; }
  .notice strong { display:block; margin-block-end:4px; font-size:15px; color:#5a3210; }
  .notice a { color:var(--warn); text-decoration:underline; }
  .role-pill { display:inline-block; padding-block:2px; padding-inline:8px; border-radius:999px;
    background:var(--brand-tint); color:var(--brand); font-size:11px; font-weight:600; letter-spacing:0.04em; }
  .when-pill { display:inline-block; padding-block:2px; padding-inline:7px; border-radius:6px;
    background:var(--brand-soft); color:var(--brand); font-size:11px; font-weight:600; }
  .sub { display:inline; color:var(--ink-faint); font-size:12px; margin-inline-start:6px; }
  .locale-switch { text-align:center; font-size:12px; color:var(--ink-faint); margin-block-start:8px; }
  .locale-switch a { color:var(--ink-faint); }
`;

function mePage(
  user: BrokerageMembership,
  linked: LinkedAgent | null,
  leads: MyLead[],
  viewings: MyViewing[],
  locale: OperatorLocale,
) {
  const slugEnc = encodeURIComponent(user.brokerageSlug);
  const firstName = user.email?.split("@")[0] ?? "agent";
  const greeting = greetingFor(new Date(), locale);
  const lede =
    user.role === "observer"
      ? t(locale, "me.ledeObserver")
      : linked
        ? t(locale, "me.ledeLinked")
        : t(locale, "me.ledeNotLinked");
  const body = `<div class="container">
    <div class="topbar">
      <div class="brand">${escapeHtml(user.brokerageName)}</div>
      <form class="logout-form" method="POST" action="/logout"><button type="submit">${t(locale, "common.signOut")}</button></form>
    </div>
    <h1>${greeting}${linked ? `, ${escapeHtml(bidiIsolate(linked.name.split(" ")[0] ?? firstName))}` : ""}</h1>
    <p class="lede">
      ${lede}
      <span class="role-pill">${user.role}</span>
    </p>

    ${renderObserverNotice(user, slugEnc, locale)}
    ${renderNotLinkedNotice(linked, user, slugEnc, locale)}

    ${linked ? renderQuickActions(slugEnc, locale) : ""}

    <div class="card">
      <h2>${t(locale, "me.viewingsHeading")}</h2>
      ${renderViewings(viewings, locale)}
    </div>

    <div class="card">
      <h2>${t(locale, "me.leadsHeading")}</h2>
      ${renderLeads(leads, slugEnc, locale)}
    </div>
    ${localeSwitcherHtml(locale, `/dashboard/${slugEnc}/me`)}
  </div>`;
  return pageShell({
    locale,
    title: `${t(locale, "me.title")} · ${user.brokerageName} · Thretrix`,
    extraCss: ME_CSS,
    body: raw(body),
  });
}

function renderObserverNotice(
  user: BrokerageMembership,
  slugEnc: string,
  locale: OperatorLocale,
): string {
  if (user.role !== "observer") return "";
  return `<div class="notice">
    <strong>${t(locale, "me.observerTitle")}</strong>
    ${t(locale, "me.observerBody")}
    <a href="/dashboard/${slugEnc}">${t(locale, "me.openOverview")}</a>.
  </div>`;
}

function renderNotLinkedNotice(
  linked: LinkedAgent | null,
  user: BrokerageMembership,
  slugEnc: string,
  locale: OperatorLocale,
): string {
  if (linked || user.role === "observer") return "";
  return `<div class="notice">
    <strong>${t(locale, "me.notLinkedTitle")}</strong>
    ${t(locale, "me.notLinkedBody", { email: bidiIsolate(escapeHtml(user.email ?? "")) })}
    <br><br><a href="/dashboard/${slugEnc}">${t(locale, "me.backToOverview")}</a>.
  </div>`;
}

function renderQuickActions(slugEnc: string, locale: OperatorLocale): string {
  return `<div class="quick-actions">
    <a href="/dashboard/${slugEnc}/escalations"><span class="ico">!</span>${t(locale, "me.qaEscalations")}</a>
    <a href="/dashboard/${slugEnc}/listings"><span class="ico">⌂</span>${t(locale, "me.qaListings")}</a>
    <a href="/dashboard/${slugEnc}"><span class="ico">▦</span>${t(locale, "me.qaOverview")}</a>
  </div>`;
}

function renderViewings(viewings: MyViewing[], locale: OperatorLocale): string {
  if (viewings.length === 0) {
    return `<div class="empty"><strong>${t(locale, "me.viewingsEmptyTitle")}</strong>${t(locale, "me.viewingsEmptyBody")}</div>`;
  }
  const rows = viewings
    .map((v) => {
      const when = formatViewingTime(v.scheduledAt, locale);
      return `<tr>
        <td><span class="when-pill">${escapeHtml(when)}</span></td>
        <td><strong>${bidiIsolate(escapeHtml(v.listingTitle))}</strong><br><span class="sub">${bidiIsolate(escapeHtml(v.listingArea))}</span></td>
        <td>${bidiIsolate(escapeHtml(v.leadName ?? v.leadPhone))}</td>
        <td><span class="status-badge status-${v.status}">${statusLabel(locale, v.status)}</span></td>
      </tr>`;
    })
    .join("");
  return `<table>
    <thead><tr><th>${t(locale, "me.thWhen")}</th><th>${t(locale, "me.thProperty")}</th><th>${t(locale, "me.thLead")}</th><th>${t(locale, "me.thStatus")}</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderLeads(leads: MyLead[], slugEnc: string, locale: OperatorLocale): string {
  if (leads.length === 0) {
    return `<div class="empty"><strong>${t(locale, "me.leadsEmptyTitle")}</strong>${t(locale, "me.leadsEmptyBody")}</div>`;
  }
  const rows = leads
    .map((l) => {
      const href = `/dashboard/${slugEnc}/leads/${encodeURIComponent(l.phone)}`;
      const budget = l.budgetMax ? bidiIsolate(formatAed(Number(l.budgetMax), locale)) : "—";
      const escalated = l.escalated
        ? `<span class="escalated">${t(locale, "me.escalated")}</span>`
        : "";
      return `<tr class="row-link" onclick="location.href='${href}'">
        <td><strong>${bidiIsolate(escapeHtml(l.name ?? l.phone))}</strong>${escalated}<br><span class="sub">${bidiIsolate(escapeHtml(l.phone))}</span></td>
        <td>${bidiIsolate(escapeHtml(l.areaPreference ?? "—"))} ${l.bedrooms ? `· ${escapeHtml(l.bedrooms)}` : ""}</td>
        <td>${budget}</td>
        <td><span class="status-badge status-${l.qualificationStatus}">${statusLabel(locale, l.qualificationStatus)}</span></td>
        <td><span class="sub">${formatRelative(l.lastMessageAt, locale)}</span></td>
      </tr>`;
    })
    .join("");
  return `<table>
    <thead><tr><th>${t(locale, "me.thLead")}</th><th>${t(locale, "me.thLookingFor")}</th><th>${t(locale, "me.thBudget")}</th><th>${t(locale, "me.thStatus")}</th><th>${t(locale, "me.thLastMsg")}</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function greetingFor(d: Date, locale: OperatorLocale): string {
  const h = d.getUTCHours() + 4; // Dubai = UTC+4
  if (h < 12) return t(locale, "me.goodMorning");
  if (h < 17) return t(locale, "me.goodAfternoon");
  return t(locale, "me.goodEvening");
}

function formatViewingTime(iso: string, locale: OperatorLocale): string {
  try {
    const d = new Date(iso);
    return formatDateTime(d, locale);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
