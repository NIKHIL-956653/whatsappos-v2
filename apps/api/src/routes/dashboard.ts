import { type Database, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { Hono } from "hono";
import { type DashboardEnv, type Role, requireRole } from "../lib/auth-middleware";
import { parseCsvAsRecords } from "../lib/csv-parse";
import { bidiIsolate, dirFor, formatAed, formatDateTime, statusLabel, t } from "../lib/i18n";
import { currentLocale, operatorLocaleMiddleware } from "../lib/i18n-hono";
import {
  type ImportPreview,
  REQUIRED_HEADERS,
  ROW_LIMIT,
  commitImport,
  prepareImport,
} from "../lib/listing-import";

export interface DashboardRouteDeps {
  db: Database;
  log: Logger;
}

/**
 * Mobile-first read-only dashboard at GET /dashboard/:slug. Pilot 1 has
 * slug-only "auth" — anyone with the URL can view the brokerage's metrics.
 * Production needs proper auth (deferred to pilot 2). The dashboard renders
 * server-side so no anon-key Supabase client is ever shipped to the browser.
 *
 * Single page, no client-side JS, inline CSS. Cards: leak rate, leads
 * today, viewings today, recovered leads, cost today. Plus a 14-day mini-
 * trend of leak rate from the daily_reports table.
 */
export function createDashboardRoute(deps: DashboardRouteDeps): Hono<DashboardEnv> {
  const route = new Hono<DashboardEnv>();

  // Phase 7: resolve the operator locale once per request; every render
  // helper below reads it via currentLocale() instead of threading a
  // parameter through 55 function signatures.
  route.use("/dashboard/*", operatorLocaleMiddleware);

  // Phase 2d: admin-only gates on every mutation route. Agents and observers
  // who hit these get a 403 page (rendered by requireRole). The overview GET
  // stays open to all roles, but agents get redirected to /me below.
  route.post("/dashboard/:slug/ai-pause", requireRole("admin"));
  route.get("/dashboard/:slug/agents/new", requireRole("admin"));
  route.post("/dashboard/:slug/agents", requireRole("admin"));
  route.get("/dashboard/:slug/agents/:id/edit", requireRole("admin"));
  route.post("/dashboard/:slug/agents/:id", requireRole("admin"));
  route.get("/dashboard/:slug/listings/new", requireRole("admin"));
  route.post("/dashboard/:slug/listings", requireRole("admin"));
  route.get("/dashboard/:slug/listings/import", requireRole("admin"));
  route.post("/dashboard/:slug/listings/import", requireRole("admin"));
  route.get("/dashboard/:slug/listings/import-template.csv", requireRole("admin"));
  route.get("/dashboard/:slug/listings/:id/edit", requireRole("admin"));
  route.post("/dashboard/:slug/listings/:id", requireRole("admin"));
  route.get("/dashboard/:slug/off-plan/new", requireRole("admin"));
  route.post("/dashboard/:slug/off-plan", requireRole("admin"));
  route.get("/dashboard/:slug/off-plan/:id/edit", requireRole("admin"));
  route.post("/dashboard/:slug/off-plan/:id", requireRole("admin"));
  route.post("/dashboard/:slug/off-plan/:id/delete", requireRole("admin"));
  route.get("/dashboard/:slug/eois", requireRole("admin"));
  route.post("/dashboard/:slug/eois/:id", requireRole("admin"));
  route.get("/dashboard/:slug/eois/export.csv", requireRole("admin"));
  route.post("/dashboard/:slug/viewings/:id/mark-completed", requireRole("admin", "agent"));
  route.post("/dashboard/:slug/viewings/:id/mark-no-show", requireRole("admin", "agent"));
  route.get("/dashboard/:slug/settings", requireRole("admin"));
  route.post("/dashboard/:slug/settings", requireRole("admin"));
  route.get("/dashboard/:slug/activity", requireRole("admin"));

  route.get("/dashboard/:slug", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    // Agents land on their personal view; admin + observer get the overview.
    if (user.role === "agent" && slug === user.brokerageSlug) {
      return c.redirect(`/dashboard/${encodeURIComponent(slug)}/me`, 303);
    }
    const q = (c.req.query("q") ?? "").trim();
    const filter = (c.req.query("filter") ?? "").trim();
    const summary = await loadSummary(deps.db, slug, q, filter);
    if (!summary) {
      return c.html(notFoundPage(slug), 404);
    }
    return c.html(dashboardHtml(summary, isDevMode(c.req.raw), user.role));
  });

  // Toggle the brokerage AI pause flag. Used as the emergency stop button.
  // Writes an audit_log entry on every flip so we have a permanent record of
  // WHO paused/resumed the AI and WHEN — compliance + traceability for
  // brokerage admins reviewing system behavior after an incident.
  route.post("/dashboard/:slug/ai-pause", async (c) => {
    const user = c.get("user");
    const slug = c.req.param("slug");
    if (slug !== user.brokerageSlug) {
      return c.redirect(`/dashboard/${encodeURIComponent(user.brokerageSlug)}`, 303);
    }
    const form = await c.req.formData();
    const action = String(form.get("action") ?? "");
    const reason = String(form.get("reason") ?? "manual");
    const newValue = action === "pause";
    await deps.db.execute(
      sql`UPDATE brokerages
          SET ai_paused = ${newValue},
              ai_paused_reason = ${newValue ? reason : null},
              ai_paused_at = ${newValue ? sql`now()` : sql`NULL`}
          WHERE id = ${user.brokerageId}`,
    );
    await deps.db.execute(sql`
      INSERT INTO audit_log (brokerage_id, actor, event_type, metadata)
      VALUES (
        ${user.brokerageId},
        ${user.userId},
        ${newValue ? "ai_paused" : "ai_resumed"},
        ${sql`${JSON.stringify({ reason, actor_email: user.email, role: user.role })}::jsonb`}
      )
    `);
    deps.log.info("dashboard ai-pause toggled", {
      slug,
      paused: newValue,
      reason,
      actor: user.email,
    });
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}`, 303);
  });

  // Toggle developer mode. Stored as a cookie so it persists across pages.
  route.post("/dashboard/:slug/dev-mode", async (c) => {
    const slug = c.req.param("slug");
    const form = await c.req.formData();
    const enable = form.get("enable") === "1";
    const ret = String(form.get("return") ?? `/dashboard/${encodeURIComponent(slug)}`);
    c.header(
      "Set-Cookie",
      `dev_mode=${enable ? "1" : "0"}; Path=/; Max-Age=${enable ? 60 * 60 * 24 * 30 : 0}; SameSite=Lax`,
    );
    return c.redirect(ret, 303);
  });

  // Add agent form + handler.
  route.get("/dashboard/:slug/agents/new", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    return c.html(agentFormHtml(brok, isDevMode(c.req.raw), null, null));
  });

  route.post("/dashboard/:slug/agents", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await createAgent(deps.db, brok.id, form);
    if (error) return c.html(agentFormHtml(brok, isDevMode(c.req.raw), error, null), 400);
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/agents?ok=agent-created`, 303);
  });

  // Edit agent form + handler.
  route.get("/dashboard/:slug/agents/:id/edit", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const agent = await loadAgentForEdit(deps.db, brok.id, id);
    if (!agent) return c.html(notFoundPage(slug), 404);
    return c.html(agentFormHtml(brok, isDevMode(c.req.raw), null, agent));
  });

  route.post("/dashboard/:slug/agents/:id", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await updateAgent(deps.db, brok.id, id, form);
    if (error) {
      const agent = await loadAgentForEdit(deps.db, brok.id, id);
      return c.html(agentFormHtml(brok, isDevMode(c.req.raw), error, agent), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/agents?ok=agent-updated`, 303);
  });

  // Add listing form + handler.
  route.get("/dashboard/:slug/listings/new", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const agents = await loadAgentOptions(deps.db, brok.id);
    return c.html(listingFormHtml(brok, agents, isDevMode(c.req.raw), null, null));
  });

  route.post("/dashboard/:slug/listings", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await createListing(deps.db, brok.id, form);
    if (error) {
      const agents = await loadAgentOptions(deps.db, brok.id);
      return c.html(listingFormHtml(brok, agents, isDevMode(c.req.raw), error, null), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/listings?ok=listing-created`, 303);
  });

  // CSV import — page (form), submit (parse + dry-run preview + optional commit),
  // and template download. Per CLAUDE.md MUST broker-fit gap "Listing CSV import".
  route.get("/dashboard/:slug/listings/import", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    return c.html(listingsImportHtml(brok, isDevMode(c.req.raw), null, null));
  });

  route.post("/dashboard/:slug/listings/import", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const file = form.get("csv_file") as unknown as { text: () => Promise<string> } | null;
    const dryRun = form.get("dry_run") === "on" || form.get("dry_run") === "1";
    if (!file || typeof file.text !== "function") {
      return c.html(
        listingsImportHtml(brok, isDevMode(c.req.raw), "Pick a CSV file to upload.", null),
        400,
      );
    }
    const csvText = await file.text();
    const { header, records } = parseCsvAsRecords(csvText);
    const prep = await prepareImport(deps.db, brok.id, records, header);
    if (!prep.ok) {
      return c.html(listingsImportHtml(brok, isDevMode(c.req.raw), prep.reason, null), 400);
    }
    let inserted = 0;
    if (!dryRun && prep.preview.insertable.length > 0) {
      inserted = await commitImport(deps.db, brok.id, prep.preview.insertable);
    }
    return c.html(
      listingsImportHtml(brok, isDevMode(c.req.raw), null, {
        preview: prep.preview,
        dryRun,
        inserted,
      }),
    );
  });

  route.get("/dashboard/:slug/listings/import-template.csv", (c) => {
    // Inlined so we don't have to read from disk at request time.
    const body = LISTINGS_IMPORT_TEMPLATE_CSV;
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", 'attachment; filename="listings-import-template.csv"');
    return c.body(body);
  });

  // Edit listing form + handler.
  route.get("/dashboard/:slug/listings/:id/edit", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const [agents, listing] = await Promise.all([
      loadAgentOptions(deps.db, brok.id),
      loadListingForEdit(deps.db, brok.id, id),
    ]);
    if (!listing) return c.html(notFoundPage(slug), 404);
    return c.html(listingFormHtml(brok, agents, isDevMode(c.req.raw), null, listing));
  });

  route.post("/dashboard/:slug/listings/:id", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await updateListing(deps.db, brok.id, id, form);
    if (error) {
      const [agents, listing] = await Promise.all([
        loadAgentOptions(deps.db, brok.id),
        loadListingForEdit(deps.db, brok.id, id),
      ]);
      return c.html(listingFormHtml(brok, agents, isDevMode(c.req.raw), error, listing), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/listings?ok=listing-updated`, 303);
  });

  // Settings.
  route.get("/dashboard/:slug/settings", async (c) => {
    const slug = c.req.param("slug");
    const data = await loadSettings(deps.db, slug);
    if (!data) return c.html(notFoundPage(slug), 404);
    const ok = c.req.query("ok") ?? null;
    return c.html(settingsHtml(data, isDevMode(c.req.raw), null, ok));
  });

  route.post("/dashboard/:slug/settings", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await updateSettings(deps.db, brok.id, form);
    if (error) {
      const data = await loadSettings(deps.db, slug);
      if (!data) return c.notFound();
      return c.html(settingsHtml(data, isDevMode(c.req.raw), error, null), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/settings?ok=settings-saved`, 303);
  });

  // Escalation queue — leads currently flagged as escalated, sorted by recency.
  route.get("/dashboard/:slug/escalations", async (c) => {
    const slug = c.req.param("slug");
    const data = await loadEscalations(deps.db, slug);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(escalationsHtml(data, isDevMode(c.req.raw), c.get("user").role));
  });

  // Admin Activity page — surfaces every privilege-elevated action that has
  // been written to `audit_log` (PII deletion, AI pause/resume, cost cap
  // hits, member invites + role changes, broker setting changes). Read-only;
  // filter by event_type via ?event=…
  route.get("/dashboard/:slug/activity", async (c) => {
    const slug = c.req.param("slug");
    const event = (c.req.query("event") ?? "").trim();
    const data = await loadActivity(deps.db, slug, event);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(activityHtml(data, isDevMode(c.req.raw), c.get("user").role));
  });

  // Lead detail — profile, chat history, viewings.
  route.get("/dashboard/:slug/leads/:phone", async (c) => {
    const slug = c.req.param("slug");
    const phone = decodeURIComponent(c.req.param("phone"));
    const data = await loadLeadDetail(deps.db, slug, phone);
    if (!data) return c.html(notFoundPage(slug), 404);

    let analysis: { text: string; generatedAt: Date; cached: boolean } | null = null;
    let analysisError: string | null = null;
    if (c.req.query("analyse") === "1") {
      try {
        const { analyseLead } = await import("@whatsappos/worker/lib/analyse-lead");
        analysis = await analyseLead({
          db: deps.db,
          brokerageId: data.brokerageId,
          leadId: data.leadId,
          log: deps.log,
        });
      } catch (err) {
        analysisError = err instanceof Error ? err.message : String(err);
        deps.log.warn("analyse-lead failed", { phone, err: analysisError });
      }
    }

    // Operator live-translation (Phase 7): ?translate=1 renders each message
    // with a translation into the operator's locale. Cached per message in
    // messages.translations; one batched Haiku call covers the rest. Fail-open:
    // a failed call still renders the thread, just without translations.
    let translations: Record<string, string> | null = null;
    if (c.req.query("translate") === "1") {
      try {
        const { mergeTranslations, translateThread } = await import(
          "@whatsappos/worker/lib/translate-thread"
        );
        const target = currentLocale();
        const fresh = await translateThread(deps.db, deps.log, {
          brokerageId: data.brokerageId,
          conversationId: data.conversationId,
          messages: data.messages,
          target,
        });
        translations = mergeTranslations(data.messages, target, fresh);
      } catch (err) {
        translations = {};
        deps.log.warn("translate-thread failed", {
          phone,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return c.html(
      leadDetailHtml(
        data,
        isDevMode(c.req.raw),
        analysis,
        analysisError,
        c.get("user").role,
        translations,
      ),
    );
  });

  // Agents read-only list.
  route.get("/dashboard/:slug/agents", async (c) => {
    const slug = c.req.param("slug");
    const q = (c.req.query("q") ?? "").trim();
    const ok = c.req.query("ok") ?? null;
    const data = await loadAgentsList(deps.db, slug, q);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(agentsHtml(data, isDevMode(c.req.raw), ok, c.get("user").role));
  });

  // Listings read-only list.
  route.get("/dashboard/:slug/listings", async (c) => {
    const slug = c.req.param("slug");
    const q = (c.req.query("q") ?? "").trim();
    const tx = (c.req.query("tx") ?? "").trim();
    const area = (c.req.query("area") ?? "").trim();
    const ok = c.req.query("ok") ?? null;
    const data = await loadListingsList(deps.db, slug, q, tx, area);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(listingsHtml(data, isDevMode(c.req.raw), ok, c.get("user").role));
  });

  // ── Off-plan projects ────────────────────────────────────────────────
  // Distinct inventory from `listings` — pre-launch / under-construction
  // developer projects. Brokers upload PDF brochures here; the bot sends
  // them via send_brochures during the off-plan qualification flow.

  route.get("/dashboard/:slug/off-plan", async (c) => {
    const slug = c.req.param("slug");
    const q = (c.req.query("q") ?? "").trim();
    const status = (c.req.query("status") ?? "").trim();
    const ok = c.req.query("ok") ?? null;
    const data = await loadOffPlanList(deps.db, slug, q, status);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(offPlanListHtml(data, isDevMode(c.req.raw), ok, c.get("user").role));
  });

  route.get("/dashboard/:slug/off-plan/new", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    return c.html(offPlanFormHtml(brok, isDevMode(c.req.raw), null, null));
  });

  route.post("/dashboard/:slug/off-plan", async (c) => {
    const slug = c.req.param("slug");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const result = await createOffPlan(deps.db, brok.id, form);
    if ("error" in result) {
      return c.html(offPlanFormHtml(brok, isDevMode(c.req.raw), result.error, null), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/off-plan?ok=off-plan-created`, 303);
  });

  route.get("/dashboard/:slug/off-plan/:id/edit", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const proj = await loadOffPlanForEdit(deps.db, brok.id, id);
    if (!proj) return c.html(notFoundPage(slug), 404);
    return c.html(offPlanFormHtml(brok, isDevMode(c.req.raw), null, proj));
  });

  route.post("/dashboard/:slug/off-plan/:id", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await updateOffPlan(deps.db, brok.id, id, form);
    if (error) {
      const proj = await loadOffPlanForEdit(deps.db, brok.id, id);
      return c.html(offPlanFormHtml(brok, isDevMode(c.req.raw), error, proj), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/off-plan?ok=off-plan-updated`, 303);
  });

  route.post("/dashboard/:slug/off-plan/:id/delete", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    await deleteOffPlan(deps.db, brok.id, id);
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/off-plan?ok=off-plan-deleted`, 303);
  });

  // EOI list page — admin sees all captured EOIs across all off-plan
  // projects. Filter tabs by status, click row to edit (mark submitted, tick
  // Emirates ID collected, etc.), CSV export to hand to developer.
  route.get("/dashboard/:slug/eois", async (c) => {
    const slug = c.req.param("slug");
    const status = (c.req.query("status") ?? "").trim();
    const ok = c.req.query("ok") ?? null;
    const data = await loadEoiList(deps.db, slug, status);
    if (!data) return c.html(notFoundPage(slug), 404);
    return c.html(eoiListHtml(data, isDevMode(c.req.raw), ok));
  });

  // Inline edit handler — admin updates status / emirates_id_collected /
  // passport_collected / notes from the list page.
  route.post("/dashboard/:slug/eois/:id", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    const form = await c.req.formData();
    const error = await updateEoi(deps.db, brok.id, id, form);
    if (error) {
      const data = await loadEoiList(deps.db, slug, "");
      if (!data) return c.notFound();
      return c.html(eoiListHtml(data, isDevMode(c.req.raw), null, error), 400);
    }
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}/eois?ok=eoi-updated`, 303);
  });

  // Mark a past confirmed viewing as completed. Updates status; does NOT
  // touch leads.no_show_count.
  route.post("/dashboard/:slug/viewings/:id/mark-completed", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    await deps.db.execute(
      sql`UPDATE viewings
          SET status = 'completed', updated_at = now()
          WHERE id = ${id}::uuid AND brokerage_id = ${brok.id}::uuid AND status = 'confirmed'`,
    );
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}?ok=viewing-completed`, 303);
  });

  // Mark a past confirmed viewing as no-show. Increments leads.no_show_count
  // so future scoring / deprioritization logic can use it.
  route.post("/dashboard/:slug/viewings/:id/mark-no-show", async (c) => {
    const slug = c.req.param("slug");
    const id = c.req.param("id");
    const brok = await loadBrokerageHeader(deps.db, slug);
    if (!brok) return c.html(notFoundPage(slug), 404);
    await deps.db.transaction(async (tx) => {
      const rows = (await tx.execute<{ lead_id: string }>(
        sql`UPDATE viewings
            SET status = 'no_show', updated_at = now()
            WHERE id = ${id}::uuid AND brokerage_id = ${brok.id}::uuid AND status = 'confirmed'
            RETURNING lead_id`,
      )) as unknown as Array<{ lead_id: string }>;
      const leadId = rows[0]?.lead_id;
      if (leadId) {
        await tx.execute(
          sql`UPDATE leads SET no_show_count = COALESCE(no_show_count, 0) + 1
              WHERE id = ${leadId}::uuid`,
        );
      }
    });
    return c.redirect(`/dashboard/${encodeURIComponent(slug)}?ok=viewing-no-show`, 303);
  });

  // CSV export — all EOIs (or filtered by ?status=). Includes the
  // brokerage's RERA permit so the broker can hand the file to the
  // developer's launch team without further editing.
  route.get("/dashboard/:slug/eois/export.csv", async (c) => {
    const slug = c.req.param("slug");
    const status = (c.req.query("status") ?? "").trim();
    const csv = await buildEoiCsv(deps.db, slug, status);
    if (csv === null) return c.html(notFoundPage(slug), 404);
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header(
      "Content-Disposition",
      `attachment; filename="eois-${slug}-${status || "all"}-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    return c.body(csv);
  });

  return route;
}

function isDevMode(req: Request): boolean {
  const cookie = req.headers.get("cookie") ?? "";
  return /(?:^|;\s*)dev_mode=1\b/.test(cookie);
}

interface BrokerageHeader {
  id: string;
  name: string;
  slug: string;
  aiPaused: boolean;
}

async function loadBrokerageHeader(db: Database, slug: string): Promise<BrokerageHeader | null> {
  const rows = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!rows[0]) return null;
  return {
    id: String(rows[0].id),
    name: String(rows[0].name),
    slug,
    aiPaused: Boolean(rows[0].ai_paused),
  };
}

async function loadAgentOptions(
  db: Database,
  brokerageId: string,
): Promise<Array<{ id: string; name: string }>> {
  const rows = (await db.execute<{ id: string; name: string }>(
    sql`SELECT id, name FROM agents WHERE brokerage_id = ${brokerageId} AND active = true ORDER BY name`,
  )) as unknown as Array<{ id: string; name: string }>;
  return rows.map((r) => ({ id: String(r.id), name: String(r.name) }));
}

interface AgentEditRow {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  slackUserId: string | null;
  languages: string[];
  active: boolean;
}

async function loadAgentForEdit(
  db: Database,
  brokerageId: string,
  agentId: string,
): Promise<AgentEditRow | null> {
  const rows = (await db.execute<{
    id: string;
    name: string;
    phone: string;
    email: string | null;
    slack_user_id: string | null;
    languages: string[] | null;
    active: boolean;
  }>(
    sql`SELECT id, name, phone, email, slack_user_id, languages, active
        FROM agents WHERE id = ${agentId}::uuid AND brokerage_id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<Record<string, unknown>>;
  const r = rows[0];
  if (!r) return null;
  return {
    id: String(r.id),
    name: String(r.name),
    phone: String(r.phone),
    email: (r.email as string | null) ?? null,
    slackUserId: (r.slack_user_id as string | null) ?? null,
    languages: Array.isArray(r.languages) ? (r.languages as string[]) : [],
    active: Boolean(r.active),
  };
}

async function updateAgent(
  db: Database,
  brokerageId: string,
  agentId: string,
  form: FormData,
): Promise<string | null> {
  const name = String(form.get("name") ?? "").trim();
  const phone = String(form.get("phone") ?? "").trim();
  const email = String(form.get("email") ?? "").trim() || null;
  const slackUserId = String(form.get("slack_user_id") ?? "").trim() || null;
  const langs = form.getAll("languages").map((v) => String(v));
  const active = form.get("active") === "on" || form.get("active") === "1";
  if (!name || !phone) return "Name and phone are required.";
  if (!langs.length) langs.push("en");
  try {
    await db.execute(
      sql`UPDATE agents
          SET name = ${name}, phone = ${phone}, email = ${email}, slack_user_id = ${slackUserId},
              languages = ${sql.raw(`ARRAY[${langs.map((l) => `'${l.replace(/'/g, "''")}'`).join(",")}]`)},
              active = ${active},
              inactive_reason = ${active ? null : "manual"},
              inactive_since = ${active ? null : sql`now()`}
          WHERE id = ${agentId}::uuid AND brokerage_id = ${brokerageId}::uuid`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

// ----------------------------------------------------------------------------
// Settings page (brokerage config)
// ----------------------------------------------------------------------------
interface SettingsData {
  brokerageName: string;
  brokerageSlug: string;
  brokerageId: string;
  aiPaused: boolean;
  reraPermit: string | null;
  businessHoursStart: string;
  businessHoursEnd: string;
  businessDays: number[];
  timezone: string;
  defaultLanguage: string;
  consentMode: string;
  reraDisclosureRequired: boolean;
  brokerPhone: string | null;
  brokerSlackUserId: string | null;
  slackLeadsChannelId: string | null;
  slackAdminChannelId: string | null;
  dailyAnthropicSpendCapUsd: number;
  perConversationHourlyCostCapUsd: number;
  costAlertThresholdMultiplier: number;
  agentConfirmationTimeoutMinutesBusiness: number;
  agentConfirmationTimeoutMinutesAfterHours: number;
  // Portal email-bridge (Bayut / Property Finder / Dubizzle / future portals).
  // The slug determines the inbound address brokers forward portal lead
  // emails to: `leads-<slug>@<portalInboundDomain>`. Auto-provisioned to the
  // brokerage's own slug if the admin saves with this field empty.
  portalInboundSlug: string | null;
  portalAutoMessage: boolean;
  portalInboundDomain: string;
  // Notification routing per locked design decision #8 (Slack → WhatsApp
  // transition). Controls where the 4 operator notification flows go:
  // viewing-confirm DMs to agents, lead escalation alerts, PII deletion
  // approvals, broker admin alerts.
  notificationChannel: "slack" | "whatsapp" | "both" | "none";
  // Mortgage advisor handoff (SHOULD broker-fit gap). 40-50% of Dubai
  // buyers finance; configuring a partner unlocks the bot's
  // escalate_to_mortgage_advisor tool.
  mortgagePartnerName: string | null;
  mortgagePartnerPhone: string | null;
  mortgagePartnerIntro: string | null;
}

async function loadSettings(db: Database, slug: string): Promise<SettingsData | null> {
  const rows = (await db.execute<Record<string, unknown>>(
    sql`SELECT id, name, slug, ai_paused, rera_permit,
               business_hours_start::text, business_hours_end::text, business_days, timezone,
               default_language, consent_mode, rera_disclosure_required,
               broker_phone, broker_slack_user_id, slack_leads_channel_id, slack_admin_channel_id,
               daily_anthropic_spend_cap_usd::text, per_conversation_hourly_cost_cap_usd::text,
               cost_alert_threshold_multiplier::text,
               agent_confirmation_timeout_minutes_business,
               agent_confirmation_timeout_minutes_after_hours,
               portal_inbound_slug, portal_auto_message,
               notification_channel,
               mortgage_partner_name, mortgage_partner_phone, mortgage_partner_intro
        FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<Record<string, unknown>>;
  const r = rows[0];
  if (!r) return null;
  return {
    brokerageName: String(r.name),
    brokerageSlug: String(r.slug),
    brokerageId: String(r.id),
    aiPaused: Boolean(r.ai_paused),
    reraPermit: (r.rera_permit as string | null) ?? null,
    businessHoursStart: String(r.business_hours_start ?? "10:00:00").slice(0, 5),
    businessHoursEnd: String(r.business_hours_end ?? "20:00:00").slice(0, 5),
    businessDays: Array.isArray(r.business_days) ? (r.business_days as number[]) : [],
    timezone: String(r.timezone ?? "Asia/Dubai"),
    defaultLanguage: String(r.default_language ?? "en"),
    consentMode: String(r.consent_mode ?? "always"),
    reraDisclosureRequired: Boolean(r.rera_disclosure_required ?? true),
    brokerPhone: (r.broker_phone as string | null) ?? null,
    brokerSlackUserId: (r.broker_slack_user_id as string | null) ?? null,
    slackLeadsChannelId: (r.slack_leads_channel_id as string | null) ?? null,
    slackAdminChannelId: (r.slack_admin_channel_id as string | null) ?? null,
    dailyAnthropicSpendCapUsd: Number(r.daily_anthropic_spend_cap_usd ?? 10),
    perConversationHourlyCostCapUsd: Number(r.per_conversation_hourly_cost_cap_usd ?? 1),
    costAlertThresholdMultiplier: Number(r.cost_alert_threshold_multiplier ?? 3),
    agentConfirmationTimeoutMinutesBusiness: Number(
      r.agent_confirmation_timeout_minutes_business ?? 30,
    ),
    agentConfirmationTimeoutMinutesAfterHours: Number(
      r.agent_confirmation_timeout_minutes_after_hours ?? 240,
    ),
    portalInboundSlug: (r.portal_inbound_slug as string | null) ?? null,
    portalAutoMessage: Boolean(r.portal_auto_message ?? true),
    portalInboundDomain: getEnv().PORTAL_INBOUND_DOMAIN,
    notificationChannel: String(r.notification_channel ?? "whatsapp") as
      | "slack"
      | "whatsapp"
      | "both"
      | "none",
    mortgagePartnerName: (r.mortgage_partner_name as string | null) ?? null,
    mortgagePartnerPhone: (r.mortgage_partner_phone as string | null) ?? null,
    mortgagePartnerIntro: (r.mortgage_partner_intro as string | null) ?? null,
  };
}

async function updateSettings(
  db: Database,
  brokerageId: string,
  form: FormData,
): Promise<string | null> {
  const businessHoursStart = String(form.get("business_hours_start") ?? "").trim();
  const businessHoursEnd = String(form.get("business_hours_end") ?? "").trim();
  const businessDays = form
    .getAll("business_days")
    .map((v) => Number(v))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  const timezone = String(form.get("timezone") ?? "Asia/Dubai").trim();
  const defaultLanguage = String(form.get("default_language") ?? "en").trim();
  const consentMode = String(form.get("consent_mode") ?? "always").trim();
  const reraPermit = String(form.get("rera_permit") ?? "").trim() || null;
  const reraDisclosureRequired =
    form.get("rera_disclosure_required") === "on" || form.get("rera_disclosure_required") === "1";
  const brokerPhone = String(form.get("broker_phone") ?? "").trim() || null;
  const brokerSlackUserId = String(form.get("broker_slack_user_id") ?? "").trim() || null;
  const slackLeadsChannelId = String(form.get("slack_leads_channel_id") ?? "").trim() || null;
  const slackAdminChannelId = String(form.get("slack_admin_channel_id") ?? "").trim() || null;
  const dailyCapRaw = String(form.get("daily_anthropic_spend_cap_usd") ?? "").trim();
  const hourlyCapRaw = String(form.get("per_conversation_hourly_cost_cap_usd") ?? "").trim();
  const alertMultRaw = String(form.get("cost_alert_threshold_multiplier") ?? "").trim();
  const agentTimeoutBusinessRaw = String(
    form.get("agent_confirmation_timeout_minutes_business") ?? "",
  ).trim();
  const agentTimeoutAfterHoursRaw = String(
    form.get("agent_confirmation_timeout_minutes_after_hours") ?? "",
  ).trim();
  // Portal email-bridge — empty input → auto-provision from brokerage.slug
  // on the first save (handled below). The DB has a format CHECK on the
  // final value so we don't need to validate twice; we still bail early
  // with a friendlier message if the admin types something disallowed.
  const portalInboundSlugRawInput = String(form.get("portal_inbound_slug") ?? "")
    .trim()
    .toLowerCase();
  const portalAutoMessage =
    form.get("portal_auto_message") === "on" || form.get("portal_auto_message") === "1";
  const notificationChannel = String(form.get("notification_channel") ?? "whatsapp").trim();
  const mortgagePartnerName = String(form.get("mortgage_partner_name") ?? "").trim() || null;
  const mortgagePartnerPhone = String(form.get("mortgage_partner_phone") ?? "").trim() || null;
  const mortgagePartnerIntro = String(form.get("mortgage_partner_intro") ?? "").trim() || null;

  if (!/^\d{2}:\d{2}$/.test(businessHoursStart) || !/^\d{2}:\d{2}$/.test(businessHoursEnd))
    return "Business hours must be in HH:MM format.";
  if (!["en", "ar", "hi"].includes(defaultLanguage))
    return "Default language must be en, ar, or hi.";
  if (!["always", "after_hours", "off"].includes(consentMode)) return "Invalid consent mode.";
  if (!["slack", "whatsapp", "both", "none"].includes(notificationChannel))
    return "Notification channel must be slack, whatsapp, both, or none.";
  const dailyCap = Number(dailyCapRaw);
  const hourlyCap = Number(hourlyCapRaw);
  const alertMult = Number(alertMultRaw);
  const agentTimeoutBusiness = Math.round(Number(agentTimeoutBusinessRaw));
  const agentTimeoutAfterHours = Math.round(Number(agentTimeoutAfterHoursRaw));
  if (!Number.isFinite(dailyCap) || dailyCap <= 0)
    return "Daily AI spend cap must be a positive number.";
  if (!Number.isFinite(hourlyCap) || hourlyCap <= 0)
    return "Per-conversation cap must be a positive number.";
  if (!Number.isFinite(alertMult) || alertMult <= 1) return "Cost alert multiplier must be > 1.";
  if (!businessDays.length) return "Pick at least one business day.";
  if (
    portalInboundSlugRawInput.length > 0 &&
    !/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(portalInboundSlugRawInput)
  ) {
    return "Portal inbound slug: lowercase letters, numbers, and hyphens only (3–64 chars, no leading/trailing hyphen).";
  }

  // Auto-provisioning: if the admin saved with the slug field empty AND
  // the brokerage has no slug yet, default to the brokerage's own slug
  // (which already passes the format check). This makes onboarding zero-touch:
  // the inbound address is ready the moment the admin opens settings.
  let portalInboundSlugForUpdate: string | null = portalInboundSlugRawInput || null;
  if (!portalInboundSlugForUpdate) {
    const existing = (await db.execute<{ portal_inbound_slug: string | null; slug: string }>(
      sql`SELECT portal_inbound_slug, slug FROM brokerages WHERE id = ${brokerageId}::uuid LIMIT 1`,
    )) as unknown as Array<{ portal_inbound_slug: string | null; slug: string }>;
    const e = existing[0];
    if (e && !e.portal_inbound_slug && /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(e.slug)) {
      portalInboundSlugForUpdate = e.slug;
    }
  }

  try {
    await db.execute(
      sql`UPDATE brokerages
          SET business_hours_start = ${businessHoursStart}::time,
              business_hours_end = ${businessHoursEnd}::time,
              business_days = ${sql.raw(`ARRAY[${businessDays.join(",")}]`)},
              timezone = ${timezone},
              default_language = ${defaultLanguage},
              consent_mode = ${consentMode},
              rera_permit = ${reraPermit},
              rera_disclosure_required = ${reraDisclosureRequired},
              broker_phone = ${brokerPhone},
              broker_slack_user_id = ${brokerSlackUserId},
              slack_leads_channel_id = ${slackLeadsChannelId},
              slack_admin_channel_id = ${slackAdminChannelId},
              daily_anthropic_spend_cap_usd = ${dailyCap},
              per_conversation_hourly_cost_cap_usd = ${hourlyCap},
              cost_alert_threshold_multiplier = ${alertMult},
              agent_confirmation_timeout_minutes_business = ${agentTimeoutBusiness},
              agent_confirmation_timeout_minutes_after_hours = ${agentTimeoutAfterHours},
              portal_inbound_slug = ${portalInboundSlugForUpdate},
              portal_auto_message = ${portalAutoMessage},
              notification_channel = ${notificationChannel},
              mortgage_partner_name = ${mortgagePartnerName},
              mortgage_partner_phone = ${mortgagePartnerPhone},
              mortgage_partner_intro = ${mortgagePartnerIntro}
          WHERE id = ${brokerageId}::uuid`,
    );
    return null;
  } catch (err) {
    // Friendlier message for the most likely DB error: another brokerage
    // already owns this slug (uniqueIndex partial collision).
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("brokerages_portal_inbound_slug_uniq")) {
      return "That portal inbound slug is already taken by another brokerage. Pick a different one.";
    }
    if (msg.includes("brokerages_portal_inbound_slug_format_check")) {
      return "Portal inbound slug failed the format check (lowercase, alphanumeric, hyphens, 3–64 chars).";
    }
    return msg;
  }
}

async function createAgent(
  db: Database,
  brokerageId: string,
  form: FormData,
): Promise<string | null> {
  const name = String(form.get("name") ?? "").trim();
  const phone = String(form.get("phone") ?? "").trim();
  const email = String(form.get("email") ?? "").trim() || null;
  const slackUserId = String(form.get("slack_user_id") ?? "").trim() || null;
  const langs = form.getAll("languages").map((v) => String(v));
  const active = form.get("active") === "on" || form.get("active") === "1";
  if (!name || !phone) return "Name and phone are required.";
  if (!langs.length) langs.push("en");
  try {
    await db.execute(
      sql`INSERT INTO agents (brokerage_id, name, phone, email, slack_user_id, languages, active)
          VALUES (${brokerageId}::uuid, ${name}, ${phone}, ${email}, ${slackUserId},
                  ${sql.raw(`ARRAY[${langs.map((l) => `'${l.replace(/'/g, "''")}'`).join(",")}]`)},
                  ${active})`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

interface ListingEditRow {
  id: string;
  title: string;
  area: string;
  building: string | null;
  bedrooms: string;
  bathrooms: number | null;
  sqft: number | null;
  priceAed: number;
  transaction: string;
  rentPeriod: string | null;
  description: string | null;
  agentId: string | null;
  furnished: boolean;
  parkingSpaces: number | null;
  status: string;
  trakheesiPermit: string | null;
}

async function loadListingForEdit(
  db: Database,
  brokerageId: string,
  listingId: string,
): Promise<ListingEditRow | null> {
  const rows = (await db.execute<{
    id: string;
    title: string;
    area: string;
    building: string | null;
    bedrooms: string;
    bathrooms: string | null;
    sqft: number | null;
    price_aed: string;
    transaction: string;
    rent_period: string | null;
    description: string | null;
    agent_id: string | null;
    furnished: boolean | null;
    parking_spaces: number | null;
    status: string;
  }>(
    sql`SELECT id, title, area, building, bedrooms, bathrooms::text, sqft,
               price_aed::text, transaction, rent_period, description, agent_id,
               furnished, parking_spaces, status, trakheesi_permit
        FROM listings WHERE id = ${listingId}::uuid AND brokerage_id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<Record<string, unknown>>;
  const r = rows[0];
  if (!r) return null;
  return {
    id: String(r.id),
    title: String(r.title),
    area: String(r.area),
    building: (r.building as string | null) ?? null,
    bedrooms: String(r.bedrooms),
    bathrooms: r.bathrooms != null ? Number(r.bathrooms) : null,
    sqft: r.sqft != null ? Number(r.sqft) : null,
    priceAed: Number(r.price_aed),
    transaction: String(r.transaction),
    rentPeriod: (r.rent_period as string | null) ?? null,
    description: (r.description as string | null) ?? null,
    agentId: (r.agent_id as string | null) ?? null,
    furnished: Boolean(r.furnished),
    parkingSpaces: r.parking_spaces != null ? Number(r.parking_spaces) : null,
    status: String(r.status),
    trakheesiPermit: (r.trakheesi_permit as string | null) ?? null,
  };
}

async function updateListing(
  db: Database,
  brokerageId: string,
  listingId: string,
  form: FormData,
): Promise<string | null> {
  const title = String(form.get("title") ?? "").trim();
  const area = String(form.get("area") ?? "").trim();
  const building = String(form.get("building") ?? "").trim() || null;
  const bedrooms = String(form.get("bedrooms") ?? "").trim();
  const bathraw = String(form.get("bathrooms") ?? "").trim();
  const sqftraw = String(form.get("sqft") ?? "").trim();
  const priceraw = String(form.get("price_aed") ?? "").trim();
  const transaction = String(form.get("transaction") ?? "").trim();
  const rentPeriod = String(form.get("rent_period") ?? "").trim() || null;
  const description = String(form.get("description") ?? "").trim() || null;
  const agentId = String(form.get("agent_id") ?? "").trim() || null;
  const furnished = form.get("furnished") === "on" || form.get("furnished") === "1";
  const parkingraw = String(form.get("parking_spaces") ?? "").trim();
  const status = String(form.get("status") ?? "active").trim();
  const trakheesi = String(form.get("trakheesi_permit") ?? "").trim() || null;
  if (!title || !area || !bedrooms || !priceraw || !transaction)
    return "Title, area, bedrooms, price, and transaction are required.";
  if (!["sale", "rent"].includes(transaction)) return "Transaction must be 'sale' or 'rent'.";
  if (!["active", "sold", "reserved", "off_market"].includes(status)) return "Invalid status.";
  const price = Number(priceraw.replace(/[, ]/g, ""));
  if (!Number.isFinite(price) || price <= 0) return "Price must be a positive number.";
  const bathrooms = bathraw ? Number(bathraw) : null;
  const sqft = sqftraw ? Math.round(Number(sqftraw)) : null;
  const parking = parkingraw ? Math.round(Number(parkingraw)) : null;
  try {
    await db.execute(
      sql`UPDATE listings
          SET title = ${title}, area = ${area}, building = ${building},
              bedrooms = ${bedrooms}, bathrooms = ${bathrooms}, sqft = ${sqft},
              price_aed = ${price}, transaction = ${transaction},
              rent_period = ${transaction === "rent" ? rentPeriod : null},
              description = ${description},
              agent_id = ${agentId ? sql`${agentId}::uuid` : null},
              furnished = ${furnished}, parking_spaces = ${parking},
              status = ${status},
              trakheesi_permit = ${trakheesi},
              status_changed_at = CASE WHEN status != ${status} THEN now() ELSE status_changed_at END,
              updated_at = now()
          WHERE id = ${listingId}::uuid AND brokerage_id = ${brokerageId}::uuid`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function createListing(
  db: Database,
  brokerageId: string,
  form: FormData,
): Promise<string | null> {
  const title = String(form.get("title") ?? "").trim();
  const area = String(form.get("area") ?? "").trim();
  const building = String(form.get("building") ?? "").trim() || null;
  const bedrooms = String(form.get("bedrooms") ?? "").trim();
  const bathraw = String(form.get("bathrooms") ?? "").trim();
  const sqftraw = String(form.get("sqft") ?? "").trim();
  const priceraw = String(form.get("price_aed") ?? "").trim();
  const transaction = String(form.get("transaction") ?? "").trim();
  const rentPeriod = String(form.get("rent_period") ?? "").trim() || null;
  const description = String(form.get("description") ?? "").trim() || null;
  const agentId = String(form.get("agent_id") ?? "").trim() || null;
  const furnished = form.get("furnished") === "on" || form.get("furnished") === "1";
  const parkingraw = String(form.get("parking_spaces") ?? "").trim();
  const trakheesi = String(form.get("trakheesi_permit") ?? "").trim() || null;
  if (!title || !area || !bedrooms || !priceraw || !transaction)
    return "Title, area, bedrooms, price, and transaction are required.";
  if (!["sale", "rent"].includes(transaction)) return "Transaction must be 'sale' or 'rent'.";
  const price = Number(priceraw.replace(/[, ]/g, ""));
  if (!Number.isFinite(price) || price <= 0) return "Price must be a positive number.";
  const bathrooms = bathraw ? Number(bathraw) : null;
  const sqft = sqftraw ? Math.round(Number(sqftraw)) : null;
  const parking = parkingraw ? Math.round(Number(parkingraw)) : null;
  try {
    await db.execute(
      sql`INSERT INTO listings (brokerage_id, title, area, building, bedrooms, bathrooms, sqft,
                                price_aed, transaction, rent_period, description, agent_id,
                                furnished, parking_spaces, status, trakheesi_permit)
          VALUES (${brokerageId}::uuid, ${title}, ${area}, ${building}, ${bedrooms}, ${bathrooms}, ${sqft},
                  ${price}, ${transaction}, ${transaction === "rent" ? rentPeriod : null}, ${description},
                  ${agentId ? sql`${agentId}::uuid` : null}, ${furnished}, ${parking}, 'active', ${trakheesi})`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

interface DashboardSummary {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  aiPausedReason: string | null;
  reportDate: string;
  leadsReceived: number;
  leadsQualified: number;
  viewingsProposed: number;
  viewingsConfirmed: number;
  escalations: number;
  leakRatePercent: number | null;
  leakEventsCount: number;
  costTodayUsd: number;
  costYesterdayUsd: number;
  // "Right now" counts that drive the attention banner
  openEscalations: number;
  viewingsAwaitingConfirmation: number;
  leadsStaleOver1h: number;
  // Past confirmed viewings whose scheduled_at is in the past but agent
  // hasn't marked completed or no_show yet. Surfaces a small attention
  // card on the dashboard for the human agent to close out.
  pastViewingsNeedingOutcome: Array<{
    id: string;
    scheduledAt: string;
    leadName: string | null;
    leadPhone: string;
    listingTitle: string;
    agentName: string | null;
  }>;
  trend: Array<{ date: string; leakRate: number | null; leadsReceived: number }>;
  recentLeads: LeadRow[];
  searchQuery: string;
  filter: string;
}

interface LeadRow {
  phone: string;
  qualificationStatus: string;
  budgetMax: number | null;
  area: string | null;
  bedrooms: string | null;
  timeline: string | null;
  financing: string | null;
  optedOut: boolean;
  escalated: boolean;
  lastMessageAt: string | null;
  conversationState: string;
}

async function loadSummary(
  db: Database,
  slug: string,
  searchQuery = "",
  filter = "",
): Promise<DashboardSummary | null> {
  const today = new Date().toISOString().slice(0, 10);

  const rows = (await db.execute<{
    id: string;
    name: string;
    slug: string;
    ai_paused: boolean;
    ai_paused_reason: string | null;
    leads_received: number;
    leads_qualified: number;
    viewings_proposed: number;
    viewings_confirmed: number;
    escalations: number;
    leak_rate_percent: number | null;
    leak_events_count: number;
    cost_today_usd: number;
    cost_yesterday_usd: number;
  }>(
    sql`
      WITH today AS (
        SELECT
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.first_contact_at::date = ${today}::date) AS leads_received,
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.qualification_status = 'qualified'
              AND l.first_contact_at::date = ${today}::date) AS leads_qualified,
          (SELECT COUNT(*) FROM viewings v
            WHERE v.brokerage_id = b.id
              AND v.created_at::date = ${today}::date) AS viewings_proposed,
          (SELECT COUNT(*) FROM viewings v
            WHERE v.brokerage_id = b.id
              AND v.status = 'confirmed'
              AND v.created_at::date = ${today}::date) AS viewings_confirmed,
          (SELECT COUNT(*) FROM leads l
            WHERE l.brokerage_id = b.id
              AND l.escalated = true
              AND l.first_contact_at::date = ${today}::date) AS escalations,
          (SELECT COALESCE(SUM(total_estimated_usd), 0)::numeric FROM cost_tracking ct
            WHERE ct.brokerage_id = b.id
              AND ct.date = ${today}::date) AS cost_today_usd,
          (SELECT COALESCE(SUM(total_estimated_usd), 0)::numeric FROM cost_tracking ct
            WHERE ct.brokerage_id = b.id
              AND ct.date = (${today}::date - interval '1 day')) AS cost_yesterday_usd
        FROM brokerages b WHERE b.slug = ${slug} LIMIT 1
      ),
      latest_report AS (
        SELECT leak_rate_percent, leak_events_count
        FROM daily_reports dr
        INNER JOIN brokerages b ON b.id = dr.brokerage_id
        WHERE b.slug = ${slug}
        ORDER BY report_date DESC
        LIMIT 1
      )
      SELECT
        b.id, b.name, b.slug, b.ai_paused, b.ai_paused_reason,
        t.leads_received, t.leads_qualified,
        t.viewings_proposed, t.viewings_confirmed, t.escalations,
        COALESCE(lr.leak_rate_percent::numeric, 0) AS leak_rate_percent,
        COALESCE(lr.leak_events_count, 0) AS leak_events_count,
        t.cost_today_usd, t.cost_yesterday_usd
      FROM brokerages b
      LEFT JOIN today t ON true
      LEFT JOIN latest_report lr ON true
      WHERE b.slug = ${slug}
      LIMIT 1
    `,
  )) as unknown as Array<Record<string, unknown>>;
  const row = rows[0];
  if (!row) return null;

  const trendRows = (await db.execute<{
    report_date: string;
    leak_rate_percent: number | null;
    leads_received: number;
  }>(
    sql`
      SELECT
        TO_CHAR(report_date, 'YYYY-MM-DD') AS report_date,
        leak_rate_percent::numeric,
        leads_received
      FROM daily_reports dr
      INNER JOIN brokerages b ON b.id = dr.brokerage_id
      WHERE b.slug = ${slug}
        AND report_date >= current_date - interval '14 days'
      ORDER BY report_date ASC
    `,
  )) as unknown as Array<
    {
      report_date: string;
      leak_rate_percent: number | null;
      leads_received: number;
    } & Record<string, unknown>
  >;

  const leadRows = (await db.execute<{
    phone: string;
    qualification_status: string;
    budget_max: string | null;
    area_preference: string | null;
    bedrooms: string | null;
    timeline: string | null;
    financing: string | null;
    opted_out: boolean;
    escalated: boolean;
    last_message_at: string | null;
    conv_state: string;
  }>(
    sql`
      SELECT
        l.phone,
        l.qualification_status,
        l.budget_max,
        l.area_preference,
        l.bedrooms,
        l.timeline,
        l.financing,
        l.opted_out,
        l.escalated,
        l.last_message_at::text AS last_message_at,
        c.state AS conv_state
      FROM leads l
      INNER JOIN brokerages b ON b.id = l.brokerage_id
      LEFT JOIN LATERAL (
        SELECT state FROM conversations
        WHERE lead_id = l.id
        ORDER BY created_at DESC LIMIT 1
      ) c ON true
      WHERE b.slug = ${slug}
        AND (${searchQuery} = '' OR l.phone ILIKE ${`%${searchQuery}%`} OR COALESCE(l.name,'') ILIKE ${`%${searchQuery}%`} OR COALESCE(l.area_preference,'') ILIKE ${`%${searchQuery}%`})
        AND (
          ${filter} = '' OR ${filter} = 'all'
          OR (${filter} = 'qualified' AND l.qualification_status = 'qualified')
          OR (${filter} = 'need_human' AND l.escalated = true)
          OR (${filter} = 'today' AND l.last_message_at::date = current_date)
          OR (${filter} = 'week' AND l.last_message_at > now() - interval '7 days')
        )
      ORDER BY l.last_message_at DESC NULLS LAST
      LIMIT 50
    `,
  )) as unknown as Array<
    {
      phone: string;
      qualification_status: string;
      budget_max: string | null;
      area_preference: string | null;
      bedrooms: string | null;
      timeline: string | null;
      financing: string | null;
      opted_out: boolean;
      escalated: boolean;
      last_message_at: string | null;
      conv_state: string;
    } & Record<string, unknown>
  >;

  // "Right now" attention counts (independent of today's date — what's open this minute)
  const liveRows = (await db.execute<{
    open_escalations: number;
    viewings_awaiting: number;
    leads_stale: number;
  }>(
    sql`
      SELECT
        (SELECT COUNT(*)::int FROM conversations c
          INNER JOIN brokerages b ON b.id = c.brokerage_id
          WHERE b.slug = ${slug}
            AND c.state = 'escalated'
            AND c.updated_at > now() - interval '7 days') AS open_escalations,
        (SELECT COUNT(*)::int FROM viewings v
          INNER JOIN brokerages b ON b.id = v.brokerage_id
          WHERE b.slug = ${slug}
            AND v.status IN ('proposed','rescheduled')
            AND v.scheduled_at > now()) AS viewings_awaiting,
        (SELECT COUNT(*)::int FROM leads l
          INNER JOIN brokerages b ON b.id = l.brokerage_id
          WHERE b.slug = ${slug}
            AND l.escalated = true
            AND l.last_message_at > now() - interval '24 hours'
            AND l.last_message_at < now() - interval '1 hour') AS leads_stale
    `,
  )) as unknown as Array<{
    open_escalations: number;
    viewings_awaiting: number;
    leads_stale: number;
  }>;

  // Past confirmed viewings whose scheduled_at + 2h has passed and the
  // agent hasn't updated status. Bounded to 30 days back so old stale
  // viewings don't dominate the attention list.
  const pastViewingsRows = (await db.execute<{
    id: string;
    scheduled_at: Date;
    lead_name: string | null;
    lead_phone: string;
    listing_title: string;
    agent_name: string | null;
  }>(
    sql`
      SELECT v.id, v.scheduled_at,
             ld.name AS lead_name, ld.phone AS lead_phone,
             l.title AS listing_title,
             ag.name AS agent_name
      FROM viewings v
      INNER JOIN brokerages b ON b.id = v.brokerage_id
      INNER JOIN leads ld ON ld.id = v.lead_id
      INNER JOIN listings l ON l.id = v.listing_id
      LEFT JOIN agents ag ON ag.id = v.agent_id
      WHERE b.slug = ${slug}
        AND v.status = 'confirmed'
        AND v.scheduled_at < now() - interval '2 hours'
        AND v.scheduled_at > now() - interval '30 days'
      ORDER BY v.scheduled_at DESC
      LIMIT 20
    `,
  )) as unknown as Array<Record<string, unknown>>;

  return {
    brokerageName: String(row.name),
    brokerageSlug: String(row.slug),
    aiPaused: Boolean(row.ai_paused),
    aiPausedReason: (row.ai_paused_reason as string | null) ?? null,
    reportDate: today,
    leadsReceived: Number(row.leads_received ?? 0),
    leadsQualified: Number(row.leads_qualified ?? 0),
    viewingsProposed: Number(row.viewings_proposed ?? 0),
    viewingsConfirmed: Number(row.viewings_confirmed ?? 0),
    escalations: Number(row.escalations ?? 0),
    leakRatePercent: row.leak_rate_percent != null ? Number(row.leak_rate_percent) : null,
    leakEventsCount: Number(row.leak_events_count ?? 0),
    costTodayUsd: Number(row.cost_today_usd ?? 0),
    costYesterdayUsd: Number(row.cost_yesterday_usd ?? 0),
    openEscalations: Number(liveRows[0]?.open_escalations ?? 0),
    viewingsAwaitingConfirmation: Number(liveRows[0]?.viewings_awaiting ?? 0),
    leadsStaleOver1h: Number(liveRows[0]?.leads_stale ?? 0),
    pastViewingsNeedingOutcome: pastViewingsRows.map((r) => ({
      id: String(r.id),
      scheduledAt:
        r.scheduled_at instanceof Date ? r.scheduled_at.toISOString() : String(r.scheduled_at),
      leadName: (r.lead_name as string | null) ?? null,
      leadPhone: String(r.lead_phone),
      listingTitle: String(r.listing_title),
      agentName: (r.agent_name as string | null) ?? null,
    })),
    searchQuery,
    filter,
    trend: trendRows.map((r) => ({
      date: r.report_date,
      leakRate: r.leak_rate_percent != null ? Number(r.leak_rate_percent) : null,
      leadsReceived: Number(r.leads_received),
    })),
    recentLeads: leadRows.map((r) => ({
      phone: r.phone,
      qualificationStatus: r.qualification_status,
      budgetMax: r.budget_max != null ? Number(r.budget_max) : null,
      area: r.area_preference,
      bedrooms: r.bedrooms,
      timeline: r.timeline,
      financing: r.financing,
      optedOut: r.opted_out,
      escalated: r.escalated,
      lastMessageAt: r.last_message_at,
      conversationState: r.conv_state ?? "—",
    })),
  };
}

function friendlyDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const loc = currentLocale();
  const intl = loc === "ar" ? "ar-AE" : "en-GB";
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 1) return t(loc, "common.justNow");
  if (diffMin < 60)
    return new Intl.RelativeTimeFormat(intl, { numeric: "always" }).format(-diffMin, "minute");
  const diffHour = Math.floor(diffMin / 60);
  const timeStr = d.toLocaleTimeString(intl, { hour: "2-digit", minute: "2-digit" });
  if (diffHour < 24 && d.getDate() === now.getDate())
    return t(loc, "common.todayAt", { time: timeStr });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.getDate() === yesterday.getDate() && d.getMonth() === yesterday.getMonth())
    return t(loc, "common.yesterdayAt", { time: timeStr });
  return d.toLocaleString(intl, { dateStyle: "medium", timeStyle: "short" });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    if (c === "&") return "&amp;";
    if (c === "<") return "&lt;";
    if (c === ">") return "&gt;";
    if (c === '"') return "&quot;";
    return "&#39;";
  });
}

function notFoundPage(slug: string): string {
  return `<!doctype html><html><head><meta name=viewport content="width=device-width, initial-scale=1"><title>Not found</title></head><body style="font-family: system-ui; padding: 2rem; text-align: center;"><h1>Brokerage not found</h1><p>No brokerage with slug "${escapeHtml(slug)}".</p></body></html>`;
}

function dashboardHtml(s: DashboardSummary, devMode: boolean, role: Role = "admin"): string {
  const loc = currentLocale();
  const leakColor =
    (s.leakRatePercent ?? 0) > 30
      ? "var(--accent)"
      : (s.leakRatePercent ?? 0) > 15
        ? "#B85432"
        : "var(--brand)";
  const slugEnc = encodeURIComponent(s.brokerageSlug);

  // Attention banner — top of page when something needs the broker's eye.
  const attentionItems: string[] = [];
  if (s.aiPaused) {
    attentionItems.push(
      `<a class="attention-item" href="#" onclick="event.preventDefault();document.querySelector('.pause-btn,.resume-btn')?.scrollIntoView({behavior:'smooth',block:'center'});"><span class="attention-icon" style="background: var(--accent-soft); color: var(--accent);">⏸</span><div><div class="attention-text">${t(loc, "ov.aiPausedTitle")}</div><div class="attention-sub">${t(loc, "ov.aiPausedSub")}</div></div></a>`,
    );
  }
  if (s.openEscalations > 0) {
    attentionItems.push(
      `<a class="attention-item" href="/dashboard/${slugEnc}/escalations"><span class="attention-icon attention-icon-warn">!</span><div><div class="attention-text">${t(loc, "ov.needHuman", { n: s.openEscalations })}</div><div class="attention-sub">${t(loc, "ov.needHumanSub")}</div></div></a>`,
    );
  }
  if (s.viewingsAwaitingConfirmation > 0) {
    attentionItems.push(
      `<a class="attention-item" href="#"><span class="attention-icon" style="background: var(--brand-soft); color: var(--brand);">⏰</span><div><div class="attention-text">${t(loc, "ov.awaitingConf", { n: s.viewingsAwaitingConfirmation })}</div><div class="attention-sub">${t(loc, "ov.awaitingConfSub")}</div></div></a>`,
    );
  }
  if (s.pastViewingsNeedingOutcome.length > 0) {
    const items = s.pastViewingsNeedingOutcome
      .slice(0, 6)
      .map((v) => {
        const when = (() => {
          try {
            return formatDateTime(new Date(v.scheduledAt), loc);
          } catch {
            return v.scheduledAt.slice(0, 16);
          }
        })();
        return `<div style="display: flex; gap: 0.5rem; align-items: center; padding: 0.5rem 0.75rem; background: var(--bg-alt); border-radius: 8px; margin-bottom: 0.375rem;">
          <div style="flex: 1; min-width: 0; font-size: 0.875rem;">
            <div style="font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(v.leadName ?? t(loc, "ov.anonymous"))} @ ${escapeHtml(v.listingTitle)}</div>
            <div style="color: var(--ink-soft); font-size: 0.75rem;">${escapeHtml(when)} · ${escapeHtml(v.agentName ?? t(loc, "ov.unassigned"))}</div>
          </div>
          <form method="POST" action="/dashboard/${slugEnc}/viewings/${escapeHtml(v.id)}/mark-completed" style="margin: 0;">
            <button type="submit" class="btn-secondary" style="padding: 0.25rem 0.625rem; font-size: 0.75rem;">${t(loc, "ov.completed")}</button>
          </form>
          <form method="POST" action="/dashboard/${slugEnc}/viewings/${escapeHtml(v.id)}/mark-no-show" style="margin: 0;">
            <button type="submit" class="btn-secondary" style="padding: 0.25rem 0.625rem; font-size: 0.75rem; color: var(--amber); border-color: var(--amber);">${t(loc, "ov.noShow")}</button>
          </form>
        </div>`;
      })
      .join("");
    attentionItems.push(
      `<div class="attention-item" style="flex-direction: column; align-items: stretch; padding: 0.75rem;">
        <div style="display: flex; align-items: center; gap: 0.75rem; margin-bottom: 0.5rem;">
          <span class="attention-icon" style="background: var(--brand-soft); color: var(--brand);">📅</span>
          <div>
            <div class="attention-text">${t(loc, "ov.pastOutcome", { n: s.pastViewingsNeedingOutcome.length })}</div>
            <div class="attention-sub">${t(loc, "ov.pastOutcomeSub")}</div>
          </div>
        </div>
        ${items}
      </div>`,
    );
  }
  const attentionBanner =
    attentionItems.length > 0
      ? `<div class="attention-banner"><h2 class="section" style="margin: 0 0 0.5rem 0; color: var(--accent);">${t(loc, "ov.needsAttention")}</h2><div class="attention-list">${attentionItems.join("")}</div></div>`
      : `<div class="attention-banner attention-calm"><span class="calm-icon">✓</span><div><div class="attention-text">${t(loc, "ov.allHandled")}</div><div class="attention-sub">${t(loc, "ov.allHandledSub")}</div></div></div>`;

  const body = `
${attentionBanner}

<div class="stats-grid">
  <div class="stat-card highlight">
    <div class="label">${t(loc, "ov.leakRate")}</div>
    <div class="value" style="color: ${leakColor}">${s.leakRatePercent != null ? `${s.leakRatePercent}%` : "—"}</div>
    <div class="sub">${t(loc, "ov.leakEvents", { n: s.leakEventsCount })}</div>
  </div>
  <div class="stat-card">
    <div class="label">${t(loc, "ov.leadsToday")}</div>
    <div class="value">${s.leadsReceived}</div>
    <div class="sub">${t(loc, "ov.qualifiedSub", { n: s.leadsQualified })}</div>
  </div>
  <div class="stat-card">
    <div class="label">${t(loc, "ov.viewingsToday")}</div>
    <div class="value">${s.viewingsProposed}</div>
    <div class="sub">${t(loc, "ov.confirmedSub", { n: s.viewingsConfirmed })}</div>
  </div>
  <div class="stat-card">
    <div class="label">${t(loc, "ov.escalations")}</div>
    <div class="value">${s.escalations}</div>
    <div class="sub">${t(loc, "ov.handedToHumans")}</div>
  </div>
  <div class="stat-card">
    <div class="label">${t(loc, "ov.aiCostToday")}</div>
    <div class="value">$${s.costTodayUsd.toFixed(2)}</div>
    <div class="sub">${t(loc, "ov.yesterdaySub", { v: `$${s.costYesterdayUsd.toFixed(2)}` })}</div>
  </div>
</div>

<div class="trend" style="margin-bottom: 1.25rem;">
  <h2>${t(loc, "ov.trendHeading")}</h2>
  ${renderTrendChart(s.trend)}
</div>

<div class="section-head">
  <h2 class="section" style="margin: 0">${t(loc, "ov.recentLeads")} ${s.searchQuery ? t(loc, "ov.filteredBy", { q: escapeHtml(s.searchQuery) }) : ""}</h2>
  <form method="GET" action="/dashboard/${slugEnc}" class="search-form">
    ${s.filter && s.filter !== "all" ? `<input type="hidden" name="filter" value="${escapeHtml(s.filter)}">` : ""}
    <input type="search" name="q" value="${escapeHtml(s.searchQuery)}" placeholder="${t(loc, "ov.searchPlaceholder")}" autocomplete="off">
    ${s.searchQuery ? `<a class="search-clear" href="/dashboard/${slugEnc}${s.filter && s.filter !== "all" ? `?filter=${encodeURIComponent(s.filter)}` : ""}">${t(loc, "ov.clear")}</a>` : ""}
  </form>
</div>
${renderLeadFilterTabs(s.brokerageSlug, s.filter, s.searchQuery)}
<div class="leads-list">
  ${renderLeadList(s.recentLeads, s.brokerageSlug)}
</div>
`;
  return opPageShell({
    brokerageName: s.brokerageName,
    slug: s.brokerageSlug,
    active: "overview",
    title: t(loc, "nav.overview"),
    crumb: s.reportDate,
    body,
    aiPaused: s.aiPaused,
    devMode,
    role,
  });
}

function renderLeadFilterTabs(slug: string, active: string, q: string): string {
  const slugEnc = encodeURIComponent(slug);
  const a = active || "all";
  const href = (key: string) => {
    const params = new URLSearchParams();
    if (key !== "all") params.set("filter", key);
    if (q) params.set("q", q);
    const qs = params.toString();
    return `/dashboard/${slugEnc}${qs ? `?${qs}` : ""}`;
  };
  const loc = currentLocale();
  const tab = (key: string, label: string) =>
    `<a class="${a === key ? "active" : ""}" href="${href(key)}">${label}</a>`;
  return `<div class="filter-tabs">
    ${tab("all", t(loc, "ov.tabAll"))}
    ${tab("need_human", t(loc, "ov.tabNeedHuman"))}
    ${tab("qualified", t(loc, "ov.tabQualified"))}
    ${tab("today", t(loc, "ov.tabToday"))}
    ${tab("week", t(loc, "ov.tabWeek"))}
  </div>`;
}

function renderLeadList(leads: LeadRow[], slug: string): string {
  const loc = currentLocale();
  if (leads.length === 0) {
    return `<div class="empty-state">
      <div class="empty-state-glyph">○</div>
      <div class="empty-state-title">${t(loc, "ov.emptyTitle")}</div>
      <div class="empty-state-sub">${t(loc, "ov.emptySub")} <br><a href="/chat">/chat</a></div>
    </div>`;
  }
  const slugEnc = encodeURIComponent(slug);
  return leads
    .map((l) => {
      const pill = l.optedOut
        ? `<span class="lead-pill pill-opted-out">${t(loc, "ov.pillOptedOut")}</span>`
        : l.escalated
          ? `<span class="lead-pill pill-escalated">${t(loc, "ov.pillNeedsHuman")}</span>`
          : l.qualificationStatus === "qualified"
            ? `<span class="lead-pill pill-qualified">${t(loc, "ov.pillQualified")}</span>`
            : l.qualificationStatus === "qualifying"
              ? `<span class="lead-pill pill-qualifying">${t(loc, "ov.pillQualifying")}</span>`
              : `<span class="lead-pill pill-new">${escapeHtml(l.qualificationStatus)}</span>`;
      const when = friendlyDate(l.lastMessageAt);
      const dim = (label: string, value: string | null) =>
        value ? `<div>${label}: <b>${escapeHtml(value)}</b></div>` : "";
      const fields = [
        dim(t(loc, "ov.fArea"), l.area),
        dim(t(loc, "ov.fBeds"), l.bedrooms),
        dim(t(loc, "ov.fBudget"), l.budgetMax ? formatAed(l.budgetMax, loc) : null),
        dim(t(loc, "ov.fTimeline"), l.timeline),
        dim(t(loc, "ov.fFinancing"), l.financing),
      ]
        .filter(Boolean)
        .join("");
      const hasFields = fields.length > 0;
      const phoneEnc = encodeURIComponent(l.phone);
      return `<div class="lead-card-v2">
        <div class="lead-card-body">
          <div class="lead-row1">
            <span class="lead-phone">${bidiIsolate(escapeHtml(l.phone))}</span>
            <span>${pill} <span class="lead-when">${when}</span></span>
          </div>
          ${hasFields ? `<div class="lead-fields">${fields}</div>` : ""}
        </div>
        <div class="lead-actions">
          <a class="btn-row btn-row-primary" href="/dashboard/${slugEnc}/leads/${phoneEnc}">${t(loc, "ov.viewDetails")}</a>
          <a class="btn-row btn-row-magic" href="/dashboard/${slugEnc}/leads/${phoneEnc}?analyse=1">${t(loc, "ov.analyse")}</a>
          <a class="btn-row btn-row-secondary" href="/chat/${phoneEnc}">${t(loc, "ov.openChat")}</a>
        </div>
      </div>`;
    })
    .join("");
}

function renderTrendChart(trend: DashboardSummary["trend"]): string {
  if (trend.length === 0) {
    return `<div style="color: var(--muted); text-align: center; padding: 1.5rem 0;">${t(currentLocale(), "ov.noReports")}</div>`;
  }
  const max = Math.max(20, ...trend.map((t) => t.leakRate ?? 0));
  const bars = trend
    .map((t) => {
      if (t.leakRate == null) return `<div class="bar empty" style="height:2px"></div>`;
      const h = Math.max(2, Math.round((t.leakRate / max) * 80));
      return `<div class="bar" style="height:${h}px" title="${t.date}: ${t.leakRate}%"></div>`;
    })
    .join("");
  const labels = trend.map((t) => `<span>${t.date.slice(5)}</span>`).join("");
  return `<div class="trend-row">${bars}</div><div class="trend-labels">${labels}</div>`;
}

// ============================================================================
// Operator views: lead detail, escalation queue, agents, listings, AI pause
// ============================================================================

const OP_BASE_STYLES = `
  :root {
    --bg: #FFFFFF; --bg-alt: #F0F6F3; --fg: #0E1116; --fg-soft: #3E4855;
    --muted: #8A94A2; --card: #FFFFFF; --line: #E5E9ED;
    --brand: #0B4A3A; --brand-hover: #083327; --brand-soft: #CFE3DA; --brand-tint: #F0F6F3;
    --accent: #D4623E; --accent-hover: #B85432; --accent-soft: #FAD9CA;
    --green: #2E7D5B; --red: #D4623E;
    --user-bubble: #0B4A3A; --agent-bubble: #FFFFFF;
    --sidebar-w: 240px;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0E1116; --bg-alt: #181B20; --fg: #F5F6F7; --fg-soft: #B7BEC8; --muted: #8A94A2; --card: #181B20; --line: #2A2F36; --brand-soft: #1F4135; --brand-tint: #14241E; --agent-bubble: #181B20; }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg-alt); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  .app { display: flex; min-height: 100vh; }

  /* Sidebar */
  .sidebar { width: var(--sidebar-w); flex-shrink: 0; background: var(--card); border-inline-end: 1px solid var(--line); display: flex; flex-direction: column; position: sticky; top: 0; height: 100vh; }
  .sidebar .brand { padding: 1.25rem 1.25rem 0.75rem; border-bottom: 1px solid var(--line); }
  .sidebar .brand-mark { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.5rem; }
  .sidebar .brand-dot { width: 10px; height: 10px; border-radius: 999px; background: var(--brand); flex-shrink: 0; }
  .sidebar .brand-name { font-size: 0.9375rem; font-weight: 700; color: var(--brand); letter-spacing: -0.01em; }
  .sidebar .brand-status { font-size: 0.6875rem; color: var(--muted); display: flex; align-items: center; gap: 0.375rem; }
  .sidebar .side-nav { flex: 1; overflow-y: auto; padding: 0.75rem 0.625rem; }
  .sidebar .side-nav-section { font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; padding: 0.75rem 0.625rem 0.375rem; }
  .sidebar .side-nav a { display: flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0.625rem; border-radius: 8px; color: var(--fg-soft); text-decoration: none; font-size: 0.875rem; font-weight: 500; margin-bottom: 0.125rem; transition: background 100ms, color 100ms; }
  .sidebar .side-nav a:hover { background: var(--brand-tint); color: var(--fg); }
  .sidebar .side-nav a.active { background: var(--brand-soft); color: var(--brand); font-weight: 600; }
  .sidebar .side-nav a .ico { font-size: 1rem; line-height: 1; opacity: 0.85; width: 18px; display: inline-block; text-align: center; }
  .sidebar .side-nav a.add { color: var(--muted); border: 1px dashed var(--line); margin-top: 0.25rem; }
  .sidebar .side-nav a.add:hover { color: var(--brand); border-color: var(--brand-soft); background: var(--brand-tint); }
  .sidebar-footer { padding: 0.75rem 1rem 1rem; border-top: 1px solid var(--line); }
  .dev-toggle { display: flex; align-items: center; gap: 0.5rem; font-size: 0.8125rem; color: var(--fg-soft); cursor: pointer; user-select: none; }
  .dev-toggle .switch { position: relative; width: 32px; height: 18px; background: var(--line); border-radius: 999px; transition: background 150ms; flex-shrink: 0; }
  .dev-toggle .switch::after { content: ""; position: absolute; top: 2px; inset-inline-start: 2px; width: 14px; height: 14px; background: white; border-radius: 999px; transition: inset-inline-start 150ms; box-shadow: 0 1px 2px rgba(0,0,0,0.2); }
  .dev-toggle input { display: none; }
  .dev-toggle.on .switch { background: var(--brand); }
  .dev-toggle.on .switch::after { inset-inline-start: 16px; }
  .dev-toggle .label { line-height: 1; }
  .dev-toggle .sub { font-size: 0.6875rem; color: var(--muted); display: block; margin-top: 0.125rem; }
  .locale-link { display:block; text-align:center; font-size:0.75rem; color:var(--muted); text-decoration:none; padding-block:0.375rem; margin-block-end:0.375rem; border-radius:8px; }
  .locale-link:hover { background:var(--brand-tint); color:var(--brand); }
  .signout-btn { background:none; border:none; width:100%; padding-block:0.5rem; padding-inline:0.625rem; cursor:pointer; text-align:start; font:inherit; color:var(--muted); font-size:0.8125rem; border-radius:8px; }
  .signout-ico { margin-inline-end:0.375rem; }
  .install-btn { width: 100%; display: flex; align-items: center; justify-content: center; gap: 0.5rem; background: var(--brand); color: white; border: none; padding: 0.5rem 0.75rem; border-radius: 8px; font-size: 0.8125rem; font-weight: 600; cursor: pointer; margin-bottom: 0.625rem; transition: background 150ms; }
  .install-btn:hover { background: var(--brand-hover); }

  /* Main content */
  .main { flex: 1; min-width: 0; padding: 1.25rem 1.5rem 2rem; max-width: calc(100vw - var(--sidebar-w)); }
  @media (max-width: 720px) {
    .app { flex-direction: column; }
    .sidebar { width: 100%; height: auto; position: static; border-inline-end: none; border-block-end: 1px solid var(--line); }
    .sidebar .side-nav { display: flex; gap: 0.125rem; overflow-x: auto; padding: 0.5rem; }
    .sidebar .side-nav a { white-space: nowrap; }
    .sidebar .side-nav a.add { display: none; }
    .sidebar-footer { padding: 0.5rem 1rem; }
    .sidebar .brand { padding: 0.875rem 1rem 0.5rem; }
    .sidebar .side-nav-section { display: none; }
    .main { padding: 1rem; max-width: 100%; }
  }

  .page-header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 1.25rem; gap: 0.75rem; flex-wrap: wrap; }
  .page-header h1 { font-size: 1.375rem; margin: 0 0 0.25rem 0; color: var(--fg); letter-spacing: -0.01em; font-weight: 700; }
  .page-header .crumb { font-size: 0.75rem; color: var(--muted); margin-bottom: 0.25rem; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }
  .page-header .actions { display: flex; gap: 0.5rem; align-items: center; }
  .badge { display: inline-block; padding: 0.1875rem 0.625rem; border-radius: 999px; font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.02em; }
  .badge-active { background: var(--brand-soft); color: var(--brand); }
  .badge-paused { background: var(--accent-soft); color: var(--accent); }
  .badge-dev { background: var(--accent-soft); color: var(--accent); }
  .pause-btn { background: var(--accent); color: white; border: none; padding: 0.4375rem 0.875rem; border-radius: 8px; font-size: 0.75rem; font-weight: 600; cursor: pointer; transition: background 150ms; }
  .pause-btn:hover { background: var(--accent-hover); }
  .resume-btn { background: var(--brand); color: white; border: none; padding: 0.4375rem 0.875rem; border-radius: 8px; font-size: 0.75rem; font-weight: 600; cursor: pointer; transition: background 150ms; }
  .resume-btn:hover { background: var(--brand-hover); }
  .btn-primary { background: var(--brand); color: white; border: none; padding: 0.5rem 1rem; border-radius: 8px; font-size: 0.875rem; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-block; transition: background 150ms; }
  .btn-primary:hover { background: var(--brand-hover); }
  .btn-secondary { background: var(--card); color: var(--fg); border: 1px solid var(--line); padding: 0.5rem 1rem; border-radius: 8px; font-size: 0.875rem; font-weight: 500; cursor: pointer; text-decoration: none; display: inline-block; }
  .btn-secondary:hover { border-color: var(--brand-soft); color: var(--brand); }

  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.125rem; margin-bottom: 0.75rem; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  a.card { transition: border-color 150ms, transform 150ms; color: inherit; text-decoration: none; display: block; }
  a.card:hover { border-color: var(--brand-soft); }
  a.card:active { transform: scale(0.998); }
  h2.section { font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin: 1.25rem 0 0.5rem 0; font-weight: 600; }

  /* Stats grid (overview page) */
  .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 0.75rem; margin-bottom: 1.25rem; }
  .stat-card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.125rem; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  .stat-card .label { font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 0.375rem; font-weight: 600; }
  .stat-card .value { font-size: 1.875rem; font-weight: 700; line-height: 1; color: var(--fg); letter-spacing: -0.02em; }
  .stat-card .sub { font-size: 0.75rem; color: var(--fg-soft); margin-top: 0.375rem; }
  .stat-card.highlight { background: linear-gradient(135deg, var(--brand-tint) 0%, var(--card) 100%); border-color: var(--brand-soft); grid-column: span 2; }
  @media (max-width: 480px) { .stat-card.highlight { grid-column: span 1; } }
  .trend { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.125rem; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  .trend h2 { font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin: 0 0 0.625rem 0; font-weight: 600; }
  .trend-row { display: flex; align-items: end; gap: 4px; height: 80px; margin: 0.5rem 0; }
  .bar { flex: 1; background: var(--brand); border-radius: 4px 4px 0 0; min-height: 2px; transition: background 150ms; }
  .bar.empty { background: var(--line); }
  .trend-labels { display: flex; gap: 4px; font-size: 0.625rem; color: var(--muted); }
  .trend-labels span { flex: 1; text-align: center; }

  table { width: 100%; border-collapse: collapse; font-size: 0.875rem; }
  table th, table td { text-align: start; padding: 0.625rem 0.5rem; border-bottom: 1px solid var(--line); }
  table th { font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; background: var(--brand-tint); }
  table tr:last-child td { border-bottom: none; }
  table tr:hover td { background: var(--brand-tint); }
  .empty { color: var(--muted); text-align: center; padding: 1.5rem 0; font-size: 0.875rem; }
  .empty-state { background: var(--card); border: 1px dashed var(--line); border-radius: 14px; padding: 2.5rem 1.5rem; text-align: center; }
  .empty-state-glyph { font-size: 2.5rem; color: var(--brand-soft); line-height: 1; margin-bottom: 0.75rem; }
  .empty-state-title { font-size: 1rem; font-weight: 700; color: var(--fg); margin-bottom: 0.375rem; }
  .empty-state-sub { color: var(--muted); font-size: 0.875rem; line-height: 1.5; }
  .empty-state-sub a { color: var(--brand); }

  /* Attention banner */
  .attention-banner { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.125rem; margin-bottom: 1.25rem; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  .attention-banner.attention-calm { border-color: var(--brand-soft); background: linear-gradient(135deg, var(--brand-tint) 0%, var(--card) 100%); display: flex; align-items: center; gap: 0.875rem; }
  .attention-banner.attention-calm .calm-icon { width: 36px; height: 36px; border-radius: 999px; background: var(--brand); color: white; display: flex; align-items: center; justify-content: center; font-size: 1.125rem; flex-shrink: 0; }
  .attention-banner.attention-calm .attention-text { font-weight: 600; color: var(--fg); }
  .attention-banner.attention-calm .attention-sub { color: var(--fg-soft); font-size: 0.875rem; margin-top: 0.125rem; }
  .attention-list { display: flex; flex-direction: column; gap: 0.5rem; }
  .attention-item { display: flex; align-items: center; gap: 0.75rem; padding: 0.625rem 0.75rem; border-radius: 10px; background: var(--bg-alt); text-decoration: none; color: var(--fg); transition: background 100ms; }
  .attention-item:hover { background: var(--accent-soft); }
  .attention-icon { width: 32px; height: 32px; border-radius: 999px; display: flex; align-items: center; justify-content: center; font-weight: 700; flex-shrink: 0; }
  .attention-icon-warn { background: var(--accent); color: white; }
  .attention-text { font-weight: 600; font-size: 0.9375rem; }
  .attention-sub { color: var(--muted); font-size: 0.8125rem; margin-top: 0.125rem; line-height: 1.4; }

  /* Search box / section header with right-aligned form */
  .section-head { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin: 1.25rem 0 0.625rem; flex-wrap: wrap; }
  .search-form { display: flex; align-items: center; gap: 0.5rem; }
  .search-form input[type="search"] { padding: 0.5rem 0.75rem; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--fg); font-size: 0.875rem; min-width: 220px; font-family: inherit; }
  .search-form input[type="search"]:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-soft); }
  .search-clear { color: var(--muted); font-size: 0.8125rem; text-decoration: none; }
  .search-clear:hover { color: var(--brand); }
  @media (max-width: 600px) { .search-form input[type="search"] { min-width: 0; flex: 1; } .section-head { flex-direction: column; align-items: stretch; } .search-form { width: 100%; } }

  /* Confirmation modal — replaces native confirm() */
  dialog.confirm-modal { padding: 0; border: none; border-radius: 16px; max-width: 28rem; width: calc(100vw - 2rem); background: var(--card); color: var(--fg); box-shadow: 0 20px 60px rgba(11, 74, 58, 0.25); animation: modal-in 180ms ease-out; }
  dialog.confirm-modal::backdrop { background: rgba(14, 17, 22, 0.4); animation: backdrop-in 180ms ease-out; }
  @keyframes modal-in { from { opacity: 0; transform: translateY(8px) scale(0.97); } to { opacity: 1; transform: translateY(0) scale(1); } }
  @keyframes backdrop-in { from { opacity: 0; } to { opacity: 1; } }
  .confirm-modal .modal-icon { width: 44px; height: 44px; border-radius: 999px; display: flex; align-items: center; justify-content: center; font-size: 1.25rem; margin: 1.5rem 1.5rem 0; }
  .confirm-modal .modal-title { font-size: 1.125rem; font-weight: 700; margin: 0.875rem 1.5rem 0.5rem; color: var(--fg); letter-spacing: -0.01em; }
  .confirm-modal .modal-body { margin: 0 1.5rem 1.25rem; color: var(--fg-soft); font-size: 0.9375rem; line-height: 1.5; }
  .confirm-modal .modal-actions { display: flex; gap: 0.5rem; padding: 1rem 1.5rem 1.5rem; border-top: 1px solid var(--line); justify-content: flex-end; }
  .confirm-modal .modal-actions .btn-secondary, .confirm-modal .modal-actions button { font-size: 0.875rem; padding: 0.5rem 1rem; }

  /* Toast — auto-dismissing success notification */
  .toast { position: fixed; top: 1rem; inset-inline-end: 1rem; z-index: 1000; background: var(--card); color: var(--fg); border: 1px solid var(--brand-soft); border-inline-start: 3px solid var(--brand); border-radius: 10px; padding: 0.75rem 1rem; box-shadow: 0 8px 24px rgba(11, 74, 58, 0.15); display: flex; align-items: center; gap: 0.625rem; animation: toast-in 200ms ease-out, toast-out 200ms ease-in 4.8s forwards; max-width: 22rem; }
  .toast-icon { width: 24px; height: 24px; border-radius: 999px; background: var(--brand); color: white; display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 0.8125rem; font-weight: 700; }
  .toast-text { font-size: 0.875rem; font-weight: 500; }
  @keyframes toast-in { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: translateY(0); } }
  @keyframes toast-out { to { opacity: 0; transform: translateY(-8px); } }

  /* Filter tab strip (used on listings + leads) */
  .filter-tabs { display: flex; gap: 0.25rem; flex-wrap: wrap; margin-bottom: 0.875rem; padding: 0.25rem; background: var(--bg-alt); border-radius: 10px; }
  .filter-tabs a { padding: 0.4375rem 0.75rem; border-radius: 7px; text-decoration: none; color: var(--fg-soft); font-size: 0.8125rem; font-weight: 500; transition: background 100ms, color 100ms; }
  .filter-tabs a:hover { color: var(--fg); }
  .filter-tabs a.active { background: var(--card); color: var(--brand); font-weight: 600; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.06); }

  /* Pill icons */
  .pill-with-icon { display: inline-flex; align-items: center; gap: 0.25rem; }
  .pill-with-icon::before { content: attr(data-ico); font-weight: 900; font-size: 0.875em; }

  /* Avatars (deterministic-color initials) */
  .avatar { display: inline-flex; align-items: center; justify-content: center; border-radius: 999px; color: white; font-weight: 600; flex-shrink: 0; letter-spacing: -0.02em; }
  .avatar-row { display: flex; align-items: center; gap: 0.625rem; }
  .avatar-row-text { display: flex; flex-direction: column; min-width: 0; }
  .avatar-row-name { font-weight: 600; color: var(--fg); }
  .avatar-row-sub { color: var(--muted); font-size: 0.75rem; }

  /* Edit link in tables */
  .table-edit-link { color: var(--brand); font-size: 0.8125rem; font-weight: 600; text-decoration: none; padding: 0.25rem 0.5rem; border-radius: 6px; }
  .table-edit-link:hover { background: var(--brand-tint); }

  /* Lead analysis card */
  .analysis-card { background: linear-gradient(135deg, var(--brand-tint) 0%, var(--card) 100%); border-color: var(--brand-soft); }
  .analysis-head { display: flex; align-items: center; gap: 0.625rem; margin-bottom: 0.625rem; }
  .analysis-icon { width: 32px; height: 32px; border-radius: 999px; background: var(--brand); color: white; display: flex; align-items: center; justify-content: center; font-size: 1rem; flex-shrink: 0; }
  .analysis-title { font-weight: 700; color: var(--brand); font-size: 0.9375rem; }
  .analysis-sub { color: var(--muted); font-size: 0.6875rem; margin-top: 0.0625rem; }
  .analysis-body { margin: 0; line-height: 1.55; color: var(--fg); font-size: 0.9375rem; }

  /* Magic button on lead rows */
  .btn-row-magic { color: var(--brand); border-inline-start: 1px solid var(--line); display: flex; align-items: center; justify-content: center; gap: 0.25rem; }
  .btn-row-magic:hover { background: var(--brand-tint); }
  .btn-row-magic::before { content: "✦"; font-weight: 700; }

  /* Lead card v2 — explicit action buttons instead of whole-card link */
  .lead-card-v2 { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 0; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); overflow: hidden; transition: border-color 150ms; }
  .lead-card-v2:hover { border-color: var(--brand-soft); }
  .lead-card-v2 .lead-card-body { padding: 0.9375rem 1.125rem; }
  .lead-card-v2 .lead-actions { display: flex; gap: 0; border-top: 1px solid var(--line); }
  .btn-row { flex: 1; padding: 0.75rem 1rem; text-align: center; text-decoration: none; font-size: 0.8125rem; font-weight: 600; transition: background 100ms; }
  .btn-row-primary { color: var(--brand); }
  .btn-row-primary:hover { background: var(--brand-tint); }
  .btn-row-secondary { color: var(--fg-soft); border-inline-start: 1px solid var(--line); }
  .btn-row-secondary:hover { background: var(--bg-alt); color: var(--fg); }
  .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5rem 1rem; font-size: 0.875rem; }
  .meta-grid div { padding: 0.25rem 0; }
  .meta-grid .lbl { color: var(--muted); font-size: 0.6875rem; text-transform: uppercase; letter-spacing: 0.06em; font-weight: 600; }

  /* Lead card on overview */
  .leads-list { display: flex; flex-direction: column; gap: 0.5rem; }
  .lead-card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 0.9375rem 1.125rem; display: block; text-decoration: none; color: var(--fg); transition: border-color 150ms, transform 150ms; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  .lead-card:hover { border-color: var(--brand-soft); }
  .lead-card:active { transform: scale(0.998); }
  .lead-row1 { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; }
  .lead-phone { font-weight: 600; font-size: 0.9375rem; color: var(--fg); }
  .lead-pill { display: inline-block; padding: 0.125rem 0.5rem; border-radius: 999px; font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.01em; }
  .lead-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 0.25rem 0.75rem; margin-top: 0.5rem; font-size: 0.75rem; }
  .lead-fields div { color: var(--muted); }
  .lead-fields b { color: var(--fg); font-weight: 600; }
  .lead-when { font-size: 0.6875rem; color: var(--muted); }

  /* Chat */
  .chat-thread { display: flex; flex-direction: column; gap: 0.375rem; padding: 0.5rem 0; }
  .turn { display: flex; flex-direction: column; max-width: 78%; }
  .turn-user { align-self: flex-end; align-items: flex-end; }
  .turn-agent { align-self: flex-start; align-items: flex-start; }
  .bubble { padding: 0.5rem 0.75rem; border-radius: 14px; line-height: 1.45; word-wrap: break-word; white-space: pre-wrap; font-size: 0.875rem; }
  .turn-user .bubble { background: var(--user-bubble); color: white; border-end-end-radius: 4px; }
  .turn-agent .bubble { background: var(--agent-bubble); border: 1px solid var(--line); border-end-start-radius: 4px; }
  .bubble-translation { margin-block-start: 0.4375rem; padding-block-start: 0.4375rem; border-block-start: 1px dashed rgba(127,127,127,0.45); font-size: 0.8125rem; opacity: 0.85; }
  .bubble-translation-lbl { display: block; font-size: 0.625rem; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.7; margin-block-end: 0.125rem; }
  .turn-system { align-self: center; color: var(--muted); font-size: 0.6875rem; font-style: italic; padding: 0.25rem 0; }
  .turn-meta { font-size: 0.625rem; color: var(--muted); margin-top: 0.125rem; padding: 0 0.5rem; }

  /* Pills */
  .pill { display: inline-block; padding: 0.125rem 0.5rem; border-radius: 999px; font-size: 0.6875rem; font-weight: 600; letter-spacing: 0.01em; }
  .pill-qualified { background: var(--green); color: white; }
  .pill-qualifying { background: var(--brand-soft); color: var(--brand); }
  .pill-new { background: var(--bg-alt); color: var(--fg-soft); border: 1px solid var(--line); }
  .pill-escalated { background: var(--accent); color: white; }
  .pill-opted-out { background: var(--fg-soft); color: white; }
  .pill-active { background: var(--brand-soft); color: var(--brand); }
  .pill-inactive { background: var(--bg-alt); color: var(--fg-soft); border: 1px solid var(--line); }
  .pill-sale { background: var(--brand); color: white; }
  .pill-rent { background: var(--accent); color: white; }
  .back { color: var(--muted); text-decoration: none; font-size: 0.875rem; }
  .back:hover { color: var(--brand); }
  .back-bar { display: flex; align-items: center; gap: 0.625rem; padding: 0.625rem 0.875rem; background: var(--card); border: 1px solid var(--line); border-radius: 12px; margin-bottom: 0.75rem; box-shadow: 0 1px 2px rgba(11, 74, 58, 0.04); }
  .back-link { color: var(--brand); font-weight: 600; text-decoration: none; font-size: 0.875rem; padding: 0.25rem 0.5rem; border-radius: 6px; }
  .back-link:hover { background: var(--brand-tint); }
  .back-sep { color: var(--muted); }
  .lead-hero { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; margin-bottom: 0.75rem; padding: 1.25rem; }
  .lead-hero-name { font-size: 1.25rem; font-weight: 700; letter-spacing: -0.01em; color: var(--fg); }
  .lead-hero-phone { color: var(--muted); font-size: 0.875rem; margin-top: 0.125rem; font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace; }
  code { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace; font-size: 0.8125em; }

  /* Forms */
  .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
  .form-grid .full { grid-column: span 2; }
  @media (max-width: 600px) { .form-grid { grid-template-columns: 1fr; } .form-grid .full { grid-column: span 1; } }
  .field label { display: block; font-size: 0.6875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 0.375rem; font-weight: 600; }
  .field input[type="text"], .field input[type="number"], .field input[type="email"], .field select, .field textarea { width: 100%; padding: 0.625rem 0.75rem; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: var(--fg); font-size: 0.875rem; font-family: inherit; }
  .field textarea { resize: vertical; min-height: 80px; }
  .field input:focus, .field select:focus, .field textarea:focus { outline: none; border-color: var(--brand); box-shadow: 0 0 0 3px var(--brand-soft); }
  .field .hint { font-size: 0.75rem; color: var(--muted); margin-top: 0.25rem; }
  .field .check { display: flex; align-items: center; gap: 0.5rem; padding: 0.625rem 0; }
  .field .check input { width: auto; }
  .form-error { background: var(--accent-soft); color: var(--accent-hover); border: 1px solid var(--accent); border-radius: 8px; padding: 0.75rem 1rem; margin-bottom: 1rem; font-size: 0.875rem; }
  .form-actions { display: flex; gap: 0.5rem; margin-top: 1.25rem; padding-top: 1.25rem; border-top: 1px solid var(--line); }

  /* Dev mode trace view */
  .dev-banner { background: var(--accent-soft); color: var(--accent-hover); border: 1px solid var(--accent); border-radius: 10px; padding: 0.625rem 1rem; margin-bottom: 1rem; font-size: 0.8125rem; display: flex; align-items: center; gap: 0.5rem; }
  .trace-step { background: var(--bg-alt); border: 1px solid var(--line); border-radius: 10px; padding: 0.75rem 1rem; margin: 0.375rem 0; font-size: 0.8125rem; }
  .trace-step .step-head { display: flex; align-items: center; gap: 0.5rem; margin-bottom: 0.375rem; }
  .trace-step .step-arrow { color: var(--muted); }
  .trace-step .step-name { font-weight: 600; color: var(--brand); font-family: ui-monospace, monospace; }
  .trace-step .step-result { font-size: 0.6875rem; color: var(--muted); margin-inline-start: auto; }
  .trace-step pre { margin: 0.375rem 0 0 0; padding: 0.5rem 0.625rem; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; font-size: 0.6875rem; overflow-x: auto; line-height: 1.4; max-height: 200px; }
  .trace-tool-ok { color: var(--green); }
  .trace-tool-err { color: var(--accent); }
`;

function renderSidebar(
  brokerageName: string,
  slug: string,
  active: string,
  aiPaused: boolean,
  devMode: boolean,
  returnPath: string,
  role: Role = "admin",
): string {
  const loc = currentLocale();
  const link = (key: string, label: string, ico: string, href: string, extraCls = "") =>
    `<a class="${active === key ? "active" : ""} ${extraCls}" href="${href}"><span class="ico">${ico}</span><span>${label}</span></a>`;
  const slugEnc = encodeURIComponent(slug);
  const isAdmin = role === "admin";
  const isAgent = role === "agent";
  const switchTo = loc === "ar" ? "en" : "ar";
  const switchLabel = loc === "ar" ? "English" : "العربية";
  const switchSep = returnPath.includes("?") ? "&" : "?";
  return `<aside class="sidebar">
  <div class="brand">
    <div class="brand-mark">
      <span class="brand-dot"></span>
      <span class="brand-name">${escapeHtml(brokerageName)}</span>
    </div>
    <div class="brand-status">
      ${aiPaused ? `<span class="badge badge-paused">${t(loc, "shell.aiPausedBadge")}</span>` : `<span class="badge badge-active">${t(loc, "shell.aiActive")}</span>`}
      ${devMode ? `<span class="badge badge-dev">Dev</span>` : ""}
      <span class="badge" style="background:var(--brand-tint);color:var(--brand);">${role}</span>
    </div>
  </div>

  <nav class="side-nav">
    ${isAgent ? link("me", t(loc, "nav.myDay"), "★", `/dashboard/${slugEnc}/me`) : ""}
    ${link("overview", t(loc, "nav.overview"), "▦", `/dashboard/${slugEnc}`)}
    ${link("escalations", t(loc, "nav.escalations"), "!", `/dashboard/${slugEnc}/escalations`)}

    <div class="side-nav-section">${t(loc, "nav.inventory")}</div>
    ${link("listings", t(loc, "nav.listings"), "⌂", `/dashboard/${slugEnc}/listings`)}
    ${isAdmin ? link("listings-new", t(loc, "nav.addListing"), "+", `/dashboard/${slugEnc}/listings/new`, "add") : ""}
    ${link("off-plan", t(loc, "nav.offPlan"), "▭", `/dashboard/${slugEnc}/off-plan`)}
    ${isAdmin ? link("off-plan-new", t(loc, "nav.addOffPlan"), "+", `/dashboard/${slugEnc}/off-plan/new`, "add") : ""}
    ${isAdmin ? link("eois", t(loc, "nav.eois"), "◈", `/dashboard/${slugEnc}/eois`) : ""}

    <div class="side-nav-section">${t(loc, "nav.people")}</div>
    ${link("agents", t(loc, "nav.agents"), "◯", `/dashboard/${slugEnc}/agents`)}
    ${isAdmin ? link("agents-new", t(loc, "nav.addAgent"), "+", `/dashboard/${slugEnc}/agents/new`, "add") : ""}
    ${isAdmin ? link("members", t(loc, "nav.members"), "⚇", `/dashboard/${slugEnc}/members`) : ""}

    ${
      isAdmin
        ? `<div class="side-nav-section">${t(loc, "nav.configuration")}</div>
    ${link("settings", t(loc, "nav.settings"), "⚙", `/dashboard/${slugEnc}/settings`)}
    ${link("activity", t(loc, "nav.activityLog"), "▤", `/dashboard/${slugEnc}/activity`)}`
        : ""
    }
  </nav>

  <div class="sidebar-footer">
    <button id="pwa-install-btn" class="install-btn" style="display:none;" onclick="installPwa()">
      <span style="font-size:1.125em;">↓</span> ${t(loc, "shell.installApp")}
    </button>
    <a class="locale-link" href="${escapeHtml(returnPath)}${switchSep}lang=${switchTo}">🌐 ${switchLabel}</a>
    <form method="POST" action="/dashboard/${slugEnc}/dev-mode">
      <input type="hidden" name="enable" value="${devMode ? "0" : "1"}">
      <input type="hidden" name="return" value="${escapeHtml(returnPath)}">
      <button type="submit" class="dev-toggle ${devMode ? "on" : ""}" style="background:none;border:none;width:100%;padding:0;cursor:pointer;text-align:start;font:inherit;color:inherit;">
        <span class="switch"></span>
        <span class="label">${t(loc, "shell.devMode")}<span class="sub">${devMode ? t(loc, "shell.devModeOn") : t(loc, "shell.devModeOff")}</span></span>
      </button>
    </form>
    <form method="POST" action="/logout" style="margin-block-start:0.5rem;">
      <button type="submit" class="signout-btn">
        <span class="signout-ico">↪</span> ${t(loc, "common.signOut")}
      </button>
    </form>
  </div>
</aside>`;
}

function renderAiPauseToggle(slug: string, paused: boolean): string {
  const loc = currentLocale();
  const slugEnc = encodeURIComponent(slug);
  if (paused) {
    return `<form id="ai-resume-form" method="POST" action="/dashboard/${slugEnc}/ai-pause" style="display:inline">
      <input type="hidden" name="action" value="resume">
      <button type="button" class="resume-btn" onclick="document.getElementById('ai-resume-modal').showModal()">${t(loc, "shell.resumeAi")}</button>
    </form>
    <dialog id="ai-resume-modal" class="confirm-modal">
      <div class="modal-icon" style="background: var(--brand-soft); color: var(--brand);">▶</div>
      <h3 class="modal-title">${t(loc, "shell.resumeModalTitle")}</h3>
      <p class="modal-body">${t(loc, "shell.resumeModalBody")}</p>
      <div class="modal-actions">
        <button type="button" class="btn-secondary" onclick="document.getElementById('ai-resume-modal').close()">${t(loc, "shell.cancel")}</button>
        <button type="button" class="resume-btn" onclick="document.getElementById('ai-resume-form').submit()">${t(loc, "shell.resumeAi")}</button>
      </div>
    </dialog>`;
  }
  return `<form id="ai-pause-form" method="POST" action="/dashboard/${slugEnc}/ai-pause" style="display:inline">
    <input type="hidden" name="action" value="pause">
    <input type="hidden" name="reason" value="manual">
    <button type="button" class="pause-btn" onclick="document.getElementById('ai-pause-modal').showModal()">${t(loc, "shell.pauseAi")}</button>
  </form>
  <dialog id="ai-pause-modal" class="confirm-modal">
    <div class="modal-icon" style="background: var(--accent-soft); color: var(--accent);">⏸</div>
    <h3 class="modal-title">${t(loc, "shell.pauseModalTitle")}</h3>
    <p class="modal-body">${t(loc, "shell.pauseModalBody")}</p>
    <div class="modal-actions">
      <button type="button" class="btn-secondary" onclick="document.getElementById('ai-pause-modal').close()">${t(loc, "shell.cancel")}</button>
      <button type="button" class="pause-btn" onclick="document.getElementById('ai-pause-form').submit()">${t(loc, "shell.pauseConfirm")}</button>
    </div>
  </dialog>`;
}

function opPageShell(opts: {
  brokerageName: string;
  slug: string;
  active: string;
  title: string;
  crumb?: string;
  body: string;
  aiPaused: boolean;
  devMode: boolean;
  returnPath?: string;
  headerActions?: string;
  toast?: string | null;
  role?: Role;
}): string {
  const slugEnc = encodeURIComponent(opts.slug);
  const returnPath = opts.returnPath ?? `/dashboard/${slugEnc}`;
  const role: Role = opts.role ?? "admin";
  // AI pause toggle is admin-only; everyone else gets no header action.
  const actions =
    opts.headerActions ?? (role === "admin" ? renderAiPauseToggle(opts.slug, opts.aiPaused) : "");
  const toastHtml = opts.toast ? renderToast(opts.toast) : "";
  const loc = currentLocale();
  return `<!doctype html><html lang="${loc}" dir="${dirFor(loc)}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(opts.title)} · ${escapeHtml(opts.brokerageName)} · Thretrix</title>
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0B4A3A">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Thretrix">
<link rel="apple-touch-icon" href="/icon-192.png">
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<style>${OP_BASE_STYLES}</style>
</head><body>
<div class="app">
${renderSidebar(opts.brokerageName, opts.slug, opts.active, opts.aiPaused, opts.devMode, returnPath, role)}
<main class="main">
  ${toastHtml}
  <div class="page-header">
    <div>
      ${opts.crumb ? `<div class="crumb">${escapeHtml(opts.crumb)}</div>` : ""}
      <h1>${escapeHtml(opts.title)}</h1>
    </div>
    <div class="actions">${actions}</div>
  </div>
  ${opts.devMode ? `<div class="dev-banner">${t(loc, "shell.devBanner")}</div>` : ""}
  ${opts.body}
</main>
</div>

<dialog id="pwa-ios-modal" class="confirm-modal">
  <div class="modal-icon" style="background: var(--brand-soft); color: var(--brand);">↓</div>
  <h3 class="modal-title">${t(loc, "shell.pwaTitle")}</h3>
  <div class="modal-body" style="padding-block-end: 0;">
    <ol style="margin: 0; padding-inline-start: 1.25rem; line-height: 1.7;">
      <li>${t(loc, "shell.pwaStep1")}</li>
      <li>${t(loc, "shell.pwaStep2")}</li>
      <li>${t(loc, "shell.pwaStep3")}</li>
    </ol>
    <p style="margin-block-start: 0.875rem; margin-block-end: 0; color: var(--muted); font-size: 0.8125rem;">${t(loc, "shell.pwaFoot")}</p>
  </div>
  <div class="modal-actions">
    <button type="button" class="btn-primary" onclick="document.getElementById('pwa-ios-modal').close()">${t(loc, "shell.gotIt")}</button>
  </div>
</dialog>

<script>
(function(){
  // Register service worker (Chrome install criteria + future caching)
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(function(e){ console.warn("sw register failed", e); });
  }

  // Detect environment
  var isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  var ua = navigator.userAgent;
  var isIOS = /iPad|iPhone|iPod/.test(ua) && !window.MSStream;
  var btn = document.getElementById("pwa-install-btn");
  if (!btn) return;

  // Already installed → don't show button
  if (isStandalone) return;

  var deferredPrompt = null;

  // Chrome / Edge / Android: capture the beforeinstallprompt event
  window.addEventListener("beforeinstallprompt", function(e){
    e.preventDefault();
    deferredPrompt = e;
    btn.style.display = "flex";
  });

  // iOS Safari never fires beforeinstallprompt — but we can still show the
  // button and pop instructions. Show it immediately on iOS.
  if (isIOS) {
    btn.style.display = "flex";
  }

  window.installPwa = function(){
    if (deferredPrompt) {
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then(function(choice){
        if (choice.outcome === "accepted") btn.style.display = "none";
        deferredPrompt = null;
      });
    } else if (isIOS) {
      var modal = document.getElementById("pwa-ios-modal");
      if (modal && typeof modal.showModal === "function") modal.showModal();
    } else {
      // Desktop browsers that don't expose beforeinstallprompt
      var modal = document.getElementById("pwa-ios-modal");
      if (modal && typeof modal.showModal === "function") modal.showModal();
    }
  };

  // Hide the button if the app gets installed by other means (Add-to-Home-Screen on Android)
  window.addEventListener("appinstalled", function(){
    btn.style.display = "none";
    deferredPrompt = null;
  });
})();
</script>
${opts.toast ? `<script>setTimeout(function(){var t=document.querySelector('.toast');if(t)t.remove();},5000);</script>` : ""}
</body></html>`;
}

function renderToast(key: string): string {
  const loc = currentLocale();
  const known = [
    "agent-created",
    "agent-updated",
    "listing-created",
    "listing-updated",
    "settings-saved",
  ];
  const text = known.includes(key) ? t(loc, `toast.${key}`) : t(loc, "toast.saved");
  return `<div class="toast"><span class="toast-icon">✓</span><span class="toast-text">${escapeHtml(text)}</span></div>`;
}

/**
 * Generate a deterministic colored circle with initials. Same input → same color.
 * Six brand-friendly colors that all pair well with white text.
 */
function renderAvatar(name: string | null | undefined, sizePx = 32): string {
  const safeName = (name ?? "").trim() || "?";
  const initials =
    safeName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase())
      .join("") || "?";
  const palette = ["#0B4A3A", "#2E7D5B", "#D4623E", "#3E4855", "#8A94A2", "#0E1116"];
  let hash = 0;
  for (let i = 0; i < safeName.length; i++) {
    hash = (hash * 31 + safeName.charCodeAt(i)) | 0;
  }
  const color = palette[Math.abs(hash) % palette.length];
  return `<span class="avatar" style="width: ${sizePx}px; height: ${sizePx}px; background: ${color}; font-size: ${Math.round(sizePx * 0.4)}px;">${escapeHtml(initials)}</span>`;
}

// ----------------------------------------------------------------------------
// Escalations queue
// ----------------------------------------------------------------------------
interface EscalationsData {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  rows: Array<{
    phone: string;
    name: string | null;
    area: string | null;
    bedrooms: string | null;
    budgetMax: number | null;
    timeline: string | null;
    financing: string | null;
    state: string;
    handler: string;
    qualified: boolean;
    lastMessageAt: string | null;
    lastMessageBody: string | null;
  }>;
}

async function loadEscalations(db: Database, slug: string): Promise<EscalationsData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;
  const rows = (await db.execute<{
    phone: string;
    name: string | null;
    area_preference: string | null;
    bedrooms: string | null;
    budget_max: string | null;
    timeline: string | null;
    financing: string | null;
    state: string;
    current_handler: string;
    qualification_status: string;
    last_message_at: string | null;
    last_message_body: string | null;
  }>(
    sql`
      SELECT l.phone, l.name, l.area_preference, l.bedrooms, l.budget_max::text,
             l.timeline, l.financing, c.state, c.current_handler, l.qualification_status,
             l.last_message_at::text,
             (SELECT m.body FROM messages m WHERE m.conversation_id = c.id
                AND m.direction = 'inbound' ORDER BY m.sent_at DESC LIMIT 1) AS last_message_body
      FROM leads l
      INNER JOIN conversations c ON c.lead_id = l.id
      WHERE l.brokerage_id = ${brok[0].id}
        AND (l.escalated = true OR c.state = 'escalated' OR c.current_handler = 'escalated')
      ORDER BY l.last_message_at DESC NULLS LAST
      LIMIT 50
    `,
  )) as unknown as Array<Record<string, unknown>>;

  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    aiPaused: Boolean(brok[0].ai_paused),
    rows: rows.map((r) => ({
      phone: String(r.phone),
      name: (r.name as string | null) ?? null,
      area: (r.area_preference as string | null) ?? null,
      bedrooms: (r.bedrooms as string | null) ?? null,
      budgetMax: r.budget_max != null ? Number(r.budget_max) : null,
      timeline: (r.timeline as string | null) ?? null,
      financing: (r.financing as string | null) ?? null,
      state: String(r.state),
      handler: String(r.current_handler),
      qualified: r.qualification_status === "qualified",
      lastMessageAt: (r.last_message_at as string | null) ?? null,
      lastMessageBody: (r.last_message_body as string | null) ?? null,
    })),
  };
}

function escalationsHtml(d: EscalationsData, devMode: boolean, role: Role = "admin"): string {
  const loc = currentLocale();
  const body =
    d.rows.length === 0
      ? `<div class="empty-state">
        <div class="empty-state-glyph">✓</div>
        <div class="empty-state-title">${t(loc, "esc.emptyTitle")}</div>
        <div class="empty-state-sub">${t(loc, "esc.emptySub")}</div>
      </div>`
      : d.rows
          .map((r) => {
            const fields = [
              r.area ? `${t(loc, "ov.fArea")}: <b>${escapeHtml(r.area)}</b>` : null,
              r.bedrooms ? `${t(loc, "ov.fBeds")}: <b>${escapeHtml(r.bedrooms)}</b>` : null,
              r.budgetMax ? `${t(loc, "ov.fBudget")}: <b>${formatAed(r.budgetMax, loc)}</b>` : null,
              r.timeline ? `${t(loc, "ov.fTimeline")}: <b>${escapeHtml(r.timeline)}</b>` : null,
              r.financing ? `${t(loc, "ov.fFinancing")}: <b>${escapeHtml(r.financing)}</b>` : null,
            ]
              .filter(Boolean)
              .join("  ·  ");
            const when = friendlyDate(r.lastMessageAt);
            const last = r.lastMessageBody
              ? `<div style="color: var(--muted); font-size: 0.8125rem; margin-top: 0.5rem; white-space: pre-wrap;">"${escapeHtml(r.lastMessageBody.length > 200 ? `${r.lastMessageBody.slice(0, 200)}…` : r.lastMessageBody)}"</div>`
              : "";
            return `<a class="card" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/leads/${encodeURIComponent(r.phone)}" style="display: block; text-decoration: none; color: inherit;">
            <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
              <div>
                <div style="font-weight: 600;">${bidiIsolate(escapeHtml(r.name ?? r.phone))}</div>
                ${r.name ? `<div style="font-size: 0.75rem; color: var(--muted);">${bidiIsolate(escapeHtml(r.phone))}</div>` : ""}
              </div>
              <div>
                <span class="pill pill-escalated">${t(loc, "ov.pillNeedsHuman")}</span>
                ${r.qualified ? `<span class="pill pill-qualified" style="margin-inline-start: 0.25rem;">${t(loc, "ov.pillQualified")}</span>` : ""}
              </div>
            </div>
            ${fields ? `<div style="margin-top: 0.5rem; font-size: 0.8125rem;">${fields}</div>` : ""}
            ${last}
            <div style="font-size: 0.6875rem; color: var(--muted); margin-top: 0.5rem;">${t(loc, "esc.lastMessage")}: ${when}</div>
          </a>`;
          })
          .join("");
  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "escalations",
    title: `${t(loc, "nav.escalations")} (${d.rows.length})`,
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${encodeURIComponent(d.brokerageSlug)}/escalations`,
    role,
  });
}

// ----------------------------------------------------------------------------
// Activity log (admin-only audit_log surface)
// ----------------------------------------------------------------------------
const AUDIT_EVENT_TYPES = [
  "pii_deletion_requested",
  "pii_deletion_approved",
  "pii_deletion_executed",
  "ai_paused",
  "ai_resumed",
  "daily_spend_cap_hit",
  "per_conversation_cap_hit",
  "manual_db_edit",
  "broker_setting_change",
  "member_invited",
  "member_role_changed",
  "member_removed",
] as const;

interface ActivityData {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  selectedEvent: string;
  totalCount: number;
  rows: Array<{
    id: string;
    eventType: string;
    actor: string | null;
    targetLeadId: string | null;
    targetConversationId: string | null;
    metadata: unknown;
    createdAt: string | null;
  }>;
}

async function loadActivity(
  db: Database,
  slug: string,
  event: string,
): Promise<ActivityData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;

  const validEvent = (AUDIT_EVENT_TYPES as readonly string[]).includes(event) ? event : "";

  const rows = (await db.execute<{
    id: string;
    event_type: string;
    actor: string | null;
    target_lead_id: string | null;
    target_conversation_id: string | null;
    metadata: unknown;
    created_at: string | null;
  }>(
    validEvent
      ? sql`SELECT id, event_type, actor, target_lead_id::text, target_conversation_id::text,
                   metadata, created_at::text
              FROM audit_log
             WHERE brokerage_id = ${brok[0].id}
               AND event_type = ${validEvent}
             ORDER BY created_at DESC NULLS LAST
             LIMIT 200`
      : sql`SELECT id, event_type, actor, target_lead_id::text, target_conversation_id::text,
                   metadata, created_at::text
              FROM audit_log
             WHERE brokerage_id = ${brok[0].id}
             ORDER BY created_at DESC NULLS LAST
             LIMIT 200`,
  )) as unknown as Array<Record<string, unknown>>;

  const total = (await db.execute<{ count: number }>(
    validEvent
      ? sql`SELECT COUNT(*)::int AS count FROM audit_log
             WHERE brokerage_id = ${brok[0].id} AND event_type = ${validEvent}`
      : sql`SELECT COUNT(*)::int AS count FROM audit_log WHERE brokerage_id = ${brok[0].id}`,
  )) as unknown as Array<{ count: number }>;

  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    aiPaused: Boolean(brok[0].ai_paused),
    selectedEvent: validEvent,
    totalCount: Number(total[0]?.count ?? 0),
    rows: rows.map((r) => ({
      id: String(r.id),
      eventType: String(r.event_type),
      actor: (r.actor as string | null) ?? null,
      targetLeadId: (r.target_lead_id as string | null) ?? null,
      targetConversationId: (r.target_conversation_id as string | null) ?? null,
      metadata: r.metadata ?? null,
      createdAt: (r.created_at as string | null) ?? null,
    })),
  };
}

function eventPillClass(eventType: string): string {
  if (eventType.startsWith("pii_")) return "pill-escalated";
  if (eventType === "ai_paused" || eventType.endsWith("_cap_hit")) return "pill-escalated";
  if (eventType === "ai_resumed") return "pill-qualified";
  if (eventType.startsWith("member_")) return "pill-qualified";
  return "";
}

function eventLabel(eventType: string): string {
  return eventType
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function activityHtml(d: ActivityData, devMode: boolean, role: Role = "admin"): string {
  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const filterTabs = `<div class="filter-tabs">
    <a class="${d.selectedEvent === "" ? "active" : ""}" href="/dashboard/${slugEnc}/activity">All (${d.totalCount}${d.selectedEvent ? "+" : ""})</a>
    ${AUDIT_EVENT_TYPES.map(
      (e) =>
        `<a class="${d.selectedEvent === e ? "active" : ""}" href="/dashboard/${slugEnc}/activity?event=${e}">${escapeHtml(eventLabel(e))}</a>`,
    ).join("")}
  </div>`;

  const list =
    d.rows.length === 0
      ? `<div class="empty-state">
          <div class="empty-state-glyph">▤</div>
          <div class="empty-state-title">${d.selectedEvent ? `No "${escapeHtml(eventLabel(d.selectedEvent))}" events yet` : "No activity yet"}</div>
          <div class="empty-state-sub">${d.selectedEvent ? `<a href="/dashboard/${slugEnc}/activity">Show all events</a>` : "Privilege-elevated actions (PII deletions, AI pause/resume, cap hits, member changes, setting edits) will appear here as they happen."}</div>
        </div>`
      : d.rows
          .map((r) => {
            const when = friendlyDate(r.createdAt);
            const meta =
              r.metadata && typeof r.metadata === "object"
                ? `<details style="margin-top: 0.5rem;"><summary style="cursor: pointer; font-size: 0.75rem; color: var(--muted);">metadata</summary><pre style="background: var(--bg-alt); padding: 0.5rem; border-radius: 4px; font-size: 0.75rem; overflow-x: auto; margin: 0.25rem 0 0;">${escapeHtml(JSON.stringify(r.metadata, null, 2))}</pre></details>`
                : "";
            const target =
              r.targetLeadId || r.targetConversationId
                ? `<div style="font-size: 0.75rem; color: var(--muted); margin-top: 0.25rem;">${r.targetLeadId ? `lead: <code>${escapeHtml(r.targetLeadId.slice(0, 8))}…</code>` : ""}${r.targetLeadId && r.targetConversationId ? " · " : ""}${r.targetConversationId ? `conversation: <code>${escapeHtml(r.targetConversationId.slice(0, 8))}…</code>` : ""}</div>`
                : "";
            return `<div class="card" style="margin-bottom: 0.5rem;">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.5rem;">
                <div>
                  <span class="pill ${eventPillClass(r.eventType)}">${escapeHtml(eventLabel(r.eventType))}</span>
                  ${r.actor ? `<span style="font-size: 0.8125rem; color: var(--muted); margin-inline-start: 0.5rem;">by <b>${escapeHtml(r.actor)}</b></span>` : ""}
                </div>
                <div style="font-size: 0.75rem; color: var(--muted); white-space: nowrap;">${when}</div>
              </div>
              ${target}
              ${meta}
            </div>`;
          })
          .join("");

  const body = `
    ${filterTabs}
    <p style="font-size: 0.8125rem; color: var(--muted); margin: 0 0 1rem;">Most-recent 200 events shown. Audit log is append-only.</p>
    ${list}
  `;

  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "activity",
    title: `Activity log${d.selectedEvent ? ` — ${eventLabel(d.selectedEvent)}` : ""}`,
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${slugEnc}/activity${d.selectedEvent ? `?event=${d.selectedEvent}` : ""}`,
    role,
  });
}

// ----------------------------------------------------------------------------
// Lead detail
// ----------------------------------------------------------------------------
interface LeadDetailData {
  brokerageName: string;
  brokerageSlug: string;
  brokerageId: string;
  leadId: string;
  aiPaused: boolean;
  phone: string;
  name: string | null;
  area: string | null;
  bedrooms: string | null;
  budgetMin: number | null;
  budgetMax: number | null;
  timeline: string | null;
  financing: string | null;
  qualificationStatus: string;
  optedOut: boolean;
  escalated: boolean;
  preferredLanguage: string | null;
  source: string | null;
  firstContactAt: string | null;
  lastMessageAt: string | null;
  conversationId: string;
  conversationState: string;
  conversationHandler: string;
  consentChoice: string | null;
  messages: Array<{
    id: string;
    direction: string;
    body: string;
    bodyAnonymized: boolean;
    sentAt: string;
    status: string;
    agentActionJson: unknown;
    groundedListingIds: string[];
    mediaUrls: string[] | null;
    mediaFilename: string | null;
    translations: Record<string, string> | null;
  }>;
  viewings: Array<{
    listingTitle: string;
    listingArea: string;
    agentName: string | null;
    scheduledAt: string;
    status: string;
  }>;
}

async function loadLeadDetail(
  db: Database,
  slug: string,
  phone: string,
): Promise<LeadDetailData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;

  const rows = (await db.execute<{
    name: string | null;
    area_preference: string | null;
    bedrooms: string | null;
    budget_min: string | null;
    budget_max: string | null;
    timeline: string | null;
    financing: string | null;
    qualification_status: string;
    opted_out: boolean;
    escalated: boolean;
    preferred_language: string | null;
    source: string | null;
    first_contact_at: string | null;
    last_message_at: string | null;
    conv_id: string;
    state: string;
    current_handler: string;
    consent_choice: string | null;
  }>(
    sql`
      SELECT l.id AS lead_id, l.name, l.area_preference, l.bedrooms, l.budget_min::text, l.budget_max::text,
             l.timeline, l.financing, l.qualification_status, l.opted_out, l.escalated,
             l.preferred_language, l.source,
             l.first_contact_at::text, l.last_message_at::text,
             c.id AS conv_id, c.state, c.current_handler, c.consent_choice
      FROM leads l
      INNER JOIN conversations c ON c.lead_id = l.id
      WHERE l.brokerage_id = ${brok[0].id} AND l.phone = ${phone}
      ORDER BY c.created_at DESC LIMIT 1
    `,
  )) as unknown as Array<Record<string, unknown>>;
  const r = rows[0];
  if (!r) return null;

  const msgs = (await db.execute<{
    id: string;
    direction: string;
    body: string;
    body_anonymized: boolean;
    sent_at: string;
    status: string;
    agent_action_json: unknown;
    grounded_listing_ids: string[] | null;
    media_urls: string[] | null;
    media_filename: string | null;
    translations: Record<string, string> | null;
  }>(
    sql`SELECT id, direction, body, body_anonymized, sent_at::text, status,
               agent_action_json, grounded_listing_ids, media_urls, media_filename, translations
        FROM messages WHERE conversation_id = ${String(r.conv_id)}::uuid
        ORDER BY sent_at ASC LIMIT 200`,
  )) as unknown as Array<Record<string, unknown>>;

  const viewings = (await db.execute<{
    title: string;
    area: string;
    agent_name: string | null;
    scheduled_at: string;
    status: string;
  }>(
    sql`SELECT li.title, li.area, ag.name AS agent_name, v.scheduled_at::text, v.status
        FROM viewings v
        INNER JOIN listings li ON li.id = v.listing_id
        LEFT JOIN agents ag ON ag.id = v.agent_id
        INNER JOIN leads l ON l.id = v.lead_id
        WHERE l.brokerage_id = ${brok[0].id} AND l.phone = ${phone}
        ORDER BY v.scheduled_at DESC LIMIT 20`,
  )) as unknown as Array<Record<string, unknown>>;

  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    brokerageId: String(brok[0].id),
    leadId: String(r.lead_id),
    aiPaused: Boolean(brok[0].ai_paused),
    phone,
    name: (r.name as string | null) ?? null,
    area: (r.area_preference as string | null) ?? null,
    bedrooms: (r.bedrooms as string | null) ?? null,
    budgetMin: r.budget_min != null ? Number(r.budget_min) : null,
    budgetMax: r.budget_max != null ? Number(r.budget_max) : null,
    timeline: (r.timeline as string | null) ?? null,
    financing: (r.financing as string | null) ?? null,
    qualificationStatus: String(r.qualification_status),
    optedOut: Boolean(r.opted_out),
    escalated: Boolean(r.escalated),
    preferredLanguage: (r.preferred_language as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    firstContactAt: (r.first_contact_at as string | null) ?? null,
    lastMessageAt: (r.last_message_at as string | null) ?? null,
    conversationId: String(r.conv_id),
    conversationState: String(r.state),
    conversationHandler: String(r.current_handler),
    consentChoice: (r.consent_choice as string | null) ?? null,
    messages: msgs.map((m) => ({
      id: String(m.id),
      direction: String(m.direction),
      body: String(m.body),
      bodyAnonymized: Boolean(m.body_anonymized),
      sentAt: String(m.sent_at),
      status: String(m.status),
      agentActionJson: m.agent_action_json ?? null,
      groundedListingIds: Array.isArray(m.grounded_listing_ids)
        ? (m.grounded_listing_ids as string[])
        : [],
      mediaUrls: Array.isArray(m.media_urls) ? (m.media_urls as string[]) : null,
      mediaFilename: (m.media_filename as string | null) ?? null,
      translations:
        m.translations && typeof m.translations === "object"
          ? (m.translations as Record<string, string>)
          : null,
    })),
    viewings: viewings.map((v) => ({
      listingTitle: String(v.title),
      listingArea: String(v.area),
      agentName: (v.agent_name as string | null) ?? null,
      scheduledAt: String(v.scheduled_at),
      status: String(v.status),
    })),
  };
}

function leadDetailHtml(
  d: LeadDetailData,
  devMode: boolean,
  analysis: { text: string; generatedAt: Date; cached: boolean } | null = null,
  analysisError: string | null = null,
  role: Role = "admin",
  translations: Record<string, string> | null = null,
): string {
  const loc = currentLocale();
  const statusPill = d.optedOut
    ? `<span class="pill pill-opted-out">${t(loc, "ov.pillOptedOut")}</span>`
    : d.escalated
      ? `<span class="pill pill-escalated">${t(loc, "ov.pillNeedsHuman")}</span>`
      : d.qualificationStatus === "qualified"
        ? `<span class="pill pill-qualified">${t(loc, "ov.pillQualified")}</span>`
        : `<span class="pill pill-qualifying">⋯ ${escapeHtml(d.qualificationStatus)}</span>`;

  const requirementCard = `<div class="card">
    <h2 class="section" style="margin-top:0">${t(loc, "lead.capturedReqs")}</h2>
    <div class="meta-grid">
      <div><div class="lbl">${t(loc, "ov.fArea")}</div><div>${d.area ? escapeHtml(d.area) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "ov.fBeds")}</div><div>${d.bedrooms ? escapeHtml(d.bedrooms) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "ov.fBudget")}</div><div>${d.budgetMax ? `${formatAed(d.budgetMax, loc)}${d.budgetMin && d.budgetMin !== d.budgetMax ? ` (min ${d.budgetMin.toLocaleString()})` : ""}` : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "ov.fTimeline")}</div><div>${d.timeline ? escapeHtml(d.timeline) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "ov.fFinancing")}</div><div>${d.financing ? escapeHtml(d.financing) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "lead.language")}</div><div>${d.preferredLanguage ? escapeHtml(d.preferredLanguage) : "<span style='color:var(--muted)'>—</span>"}</div></div>
    </div>
  </div>`;

  const handlerLabel =
    d.conversationHandler === "ai"
      ? t(loc, "lead.handlerAi")
      : d.conversationHandler === "escalated"
        ? t(loc, "lead.handlerEscalated")
        : d.conversationHandler === "human"
          ? t(loc, "lead.handlerHuman")
          : t(loc, "lead.handlerAwaiting");
  const stateLabel =
    d.conversationState === "active"
      ? t(loc, "lead.stateOpen")
      : d.conversationState === "escalated"
        ? t(loc, "lead.stateNeedsHuman")
        : d.conversationState === "spam"
          ? t(loc, "lead.stateSpam")
          : d.conversationState;
  const consentLabel =
    d.consentChoice === "ai"
      ? t(loc, "lead.consentAi")
      : d.consentChoice === "ai_implicit"
        ? t(loc, "lead.consentAiImplicit")
        : d.consentChoice === "human"
          ? t(loc, "lead.consentHuman")
          : d.consentChoice === "pending"
            ? t(loc, "lead.consentPending")
            : d.consentChoice === "none"
              ? t(loc, "lead.consentNone")
              : null;
  const conversationCard = `<div class="card">
    <h2 class="section" style="margin-top:0">${t(loc, "lead.convState")}</h2>
    <div class="meta-grid">
      <div><div class="lbl">${t(loc, "lead.status")}</div><div>${escapeHtml(stateLabel)}</div></div>
      <div><div class="lbl">${t(loc, "lead.whoHandling")}</div><div>${escapeHtml(handlerLabel)}</div></div>
      <div><div class="lbl">${t(loc, "lead.leadChose")}</div><div>${consentLabel ? escapeHtml(consentLabel) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "lead.cameFrom")}</div><div>${d.source ? escapeHtml(d.source) : "<span style='color:var(--muted)'>—</span>"}</div></div>
      <div><div class="lbl">${t(loc, "lead.firstContact")}</div><div>${d.firstContactAt ? friendlyDate(d.firstContactAt) : "—"}</div></div>
      <div><div class="lbl">${t(loc, "lead.lastMessage")}</div><div>${d.lastMessageAt ? friendlyDate(d.lastMessageAt) : "—"}</div></div>
    </div>
  </div>`;

  const viewingsCard =
    d.viewings.length > 0
      ? `<div class="card">
      <h2 class="section" style="margin-top:0">${t(loc, "lead.viewings")} (${d.viewings.length})</h2>
      <table>
        <thead><tr><th>${t(loc, "lead.thListing")}</th><th>${t(loc, "lead.thWhen")}</th><th>${t(loc, "lead.thAgent")}</th><th>${t(loc, "lead.thStatus")}</th></tr></thead>
        <tbody>
          ${d.viewings
            .map(
              (v) => `<tr>
              <td><div style="font-weight:600">${escapeHtml(v.listingTitle)}</div><div style="color:var(--muted);font-size:0.75rem">${escapeHtml(v.listingArea)}</div></td>
              <td>${formatDateTime(new Date(v.scheduledAt), loc)}</td>
              <td>${v.agentName ? escapeHtml(v.agentName) : "<span style='color:var(--muted)'>—</span>"}</td>
              <td><span class="pill ${v.status === "confirmed" ? "pill-qualified" : v.status === "cancelled" ? "pill-opted-out" : "pill-qualifying"}">${statusLabel(loc, v.status)}</span></td>
            </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>`
      : `<div class="card"><h2 class="section" style="margin-top:0">${t(loc, "lead.viewings")}</h2><div class="empty">${t(loc, "lead.noViewings")}</div></div>`;

  const chatTurns = d.messages
    .map((m) => {
      if (m.direction === "system") {
        return `<div class="turn turn-system" dir="auto">${escapeHtml(m.body)}</div>`;
      }
      const role = m.direction === "inbound" ? "user" : "agent";
      const body = m.bodyAnonymized ? t(loc, "lead.deletedBody") : m.body;
      const timeStr = new Date(m.sentAt).toLocaleTimeString(loc === "ar" ? "ar-AE" : "en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      });
      const trace = devMode && m.direction === "outbound" ? renderTraceForOutbound(m) : "";
      // Outbound media (off-plan brochure PDFs etc.) renders inside the bubble
      // below the caption as a clickable attachment link.
      const mediaUrl =
        m.direction === "outbound" && Array.isArray(m.mediaUrls) && m.mediaUrls.length > 0
          ? m.mediaUrls[0]
          : null;
      const mediaHtml = mediaUrl
        ? `<a href="${escapeHtml(mediaUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin-top:0.5rem;padding:0.375rem 0.625rem;background:rgba(0,0,0,0.06);border:1px solid var(--line);border-radius:8px;color:var(--brand);text-decoration:none;font-size:0.8125rem;font-weight:500;">📎 ${escapeHtml(m.mediaFilename ?? "attachment.pdf")}</a>`
        : "";
      const roleLbl = role === "user" ? t(loc, "lead.roleUser") : t(loc, "lead.roleAgent");
      // Live-translation: when the toggle is on and this message has (or just
      // got) a translation into the operator's locale, render it inside the
      // bubble under the original. dir="auto" per run — the original and the
      // translation are usually different scripts.
      const translated = translations && !m.bodyAnonymized ? translations[m.id] : undefined;
      const translationHtml = translated
        ? `<div class="bubble-translation" dir="auto"><span class="bubble-translation-lbl">${t(loc, "lead.translatedLabel")}</span>${escapeHtml(translated)}</div>`
        : "";
      return `<div class="turn turn-${role}"><div class="bubble" dir="auto">${escapeHtml(body)}${mediaHtml}${translationHtml}</div><div class="turn-meta">${roleLbl} · ${timeStr}${role === "agent" && m.groundedListingIds.length > 0 ? ` · ${t(loc, "lead.grounded")} ${m.groundedListingIds.length}` : ""}</div></div>${trace}`;
    })
    .join("");
  const detailUrl = `/dashboard/${encodeURIComponent(d.brokerageSlug)}/leads/${encodeURIComponent(d.phone)}`;
  const translateToggle =
    translations === null
      ? `<a href="${detailUrl}?translate=1" style="font-size: 0.75rem; color: var(--brand); text-decoration: none;">${t(loc, "lead.showTranslations")}</a>`
      : `<a href="${detailUrl}" style="font-size: 0.75rem; color: var(--brand); text-decoration: none;">${t(loc, "lead.hideTranslations")}</a>`;
  const chatCard = `<div class="card">
    <div style="display: flex; justify-content: space-between; align-items: center; gap: 0.75rem;">
      <h2 class="section" style="margin: 0">${t(loc, "lead.conversation")} (${d.messages.length})</h2>
      <span style="flex:1"></span>
      ${translateToggle}
      <a href="/chat/${encodeURIComponent(d.phone)}" style="font-size: 0.75rem; color: var(--brand); text-decoration: none;">${t(loc, "lead.openChatUi")}</a>
    </div>
    <div class="chat-thread">${chatTurns || `<div class="empty">${t(loc, "lead.noMessages")}</div>`}</div>
  </div>`;

  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const phoneEnc = encodeURIComponent(d.phone);
  const analyseUrl = `/dashboard/${slugEnc}/leads/${phoneEnc}?analyse=1`;
  const analysisCard = analysis
    ? `<div class="card analysis-card">
        <div class="analysis-head">
          <span class="analysis-icon">✦</span>
          <div>
            <div class="analysis-title">${t(loc, "lead.overviewTitle")}</div>
            <div class="analysis-sub">${analysis.cached ? `${t(loc, "lead.cached")} · ` : `${t(loc, "lead.justGenerated")} · `}${friendlyDate(analysis.generatedAt.toISOString())}</div>
          </div>
          <span style="flex:1"></span>
          <a class="btn-secondary" href="${analyseUrl}" style="font-size: 0.75rem; padding: 0.375rem 0.75rem;">${t(loc, "lead.refresh")}</a>
        </div>
        <p class="analysis-body">${escapeHtml(analysis.text)}</p>
      </div>`
    : analysisError
      ? `<div class="card form-error">${t(loc, "lead.analyseError", { msg: escapeHtml(analysisError) })}</div>`
      : "";
  const body = `
  <div class="back-bar">
    <a class="back-link" href="/dashboard/${slugEnc}">${t(loc, "lead.backOverview")}</a>
    <span class="back-sep">·</span>
    <a class="back-link" href="/dashboard/${slugEnc}/escalations">${t(loc, "nav.escalations")}</a>
    <span style="flex:1"></span>
    <a class="btn-primary" href="${analyseUrl}" style="font-size: 0.8125rem; padding: 0.4375rem 0.875rem;">${t(loc, "lead.analyseConversation")}</a>
    <a class="btn-secondary" href="/chat/${phoneEnc}" style="font-size: 0.8125rem;">${t(loc, "lead.openInChat")}</a>
  </div>
  ${analysisCard}
  <div class="card lead-hero">
    <div>
      ${d.name ? `<div class="lead-hero-name">${bidiIsolate(escapeHtml(d.name))}</div><div class="lead-hero-phone">${bidiIsolate(escapeHtml(d.phone))}</div>` : `<div class="lead-hero-name">${bidiIsolate(escapeHtml(d.phone))}</div>`}
    </div>
    <div>${statusPill}</div>
  </div>
  ${requirementCard}
  ${conversationCard}
  ${viewingsCard}
  ${chatCard}
  <div style="margin-top: 1rem;"><a class="back" href="/dashboard/${slugEnc}">${t(loc, "lead.backToOverview")}</a></div>
  `;

  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "overview",
    title: d.name ?? d.phone,
    crumb: t(loc, "lead.crumb"),
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${encodeURIComponent(d.brokerageSlug)}/leads/${encodeURIComponent(d.phone)}`,
    role,
  });
}

/**
 * Dev-mode trace card under each outbound message — renders the agent_action_log
 * (tool calls + their inputs/outputs) as a vertical timeline. Helps debugging
 * "what did the agent actually do this turn?" without trawling logs.
 */
function renderTraceForOutbound(m: LeadDetailData["messages"][number]): string {
  const j = m.agentActionJson as {
    tool_calls?: Array<{ tool: string; input?: unknown; output?: unknown }>;
  } | null;
  const toolCalls = j?.tool_calls ?? [];
  if (toolCalls.length === 0) {
    // Outbound came from a template path (pre-check, consent, fallback).
    return `<div class="trace-step" style="align-self: flex-start; max-width: 78%; margin-top: -0.125rem;">
      <div class="step-head">
        <span class="step-arrow">↳</span>
        <span class="step-name">template send</span>
        <span class="step-result">no Sonnet tool calls — pre-check or consent path</span>
      </div>
    </div>`;
  }
  const steps = toolCalls
    .map((c, i) => {
      const out = c.output as { error?: string } | null;
      const errored = out && typeof out === "object" && "error" in out;
      const outputStr = JSON.stringify(c.output, null, 2);
      const inputStr = JSON.stringify(c.input, null, 2);
      const truncatedOut = outputStr.length > 500 ? `${outputStr.slice(0, 500)}…` : outputStr;
      const truncatedIn = inputStr.length > 300 ? `${inputStr.slice(0, 300)}…` : inputStr;
      return `<div class="trace-step">
        <div class="step-head">
          <span class="step-arrow">${i + 1}.</span>
          <span class="step-name">${escapeHtml(c.tool)}</span>
          <span class="step-result ${errored ? "trace-tool-err" : "trace-tool-ok"}">${errored ? "✗ error" : "✓ ok"}</span>
        </div>
        <pre>in: ${escapeHtml(truncatedIn)}\nout: ${escapeHtml(truncatedOut)}</pre>
      </div>`;
    })
    .join("");
  return `<div style="align-self: flex-start; max-width: 92%; margin-top: -0.125rem;">${steps}</div>`;
}

// ----------------------------------------------------------------------------
// Agents read-only
// ----------------------------------------------------------------------------
interface AgentsListData {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  searchQuery: string;
  rows: Array<{
    id: string;
    name: string;
    phone: string;
    email: string | null;
    slackUserId: string | null;
    languages: string[];
    active: boolean;
    listingsCount: number;
  }>;
}

async function loadAgentsList(
  db: Database,
  slug: string,
  searchQuery = "",
): Promise<AgentsListData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;
  const rows = (await db.execute<{
    id: string;
    name: string;
    phone: string;
    email: string | null;
    slack_user_id: string | null;
    languages: string[] | null;
    active: boolean;
    listings_count: number;
  }>(
    sql`
      SELECT a.id, a.name, a.phone, a.email, a.slack_user_id, a.languages, a.active,
             (SELECT COUNT(*)::int FROM listings l WHERE l.agent_id = a.id AND l.status = 'active') AS listings_count
      FROM agents a
      WHERE a.brokerage_id = ${brok[0].id}
        AND (${searchQuery} = '' OR a.name ILIKE ${`%${searchQuery}%`} OR COALESCE(a.email,'') ILIKE ${`%${searchQuery}%`} OR a.phone ILIKE ${`%${searchQuery}%`})
      ORDER BY a.active DESC, a.name ASC
    `,
  )) as unknown as Array<Record<string, unknown>>;
  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    aiPaused: Boolean(brok[0].ai_paused),
    searchQuery,
    rows: rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      phone: String(r.phone),
      email: (r.email as string | null) ?? null,
      slackUserId: (r.slack_user_id as string | null) ?? null,
      languages: Array.isArray(r.languages) ? (r.languages as string[]) : [],
      active: Boolean(r.active),
      listingsCount: Number(r.listings_count ?? 0),
    })),
  };
}

function agentsHtml(
  d: AgentsListData,
  devMode: boolean,
  ok: string | null,
  role: Role = "admin",
): string {
  const loc = currentLocale();
  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const searchBar = `<div class="section-head" style="margin-top: 0;">
    <div></div>
    <form method="GET" action="/dashboard/${slugEnc}/agents" class="search-form">
      <input type="search" name="q" value="${escapeHtml(d.searchQuery)}" placeholder="${t(loc, "list.searchAgentsPh")}" autocomplete="off">
      ${d.searchQuery ? `<a class="search-clear" href="/dashboard/${slugEnc}/agents">${t(loc, "list.clear")}</a>` : ""}
    </form>
  </div>`;
  const empty = d.searchQuery
    ? `<div class="empty-state">
        <div class="empty-state-glyph">○</div>
        <div class="empty-state-title">${t(loc, "list.noAgentsMatch", { q: escapeHtml(d.searchQuery) })}</div>
        <div class="empty-state-sub">${t(loc, "list.tryDifferent")} <a href="/dashboard/${slugEnc}/agents">${t(loc, "list.clear")}</a></div>
      </div>`
    : `<div class="empty-state">
        <div class="empty-state-glyph">○</div>
        <div class="empty-state-title">${t(loc, "list.noAgentsYet")}</div>
        <div class="empty-state-sub">${t(loc, "list.noAgentsSub")}</div>
      </div>`;
  const body =
    d.rows.length === 0
      ? searchBar + empty
      : `${searchBar}<div class="card" style="padding: 0;">
        <table>
          <thead><tr>
            <th style="padding-inline-start: 1rem;">${t(loc, "list.thName")}</th><th>${t(loc, "list.thLanguages")}</th><th>${t(loc, "list.thListings")}</th><th>Slack ID</th><th>${t(loc, "list.thStatus")}</th><th style="padding-inline-end: 1rem;"></th>
          </tr></thead>
          <tbody>
            ${d.rows
              .map(
                (a) => `<tr>
                <td style="padding-inline-start: 1rem;">
                  <div class="avatar-row">
                    ${renderAvatar(a.name, 32)}
                    <div class="avatar-row-text">
                      <div class="avatar-row-name">${escapeHtml(a.name)}</div>
                      <div class="avatar-row-sub">${escapeHtml(a.email ?? a.phone)}</div>
                    </div>
                  </div>
                </td>
                <td>${a.languages.map((l) => escapeHtml(l)).join(", ") || "—"}</td>
                <td>${a.listingsCount}</td>
                <td><code style="font-size: 0.75rem; color: var(--muted);">${a.slackUserId ? escapeHtml(a.slackUserId) : "—"}</code></td>
                <td>${a.active ? `<span class="pill pill-active">${t(loc, "list.pillActive")}</span>` : `<span class="pill pill-inactive">${t(loc, "list.pillInactive")}</span>`}</td>
                <td style="padding-inline-end: 1rem; text-align: end;">${role === "admin" ? `<a class="table-edit-link" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/agents/${encodeURIComponent(a.id)}/edit">${t(loc, "list.edit")}</a>` : ""}</td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
  // Admins see the Add + Pause buttons in the header; non-admins get no header actions.
  const headerActions =
    role === "admin"
      ? `<a class="btn-primary" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/agents/new">${t(loc, "list.addAgent")}</a> ${renderAiPauseToggle(d.brokerageSlug, d.aiPaused)}`
      : "";
  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "agents",
    title: `${t(loc, "list.agentsTitle")} (${d.rows.length})`,
    crumb: t(loc, "list.crumbPeople"),
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${encodeURIComponent(d.brokerageSlug)}/agents`,
    headerActions,
    toast: ok,
    role,
  });
}

// ----------------------------------------------------------------------------
// Listings read-only
// ----------------------------------------------------------------------------
interface ListingsListData {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  searchQuery: string;
  filterTransaction: string; // "" | "sale" | "rent"
  filterArea: string;
  allAreas: string[];
  rows: Array<{
    id: string;
    title: string;
    area: string;
    bedrooms: string;
    bathrooms: number | null;
    sqft: number | null;
    priceAed: number;
    transaction: string;
    rentPeriod: string | null;
    status: string;
    agentName: string | null;
    /** RERA Trakheesi permit. When null, the listings grid renders a warning badge. */
    trakheesiPermit: string | null;
  }>;
}

async function loadListingsList(
  db: Database,
  slug: string,
  searchQuery = "",
  filterTransaction = "",
  filterArea = "",
): Promise<ListingsListData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;
  const rows = (await db.execute<{
    id: string;
    title: string;
    area: string;
    bedrooms: string;
    bathrooms: string | null;
    sqft: number | null;
    price_aed: string;
    transaction: string;
    rent_period: string | null;
    status: string;
    agent_name: string | null;
  }>(
    sql`
      SELECT l.id, l.title, l.area, l.bedrooms, l.bathrooms::text, l.sqft, l.price_aed::text,
             l.transaction, l.rent_period, l.status, l.trakheesi_permit, ag.name AS agent_name
      FROM listings l
      LEFT JOIN agents ag ON ag.id = l.agent_id
      WHERE l.brokerage_id = ${brok[0].id}
        AND (${searchQuery} = '' OR l.title ILIKE ${`%${searchQuery}%`} OR l.area ILIKE ${`%${searchQuery}%`} OR COALESCE(l.building,'') ILIKE ${`%${searchQuery}%`})
        AND (${filterTransaction} = '' OR l.transaction = ${filterTransaction})
        AND (${filterArea} = '' OR l.area = ${filterArea})
      ORDER BY l.status ASC, l.area ASC, l.price_aed ASC
    `,
  )) as unknown as Array<Record<string, unknown>>;
  const areaRows = (await db.execute<{ area: string }>(
    sql`SELECT DISTINCT area FROM listings WHERE brokerage_id = ${brok[0].id} ORDER BY area`,
  )) as unknown as Array<{ area: string }>;
  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    aiPaused: Boolean(brok[0].ai_paused),
    searchQuery,
    filterTransaction,
    filterArea,
    allAreas: areaRows.map((r) => String(r.area)),
    rows: rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      area: String(r.area),
      bedrooms: String(r.bedrooms),
      bathrooms: r.bathrooms != null ? Number(r.bathrooms) : null,
      sqft: r.sqft != null ? Number(r.sqft) : null,
      priceAed: Number(r.price_aed),
      transaction: String(r.transaction),
      rentPeriod: (r.rent_period as string | null) ?? null,
      status: String(r.status),
      agentName: (r.agent_name as string | null) ?? null,
      trakheesiPermit: (r.trakheesi_permit as string | null) ?? null,
    })),
  };
}

/**
 * Sample CSV inlined as a const so the download endpoint doesn't have to
 * touch disk at request time. Mirrors tools/sample-listings.csv.
 */
const LISTINGS_IMPORT_TEMPLATE_CSV = `title,area,bedrooms,price_aed,transaction,ref_no,building,bathrooms,sqft,rent_period,agent_email,agent_phone,description,furnished,parking_spaces,listing_url,status,trakheesi_permit
"Marina Promenade 2BR, high floor",Dubai Marina,2,3500000,sale,DSR-001,Marina Promenade Tower 1,2.5,1450,,layla@dubaiskyrealty.ae,,Stunning view of the marina; floor-to-ceiling windows.,false,1,https://www.bayut.com/listing/12345/,active,71-12345-001
"JLT 1BR fully furnished",Jumeirah Lake Towers,1,90000,rent,DSR-002,Cluster Q,1,720,yearly,pranav@dubaiskyrealty.ae,,Walk to metro; pool + gym.,true,1,,active,71-12345-002
"Downtown Studio with Burj view",Downtown Dubai,studio,1500000,sale,DSR-003,Burj Vista,1,520,,,+971500000003,Direct Burj Khalifa view; investor-grade.,false,0,,active,71-12345-003
`;

interface ImportRenderState {
  preview: ImportPreview;
  dryRun: boolean;
  inserted: number;
}

function listingsImportHtml(
  brok: { name: string; slug: string; aiPaused: boolean },
  devMode: boolean,
  error: string | null,
  state: ImportRenderState | null,
): string {
  const slugEnc = encodeURIComponent(brok.slug);
  const required = REQUIRED_HEADERS.join(", ");

  let resultBlock = "";
  if (state) {
    const { preview, dryRun, inserted } = state;
    const okMsg = dryRun
      ? `Dry run only. <strong>${preview.insertable.length}</strong> rows would be imported, <strong>${preview.duplicates.length}</strong> would be skipped as duplicates, <strong>${preview.errors.length}</strong> would fail validation. Uncheck "Dry run" and re-upload to commit.`
      : `Imported <strong>${inserted}</strong> rows. Skipped <strong>${preview.duplicates.length}</strong> as duplicates. <strong>${preview.errors.length}</strong> rows failed validation.`;
    resultBlock = `
<div class="card" style="margin-top: 1rem;">
  <p>${okMsg}</p>
  ${
    preview.errors.length > 0
      ? `<h3 class="section">Errors (rows skipped)</h3>
         <ul style="margin: 0 0 1rem; padding-inline-start: 1.25rem;">
           ${preview.errors.map((e) => `<li><code>row ${e.csvRow}</code>: ${escapeHtml(e.reason)}</li>`).join("")}
         </ul>`
      : ""
  }
  ${
    preview.duplicates.length > 0
      ? `<h3 class="section">Duplicates (skipped)</h3>
         <ul style="margin: 0 0 1rem; padding-inline-start: 1.25rem;">
           ${preview.duplicates.map((d) => `<li><code>row ${d.csvRow}</code>: ${escapeHtml(d.reason)}</li>`).join("")}
         </ul>`
      : ""
  }
  ${
    preview.insertable.length > 0
      ? `<h3 class="section">${dryRun ? "Would import" : "Imported"} (${preview.insertable.length} rows)</h3>
         <div style="overflow-x: auto;"><table style="font-size: 0.8125rem;"><thead><tr><th>CSV row</th><th>Title</th><th>Area</th><th>BR</th><th>Price (AED)</th><th>Tx</th><th>Agent</th><th>Warnings</th></tr></thead><tbody>
           ${preview.insertable
             .map(
               (r) => `<tr>
               <td><code>${r.csvRow}</code></td>
               <td>${escapeHtml(r.values.title)}</td>
               <td>${escapeHtml(r.values.area)}</td>
               <td>${escapeHtml(r.values.bedrooms)}</td>
               <td style="text-align: end; font-variant-numeric: tabular-nums;">${r.values.priceAed.toLocaleString()}</td>
               <td>${escapeHtml(r.values.transaction)}</td>
               <td>${r.values.agentId ? "✓" : '<span style="color: var(--ink-soft);">round-robin</span>'}</td>
               <td style="color: var(--amber);">${r.warnings.length > 0 ? escapeHtml(r.warnings.join("; ")) : ""}</td>
             </tr>`,
             )
             .join("")}
         </tbody></table></div>`
      : ""
  }
</div>`;
  }

  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="/dashboard/${slugEnc}/listings/import" enctype="multipart/form-data" class="card">
  <h2 class="section" style="margin-top: 0;">Bulk import listings</h2>
  <p class="hint" style="margin: -0.5rem 0 1rem;">
    Upload a CSV with up to <strong>${ROW_LIMIT}</strong> listings.
    Required columns: <code>${required}</code>.
    Optional: <code>ref_no, building, bathrooms, sqft, rent_period, agent_email, agent_phone, description, furnished, parking_spaces, listing_url, status, trakheesi_permit</code>.
    <a href="/dashboard/${slugEnc}/listings/import-template.csv">Download template</a>.
  </p>
  <div class="form-grid">
    <div class="field full">
      <label>CSV file</label>
      <input type="file" name="csv_file" accept=".csv,text/csv" required>
      <div class="hint">Existing listings (matched on title + area + bedrooms + price) are skipped, so re-uploading the same CSV is safe.</div>
    </div>
    <div class="field full">
      <label class="check"><input type="checkbox" name="dry_run" checked> Dry run only (preview without importing)</label>
      <div class="hint">Uncheck to actually insert the valid rows.</div>
    </div>
  </div>
  <div class="form-actions">
    <button type="submit" class="btn-primary">Upload &amp; preview</button>
    <a href="/dashboard/${slugEnc}/listings" class="btn-secondary">Back to listings</a>
  </div>
</form>
${resultBlock}`;
  return opPageShell({
    brokerageName: brok.name,
    slug: brok.slug,
    active: "listings",
    title: "Import listings",
    crumb: "Inventory · Import CSV",
    body,
    aiPaused: brok.aiPaused,
    devMode,
    returnPath: `/dashboard/${slugEnc}/listings/import`,
    headerActions: renderAiPauseToggle(brok.slug, brok.aiPaused),
  });
}

function listingsHtml(
  d: ListingsListData,
  devMode: boolean,
  ok: string | null,
  role: Role = "admin",
): string {
  const loc = currentLocale();
  const slugEnc2 = encodeURIComponent(d.brokerageSlug);
  const filterHref = (tx: string, area: string) => {
    const p = new URLSearchParams();
    if (tx) p.set("tx", tx);
    if (area) p.set("area", area);
    if (d.searchQuery) p.set("q", d.searchQuery);
    const qs = p.toString();
    return `/dashboard/${slugEnc2}/listings${qs ? `?${qs}` : ""}`;
  };
  const txTab = (key: string, label: string) =>
    `<a class="${d.filterTransaction === key ? "active" : ""}" href="${filterHref(key, d.filterArea)}">${label}</a>`;
  const txTabs = `<div class="filter-tabs">
    ${txTab("", "All")}
    ${txTab("sale", "Sale")}
    ${txTab("rent", "Rent")}
  </div>`;
  const areaTabs =
    d.allAreas.length > 1
      ? `<div class="filter-tabs" style="background: transparent; padding: 0; gap: 0.375rem; flex-wrap: wrap;">
        <a class="${!d.filterArea ? "active" : ""}" href="${filterHref(d.filterTransaction, "")}" style="background: ${!d.filterArea ? "var(--brand-soft)" : "var(--bg-alt)"}; padding: 0.3125rem 0.625rem; border-radius: 999px; font-size: 0.75rem;">All areas</a>
        ${d.allAreas
          .map(
            (area) =>
              `<a class="${d.filterArea === area ? "active" : ""}" href="${filterHref(d.filterTransaction, area)}" style="background: ${d.filterArea === area ? "var(--brand-soft)" : "var(--bg-alt)"}; padding: 0.3125rem 0.625rem; border-radius: 999px; font-size: 0.75rem;">${escapeHtml(area)}</a>`,
          )
          .join("")}
      </div>`
      : "";
  const searchBar = `<div class="section-head" style="margin-top: 0;">
    <div></div>
    <form method="GET" action="/dashboard/${slugEnc2}/listings" class="search-form">
      ${d.filterTransaction ? `<input type="hidden" name="tx" value="${escapeHtml(d.filterTransaction)}">` : ""}
      ${d.filterArea ? `<input type="hidden" name="area" value="${escapeHtml(d.filterArea)}">` : ""}
      <input type="search" name="q" value="${escapeHtml(d.searchQuery)}" placeholder="Search by title, area, or building…" autocomplete="off">
      ${d.searchQuery ? `<a class="search-clear" href="${filterHref(d.filterTransaction, d.filterArea)}">Clear</a>` : ""}
    </form>
  </div>
  ${txTabs}
  ${areaTabs}`;
  const empty = d.searchQuery
    ? `<div class="empty-state">
        <div class="empty-state-glyph">⌂</div>
        <div class="empty-state-title">No listings match "${escapeHtml(d.searchQuery)}"</div>
        <div class="empty-state-sub">Try a different search, or <a href="/dashboard/${slugEnc2}/listings">clear the filter</a>.</div>
      </div>`
    : `<div class="empty-state">
        <div class="empty-state-glyph">⌂</div>
        <div class="empty-state-title">${t(loc, "list.noListingsYet")}</div>
        <div class="empty-state-sub">${t(loc, "list.noListingsSub")}</div>
      </div>`;
  const body =
    d.rows.length === 0
      ? searchBar + empty
      : `${searchBar}<div class="card" style="padding: 0;">
        <table>
          <thead><tr>
            <th style="padding-inline-start: 1rem;">${t(loc, "list.thTitle")}</th><th>${t(loc, "list.thArea")}</th><th>${t(loc, "list.thBeds")}</th><th>${t(loc, "list.thPrice")}</th><th>${t(loc, "list.thType")}</th><th>${t(loc, "list.thAgent")}</th><th style="padding-inline-end: 1rem;"></th>
          </tr></thead>
          <tbody>
            ${d.rows
              .map(
                (l) => `<tr>
                <td style="padding-inline-start: 1rem;">
                  <div style="font-weight: 600;">${escapeHtml(l.title)}${l.trakheesiPermit ? "" : ` <span title="No RERA Trakheesi permit set. Dubai DLD requires this on every property advertisement. Bot still describes the listing but compliance is on the brokerage." style="margin-inline-start: 0.25rem; font-size: 0.6875rem; padding: 0.0625rem 0.375rem; background: var(--amber-bg, #FEF3C7); color: var(--amber, #B45309); border-radius: 999px; font-weight: 500; vertical-align: middle;">⚠ no Trakheesi</span>`}</div>
                  <div style="color: var(--muted); font-size: 0.75rem;">${l.sqft ? `${l.sqft} sqft` : ""}${l.bathrooms ? `${l.sqft ? " · " : ""}${l.bathrooms} bath` : ""} · ${escapeHtml(l.status)}</div>
                </td>
                <td>${escapeHtml(l.area)}</td>
                <td>${escapeHtml(l.bedrooms)}</td>
                <td>${formatAed(l.priceAed, loc)}${l.rentPeriod ? `/${l.rentPeriod}` : ""}</td>
                <td><span class="pill ${l.transaction === "sale" ? "pill-sale" : "pill-rent"}">${l.transaction === "sale" ? t(loc, "list.sale") : l.transaction === "rent" ? t(loc, "list.rent") : escapeHtml(l.transaction)}</span></td>
                <td style="color: var(--muted); font-size: 0.875rem;">${l.agentName ? escapeHtml(l.agentName) : "—"}</td>
                <td style="padding-inline-end: 1rem; text-align: end;">${role === "admin" ? `<a class="table-edit-link" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/listings/${encodeURIComponent(l.id)}/edit">${t(loc, "list.edit")}</a>` : ""}</td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
  const headerActions =
    role === "admin"
      ? `<a class="btn-secondary" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/listings/import">${t(loc, "list.importCsv")}</a> <a class="btn-primary" href="/dashboard/${encodeURIComponent(d.brokerageSlug)}/listings/new">${t(loc, "list.addListing")}</a> ${renderAiPauseToggle(d.brokerageSlug, d.aiPaused)}`
      : "";
  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "listings",
    title: `${t(loc, "list.listingsTitle")} (${d.rows.length})`,
    crumb: t(loc, "list.crumbInventory"),
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${encodeURIComponent(d.brokerageSlug)}/listings`,
    headerActions,
    toast: ok,
    role,
  });
}

// ----------------------------------------------------------------------------
// Add agent form
// ----------------------------------------------------------------------------
function agentFormHtml(
  brok: BrokerageHeader,
  devMode: boolean,
  error: string | null,
  edit: AgentEditRow | null,
): string {
  const slugEnc = encodeURIComponent(brok.slug);
  const isEdit = edit !== null;
  const action = isEdit
    ? `/dashboard/${slugEnc}/agents/${edit.id}`
    : `/dashboard/${slugEnc}/agents`;
  const langSelected = (lang: string) => (edit ? edit.languages.includes(lang) : lang === "en");
  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="${action}" class="card">
  <div class="form-grid">
    <div class="field full">
      <label>Name *</label>
      <input type="text" name="name" required placeholder="e.g. Aisha Khan" value="${escapeHtml(edit?.name ?? "")}">
    </div>
    <div class="field">
      <label>Phone *</label>
      <input type="text" name="phone" required placeholder="+971500000000" value="${escapeHtml(edit?.phone ?? "")}">
    </div>
    <div class="field">
      <label>Email</label>
      <input type="email" name="email" placeholder="agent@brokerage.com" value="${escapeHtml(edit?.email ?? "")}">
    </div>
    <div class="field">
      <label>Slack member ID</label>
      <input type="text" name="slack_user_id" placeholder="U07XXXXXXXX" value="${escapeHtml(edit?.slackUserId ?? "")}">
      <div class="hint">Click name in Slack → Copy member ID</div>
    </div>
    <div class="field">
      <label>Languages</label>
      <select name="languages" multiple size="3">
        <option value="en" ${langSelected("en") ? "selected" : ""}>English</option>
        <option value="ar" ${langSelected("ar") ? "selected" : ""}>Arabic</option>
        <option value="hi" ${langSelected("hi") ? "selected" : ""}>Hindi</option>
      </select>
      <div class="hint">Cmd/Ctrl-click to multi-select</div>
    </div>
    <div class="field full">
      <label class="check"><input type="checkbox" name="active" ${!edit || edit.active ? "checked" : ""}> Active (eligible for round-robin assignment)</label>
    </div>
  </div>
  <div class="form-actions">
    <button type="submit" class="btn-primary">${isEdit ? "Save changes" : "Create agent"}</button>
    <a href="/dashboard/${slugEnc}/agents" class="btn-secondary">Cancel</a>
  </div>
</form>`;
  return opPageShell({
    brokerageName: brok.name,
    slug: brok.slug,
    active: "agents-new",
    title: isEdit ? `Edit agent · ${edit.name}` : "Add agent",
    crumb: isEdit ? "People · Edit" : "People · New",
    body,
    aiPaused: brok.aiPaused,
    devMode,
    returnPath: isEdit
      ? `/dashboard/${slugEnc}/agents/${edit.id}/edit`
      : `/dashboard/${slugEnc}/agents/new`,
    headerActions: renderAiPauseToggle(brok.slug, brok.aiPaused),
  });
}

// ----------------------------------------------------------------------------
// Add listing form
// ----------------------------------------------------------------------------
function listingFormHtml(
  brok: BrokerageHeader,
  agents: Array<{ id: string; name: string }>,
  devMode: boolean,
  error: string | null,
  edit: ListingEditRow | null,
): string {
  const slugEnc = encodeURIComponent(brok.slug);
  const isEdit = edit !== null;
  const action = isEdit
    ? `/dashboard/${slugEnc}/listings/${edit.id}`
    : `/dashboard/${slugEnc}/listings`;
  const agentOpts = `<option value="">— unassigned —</option>${agents.map((a) => `<option value="${escapeHtml(a.id)}" ${edit?.agentId === a.id ? "selected" : ""}>${escapeHtml(a.name)}</option>`).join("")}`;
  const sel = (val: string, target: string | undefined) => (target === val ? "selected" : "");
  const bedDefault = edit?.bedrooms ?? "2";
  const txDefault = edit?.transaction ?? "sale";
  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="${action}" class="card">
  <div class="form-grid">
    <div class="field full">
      <label>Title *</label>
      <input type="text" name="title" required placeholder="e.g. Marina Gate 1 — 2 Bedroom Sea View" value="${escapeHtml(edit?.title ?? "")}">
    </div>
    <div class="field">
      <label>Area *</label>
      <input type="text" name="area" required placeholder="e.g. Dubai Marina" value="${escapeHtml(edit?.area ?? "")}">
      <div class="hint">Match the area name leads will type</div>
    </div>
    <div class="field">
      <label>Building</label>
      <input type="text" name="building" placeholder="e.g. Marina Gate Tower 1" value="${escapeHtml(edit?.building ?? "")}">
    </div>
    <div class="field">
      <label>Bedrooms *</label>
      <select name="bedrooms" required>
        <option value="">—</option>
        <option value="studio" ${sel("studio", bedDefault)}>Studio</option>
        <option value="1" ${sel("1", bedDefault)}>1</option>
        <option value="2" ${sel("2", bedDefault)}>2</option>
        <option value="3" ${sel("3", bedDefault)}>3</option>
        <option value="4" ${sel("4", bedDefault)}>4</option>
        <option value="5" ${sel("5", bedDefault)}>5</option>
      </select>
    </div>
    <div class="field">
      <label>Bathrooms</label>
      <input type="number" name="bathrooms" min="0" max="10" step="0.5" placeholder="2" value="${edit?.bathrooms ?? ""}">
    </div>
    <div class="field">
      <label>Sqft</label>
      <input type="number" name="sqft" min="0" placeholder="1280" value="${edit?.sqft ?? ""}">
    </div>
    <div class="field">
      <label>Parking spaces</label>
      <input type="number" name="parking_spaces" min="0" max="10" placeholder="1" value="${edit?.parkingSpaces ?? ""}">
    </div>
    <div class="field">
      <label>Transaction *</label>
      <select name="transaction" required>
        <option value="sale" ${sel("sale", txDefault)}>Sale</option>
        <option value="rent" ${sel("rent", txDefault)}>Rent</option>
      </select>
    </div>
    <div class="field">
      <label>Rent period (rentals only)</label>
      <select name="rent_period">
        <option value="">—</option>
        <option value="yearly" ${sel("yearly", edit?.rentPeriod ?? undefined)}>Yearly</option>
        <option value="monthly" ${sel("monthly", edit?.rentPeriod ?? undefined)}>Monthly</option>
      </select>
    </div>
    <div class="field">
      <label>Price (AED) *</label>
      <input type="text" name="price_aed" required placeholder="2350000" value="${edit?.priceAed ?? ""}">
      <div class="hint">For rent, the period rent (e.g. 95000 for AED 95k/year)</div>
    </div>
    <div class="field">
      <label>Assigned agent</label>
      <select name="agent_id">${agentOpts}</select>
    </div>
    <div class="field">
      <label class="check"><input type="checkbox" name="furnished" ${edit?.furnished ? "checked" : ""}> Furnished</label>
    </div>
    ${
      isEdit
        ? `<div class="field">
      <label>Status</label>
      <select name="status">
        <option value="active" ${sel("active", edit.status)}>Active</option>
        <option value="reserved" ${sel("reserved", edit.status)}>Reserved</option>
        <option value="sold" ${sel("sold", edit.status)}>Sold</option>
        <option value="off_market" ${sel("off_market", edit.status)}>Off-market</option>
      </select>
      <div class="hint">Marking as sold/off-market notifies any interested leads.</div>
    </div>`
        : ""
    }
    <div class="field full">
      <label>Description</label>
      <textarea name="description" placeholder="Two-bedroom apartment with sea view, partial Marina view, vacant on transfer...">${escapeHtml(edit?.description ?? "")}</textarea>
      <div class="hint">The bot uses this when asked for "more details" — keep it factual.</div>
    </div>
    <div class="field full">
      <label>RERA Trakheesi permit</label>
      <input type="text" name="trakheesi_permit" value="${escapeHtml(edit?.trakheesiPermit ?? "")}" placeholder="71-12345-67890">
      <div class="hint">Dubai DLD requires this permit number on every property advertisement (including WhatsApp comms). When set, the bot includes it whenever it describes this listing. Leave blank if not yet issued — bot will still show the listing.</div>
    </div>
  </div>
  <div class="form-actions">
    <button type="submit" class="btn-primary">${isEdit ? "Save changes" : "Create listing"}</button>
    <a href="/dashboard/${slugEnc}/listings" class="btn-secondary">Cancel</a>
  </div>
</form>`;
  return opPageShell({
    brokerageName: brok.name,
    slug: brok.slug,
    active: "listings-new",
    title: isEdit ? "Edit listing" : "Add listing",
    crumb: isEdit ? `Inventory · Edit · ${edit.title}` : "Inventory · New",
    body,
    aiPaused: brok.aiPaused,
    devMode,
    returnPath: isEdit
      ? `/dashboard/${slugEnc}/listings/${edit.id}/edit`
      : `/dashboard/${slugEnc}/listings/new`,
    headerActions: renderAiPauseToggle(brok.slug, brok.aiPaused),
  });
}

// ----------------------------------------------------------------------------
// Settings page
// ----------------------------------------------------------------------------
function settingsHtml(
  d: SettingsData,
  devMode: boolean,
  error: string | null,
  ok: string | null,
): string {
  const dayChecked = (n: number) => (d.businessDays.includes(n) ? "checked" : "");
  const sel = (val: string, target: string) => (target === val ? "selected" : "");
  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="/dashboard/${slugEnc}/settings" class="card">
  <h2 class="section" style="margin-top: 0;">Working hours</h2>
  <div class="form-grid">
    <div class="field">
      <label>Hours start</label>
      <input type="text" name="business_hours_start" placeholder="10:00" value="${escapeHtml(d.businessHoursStart)}" pattern="\\d{2}:\\d{2}" required>
      <div class="hint">24-hour format, HH:MM</div>
    </div>
    <div class="field">
      <label>Hours end</label>
      <input type="text" name="business_hours_end" placeholder="20:00" value="${escapeHtml(d.businessHoursEnd)}" pattern="\\d{2}:\\d{2}" required>
    </div>
    <div class="field full">
      <label>Working days</label>
      <div style="display: flex; gap: 0.625rem; flex-wrap: wrap; padding-top: 0.25rem;">
        ${[
          { n: 0, label: "Sun" },
          { n: 1, label: "Mon" },
          { n: 2, label: "Tue" },
          { n: 3, label: "Wed" },
          { n: 4, label: "Thu" },
          { n: 5, label: "Fri" },
          { n: 6, label: "Sat" },
        ]
          .map(
            ({ n, label }) =>
              `<label class="check" style="background: var(--bg-alt); padding: 0.375rem 0.75rem; border-radius: 8px; gap: 0.375rem;"><input type="checkbox" name="business_days" value="${n}" ${dayChecked(n)}> ${label}</label>`,
          )
          .join("")}
      </div>
      <div class="hint">Dubai default: Sun–Thu and Sat (Friday off).</div>
    </div>
    <div class="field">
      <label>Timezone</label>
      <input type="text" name="timezone" value="${escapeHtml(d.timezone)}" required>
      <div class="hint">e.g. Asia/Dubai, Asia/Kolkata</div>
    </div>
    <div class="field">
      <label>Default language</label>
      <select name="default_language">
        <option value="en" ${sel("en", d.defaultLanguage)}>English</option>
        <option value="ar" ${sel("ar", d.defaultLanguage)}>Arabic</option>
        <option value="hi" ${sel("hi", d.defaultLanguage)}>Hindi</option>
      </select>
    </div>
  </div>

  <h2 class="section">Compliance & contact</h2>
  <div class="form-grid">
    <div class="field">
      <label>RERA permit number</label>
      <input type="text" name="rera_permit" value="${escapeHtml(d.reraPermit ?? "")}" placeholder="12345">
    </div>
    <div class="field">
      <label class="check" style="margin-top: 1.5rem;"><input type="checkbox" name="rera_disclosure_required" ${d.reraDisclosureRequired ? "checked" : ""}> Show RERA disclosure on first message</label>
    </div>
    <div class="field">
      <label>Consent mode</label>
      <select name="consent_mode">
        <option value="always" ${sel("always", d.consentMode)}>Always (every new lead)</option>
        <option value="after_hours" ${sel("after_hours", d.consentMode)}>Only after hours</option>
        <option value="off" ${sel("off", d.consentMode)}>Off (no consent screen)</option>
      </select>
    </div>
    <div class="field">
      <label>Broker phone</label>
      <input type="text" name="broker_phone" value="${escapeHtml(d.brokerPhone ?? "")}" placeholder="+971500000000">
      <div class="hint">Used for daily-report WhatsApp summary.</div>
    </div>
    <div class="field">
      <label>Broker Slack member ID</label>
      <input type="text" name="broker_slack_user_id" value="${escapeHtml(d.brokerSlackUserId ?? "")}" placeholder="U07XXXXXXXX">
    </div>
    <div class="field">
      <label>Slack #leads channel ID</label>
      <input type="text" name="slack_leads_channel_id" value="${escapeHtml(d.slackLeadsChannelId ?? "")}" placeholder="C0XXXXXXX">
      <div class="hint">Where escalation alerts are posted.</div>
    </div>
    <div class="field">
      <label>Slack #admin channel ID</label>
      <input type="text" name="slack_admin_channel_id" value="${escapeHtml(d.slackAdminChannelId ?? "")}" placeholder="C0XXXXXXX">
      <div class="hint">PII deletion approvals + cost alerts.</div>
    </div>
  </div>

  <h2 class="section">Operator notifications (viewing-confirm DMs &amp; admin alerts)</h2>
  <p class="hint" style="margin: -0.5rem 0 0.75rem;">
    Routes the 4 operator notification flows: viewing-confirm DMs to agents,
    lead escalation alerts, PII deletion approvals, broker admin alerts.
    WhatsApp is the only supported channel per design decision #8 (Dubai brokers
    live in WhatsApp, not Slack). Slack support is deprecated and removed from
    new brokerage settings; legacy rows still set to <code>slack</code> /
    <code>both</code> will display a deprecation banner.
  </p>
  <div class="form-grid">
    <div class="field">
      <label>Notification channel</label>
      <select name="notification_channel">
        <option value="whatsapp" ${sel("whatsapp", d.notificationChannel)}>WhatsApp (default)</option>
        <option value="none" ${sel("none", d.notificationChannel)}>None (test envs)</option>
        ${
          d.notificationChannel === "slack" || d.notificationChannel === "both"
            ? `<option value="${d.notificationChannel}" selected disabled>${d.notificationChannel} (legacy, deprecated &mdash; pick WhatsApp)</option>`
            : ""
        }
      </select>
      <div class="hint">
        WhatsApp routes to the broker's phone for admin alerts and to each
        agent's phone for viewing-confirm DMs. Requires Twilio Content templates
        to be Meta-approved &mdash; check Sentry / audit log for
        <code>wa_template_sid_missing</code> warnings if WA messages aren't
        firing.
      </div>
    </div>
  </div>

  <h2 class="section">Portal lead ingestion (Bayut · Property Finder · Dubizzle)</h2>
  <p class="hint" style="margin: -0.5rem 0 0.75rem;">
    Forward portal lead emails to the address below. Every Bayut / PF / Dubizzle
    lead email the broker forwards becomes a new lead in this dashboard within
    ~30 seconds, and (if auto-message is on) the bot immediately WhatsApps the
    lead with a "we saw your inquiry" intro. One pipe for all portals.
  </p>
  <div class="form-grid">
    <div class="field full">
      <label>Inbound email address</label>
      ${(() => {
        const slug = d.portalInboundSlug;
        const dom = escapeHtml(d.portalInboundDomain);
        if (slug) {
          const addr = `leads-${escapeHtml(slug)}@${dom}`;
          return `<input type="text" value="${addr}" readonly style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--bg-alt); cursor: text;" onclick="this.select()">
          <div class="hint">Click to select. Have the broker set up a Gmail / Outlook auto-forward rule from their Bayut / PF / Dubizzle inbox to this address.</div>`;
        }
        return `<input type="text" value="(not yet provisioned — save settings to auto-provision)" readonly style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--bg-alt); color: var(--ink-soft); cursor: not-allowed;">
        <div class="hint">When you save settings with the slug field empty, we auto-provision using the brokerage slug.</div>`;
      })()}
    </div>
    <div class="field">
      <label>Inbound slug (advanced)</label>
      <input type="text" name="portal_inbound_slug" value="${escapeHtml(d.portalInboundSlug ?? "")}" placeholder="${escapeHtml(d.brokerageSlug)}" pattern="[a-z0-9][a-z0-9\\-]{1,62}[a-z0-9]">
      <div class="hint">Lowercase letters, numbers, hyphens. Defaults to the brokerage slug. Changing this changes the inbound address — coordinate with broker before changing once provisioned.</div>
    </div>
    <div class="field">
      <label class="check" style="margin-top: 1.5rem;"><input type="checkbox" name="portal_auto_message" ${d.portalAutoMessage ? "checked" : ""}> Auto-WhatsApp portal leads on arrival</label>
      <div class="hint">Off = lead lands in dashboard, broker's agent decides whether to message. On = bot fires the intro template within 30s.</div>
    </div>
  </div>

  <h2 class="section">Mortgage advisor partner</h2>
  <p class="hint" style="margin: -0.5rem 0 0.75rem;">
    40-50% of Dubai buyers finance. Configuring a mortgage partner here unlocks
    the bot's <code>escalate_to_mortgage_advisor</code> tool: when a financed
    lead asks about rates / pre-approval / EMI, the bot routes them to your
    partner and audit-logs the handoff so you don't lose the referral fee.
    Leave blank to disable — bot falls back to escalating mortgage questions
    to a human as before.
  </p>
  <div class="form-grid">
    <div class="field">
      <label>Partner name</label>
      <input type="text" name="mortgage_partner_name" value="${escapeHtml(d.mortgagePartnerName ?? "")}" placeholder="Khalid Al Mansouri">
      <div class="hint">Shown to leads when the bot makes the handoff.</div>
    </div>
    <div class="field">
      <label>Partner phone</label>
      <input type="text" name="mortgage_partner_phone" value="${escapeHtml(d.mortgagePartnerPhone ?? "")}" placeholder="+971500000000">
      <div class="hint">WhatsApp / call number the lead will be passed to.</div>
    </div>
    <div class="field full">
      <label>Intro line (optional)</label>
      <input type="text" name="mortgage_partner_intro" value="${escapeHtml(d.mortgagePartnerIntro ?? "")}" placeholder="Khalid handles all our buyer mortgages — fluent in EN/AR.">
      <div class="hint">One sentence the bot can use when introducing the partner to the lead.</div>
    </div>
  </div>

  <h2 class="section">AI cost limits</h2>
  <div class="form-grid">
    <div class="field">
      <label>Daily AI spend cap (USD)</label>
      <input type="number" step="0.01" min="0.10" name="daily_anthropic_spend_cap_usd" value="${d.dailyAnthropicSpendCapUsd}" required>
      <div class="hint">When hit, the bot pauses for the rest of the day.</div>
    </div>
    <div class="field">
      <label>Per-conversation hourly cap (USD)</label>
      <input type="number" step="0.01" min="0.01" name="per_conversation_hourly_cost_cap_usd" value="${d.perConversationHourlyCostCapUsd}" required>
      <div class="hint">When hit, that single lead is escalated to a human.</div>
    </div>
    <div class="field">
      <label>Cost alert multiplier</label>
      <input type="number" step="0.1" min="1.1" name="cost_alert_threshold_multiplier" value="${d.costAlertThresholdMultiplier}" required>
      <div class="hint">Slack alert if yesterday's cost is N× the 7-day rolling avg.</div>
    </div>
  </div>

  <h2 class="section">Agent confirmation timeouts</h2>
  <div class="form-grid">
    <div class="field">
      <label>Business-hours timeout (minutes)</label>
      <input type="number" min="5" max="240" name="agent_confirmation_timeout_minutes_business" value="${d.agentConfirmationTimeoutMinutesBusiness}" required>
      <div class="hint">If agent doesn't confirm a viewing within this, broker is alerted.</div>
    </div>
    <div class="field">
      <label>After-hours timeout (minutes)</label>
      <input type="number" min="60" max="1440" name="agent_confirmation_timeout_minutes_after_hours" value="${d.agentConfirmationTimeoutMinutesAfterHours}" required>
    </div>
  </div>

  <div class="form-actions">
    <button type="submit" class="btn-primary">Save settings</button>
    <a href="/dashboard/${slugEnc}" class="btn-secondary">Cancel</a>
  </div>
</form>`;
  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "settings",
    title: "Settings",
    crumb: "Configuration",
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${slugEnc}/settings`,
    headerActions: renderAiPauseToggle(d.brokerageSlug, d.aiPaused),
    toast: ok,
  });
}

// ============================================================================
// Off-plan projects — list + create/edit/delete + brochure PDF upload
// ============================================================================

interface OffPlanListData {
  brokerageName: string;
  brokerageSlug: string;
  aiPaused: boolean;
  searchQuery: string;
  filterStatus: string;
  rows: Array<{
    id: string;
    projectName: string;
    developer: string;
    area: string;
    community: string | null;
    startingPriceAed: number | null;
    bedroomOptions: string | null;
    expectedCompletion: string | null;
    paymentPlanSummary: string | null;
    brochureUrl: string | null;
    brochureFilename: string | null;
    status: string;
  }>;
}

interface OffPlanEditRow {
  id: string;
  projectName: string;
  developer: string;
  area: string;
  community: string | null;
  startingPriceAed: number | null;
  bedroomOptions: string | null;
  expectedCompletion: string | null;
  paymentPlanSummary: string | null;
  brochureUrl: string | null;
  brochureFilename: string | null;
  status: string;
  notes: string | null;
}

async function loadOffPlanList(
  db: Database,
  slug: string,
  searchQuery = "",
  filterStatus = "",
): Promise<OffPlanListData | null> {
  const brok = (await db.execute<{ id: string; name: string; ai_paused: boolean }>(
    sql`SELECT id, name, ai_paused FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{ id: string; name: string; ai_paused: boolean }>;
  if (!brok[0]) return null;
  const rows = (await db.execute(
    sql`
      SELECT id, project_name, developer, area, community,
             starting_price_aed::text AS starting_price_aed,
             bedroom_options, expected_completion::text AS expected_completion,
             payment_plan_summary, brochure_url, brochure_filename, status
      FROM off_plan_projects
      WHERE brokerage_id = ${brok[0].id}
        AND (${searchQuery} = ''
             OR project_name ILIKE ${`%${searchQuery}%`}
             OR developer ILIKE ${`%${searchQuery}%`}
             OR area ILIKE ${`%${searchQuery}%`})
        AND (${filterStatus} = '' OR status = ${filterStatus})
      ORDER BY status ASC, starting_price_aed ASC NULLS LAST, project_name ASC
    `,
  )) as unknown as Array<Record<string, unknown>>;
  return {
    brokerageName: String(brok[0].name),
    brokerageSlug: slug,
    aiPaused: Boolean(brok[0].ai_paused),
    searchQuery,
    filterStatus,
    rows: rows.map((r) => ({
      id: String(r.id),
      projectName: String(r.project_name),
      developer: String(r.developer),
      area: String(r.area),
      community: (r.community as string | null) ?? null,
      startingPriceAed: r.starting_price_aed != null ? Number(r.starting_price_aed) : null,
      bedroomOptions: (r.bedroom_options as string | null) ?? null,
      expectedCompletion: (r.expected_completion as string | null) ?? null,
      paymentPlanSummary: (r.payment_plan_summary as string | null) ?? null,
      brochureUrl: (r.brochure_url as string | null) ?? null,
      brochureFilename: (r.brochure_filename as string | null) ?? null,
      status: String(r.status),
    })),
  };
}

async function loadOffPlanForEdit(
  db: Database,
  brokerageId: string,
  projectId: string,
): Promise<OffPlanEditRow | null> {
  const rows = (await db.execute(
    sql`SELECT id, project_name, developer, area, community,
               starting_price_aed::text AS starting_price_aed,
               bedroom_options, expected_completion::text AS expected_completion,
               payment_plan_summary, brochure_url, brochure_filename, status, notes
        FROM off_plan_projects
        WHERE id = ${projectId}::uuid AND brokerage_id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<Record<string, unknown>>;
  const r = rows[0];
  if (!r) return null;
  return {
    id: String(r.id),
    projectName: String(r.project_name),
    developer: String(r.developer),
    area: String(r.area),
    community: (r.community as string | null) ?? null,
    startingPriceAed: r.starting_price_aed != null ? Number(r.starting_price_aed) : null,
    bedroomOptions: (r.bedroom_options as string | null) ?? null,
    expectedCompletion: (r.expected_completion as string | null) ?? null,
    paymentPlanSummary: (r.payment_plan_summary as string | null) ?? null,
    brochureUrl: (r.brochure_url as string | null) ?? null,
    brochureFilename: (r.brochure_filename as string | null) ?? null,
    status: String(r.status),
    notes: (r.notes as string | null) ?? null,
  };
}

/**
 * Upload a PDF to the Supabase Storage `off_plan_brochures` bucket and
 * return the public URL + the original filename. Uses the service-role
 * key (bypasses RLS). The object path is deterministic per
 * brokerage+project so re-uploads overwrite cleanly.
 */
async function uploadBrochureToStorage(
  file: File,
  brokerageId: string,
  projectId: string,
): Promise<{ url: string; filename: string } | { error: string }> {
  if (file.size === 0) return { error: "Brochure file is empty." };
  if (file.size > 16 * 1024 * 1024) return { error: "Brochure must be 16MB or smaller." };
  if (file.type && file.type !== "application/pdf") {
    return { error: "Brochure must be a PDF." };
  }
  const env = getEnv();
  const objectPath = `${brokerageId}/${projectId}.pdf`;
  const url = `${env.SUPABASE_URL}/storage/v1/object/off_plan_brochures/${objectPath}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/pdf",
      // upsert=true so re-uploading the same project replaces the prior PDF
      "x-upsert": "true",
    },
    body: await file.arrayBuffer(),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    return { error: `Brochure upload failed (${resp.status}): ${body.slice(0, 200)}` };
  }
  return {
    url: `${env.SUPABASE_URL}/storage/v1/object/public/off_plan_brochures/${objectPath}`,
    filename: file.name || `${projectId}.pdf`,
  };
}

async function createOffPlan(
  db: Database,
  brokerageId: string,
  form: FormData,
): Promise<{ id: string } | { error: string }> {
  const projectName = String(form.get("project_name") ?? "").trim();
  const developer = String(form.get("developer") ?? "").trim();
  const area = String(form.get("area") ?? "").trim();
  const community = String(form.get("community") ?? "").trim() || null;
  const priceRaw = String(form.get("starting_price_aed") ?? "").trim();
  const bedroomOptions = String(form.get("bedroom_options") ?? "").trim() || null;
  const expectedCompletion = String(form.get("expected_completion") ?? "").trim() || null;
  const paymentPlanSummary = String(form.get("payment_plan_summary") ?? "").trim() || null;
  const notes = String(form.get("notes") ?? "").trim() || null;
  const status = String(form.get("status") ?? "active").trim();

  if (!projectName || !developer || !area) {
    return { error: "Project name, developer, and area are required." };
  }
  if (!["active", "launching_soon", "sold_out", "paused"].includes(status)) {
    return { error: "Invalid status." };
  }
  const startingPrice = priceRaw ? Number(priceRaw.replace(/[, ]/g, "")) : null;
  if (priceRaw && (!Number.isFinite(startingPrice) || (startingPrice ?? 0) <= 0)) {
    return { error: "Starting price must be a positive number or blank." };
  }
  if (expectedCompletion && !/^\d{4}-\d{2}-\d{2}$/.test(expectedCompletion)) {
    return { error: "Expected completion must be YYYY-MM-DD or blank." };
  }

  // Insert without brochure first, get the new id, then upload PDF (if any)
  // using the id as the object path. Two steps so the object path is stable
  // across edits — same project = same PDF path.
  let newId: string;
  try {
    const result = (await db.execute<{ id: string }>(
      sql`INSERT INTO off_plan_projects
            (brokerage_id, project_name, developer, area, community,
             starting_price_aed, bedroom_options, expected_completion,
             payment_plan_summary, notes, status)
          VALUES (${brokerageId}::uuid, ${projectName}, ${developer}, ${area}, ${community},
                  ${startingPrice}, ${bedroomOptions},
                  ${expectedCompletion ? sql`${expectedCompletion}::date` : null},
                  ${paymentPlanSummary}, ${notes}, ${status})
          RETURNING id::text AS id`,
    )) as unknown as Array<{ id: string }>;
    newId = String(result[0]?.id ?? "");
    if (!newId) return { error: "Failed to create project (no id returned)." };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }

  const brochureFile = form.get("brochure");
  if (brochureFile instanceof File && brochureFile.size > 0) {
    const up = await uploadBrochureToStorage(brochureFile, brokerageId, newId);
    if ("error" in up) {
      // Project row created but PDF failed — surface the error but keep the
      // row so the admin can retry the upload via the edit form.
      return { error: `${up.error} (Project was created without a brochure; edit it to retry.)` };
    }
    await db.execute(
      sql`UPDATE off_plan_projects
          SET brochure_url = ${up.url}, brochure_filename = ${up.filename}, updated_at = now()
          WHERE id = ${newId}::uuid`,
    );
  }
  return { id: newId };
}

async function updateOffPlan(
  db: Database,
  brokerageId: string,
  projectId: string,
  form: FormData,
): Promise<string | null> {
  const projectName = String(form.get("project_name") ?? "").trim();
  const developer = String(form.get("developer") ?? "").trim();
  const area = String(form.get("area") ?? "").trim();
  const community = String(form.get("community") ?? "").trim() || null;
  const priceRaw = String(form.get("starting_price_aed") ?? "").trim();
  const bedroomOptions = String(form.get("bedroom_options") ?? "").trim() || null;
  const expectedCompletion = String(form.get("expected_completion") ?? "").trim() || null;
  const paymentPlanSummary = String(form.get("payment_plan_summary") ?? "").trim() || null;
  const notes = String(form.get("notes") ?? "").trim() || null;
  const status = String(form.get("status") ?? "active").trim();

  if (!projectName || !developer || !area) {
    return "Project name, developer, and area are required.";
  }
  if (!["active", "launching_soon", "sold_out", "paused"].includes(status)) {
    return "Invalid status.";
  }
  const startingPrice = priceRaw ? Number(priceRaw.replace(/[, ]/g, "")) : null;
  if (priceRaw && (!Number.isFinite(startingPrice) || (startingPrice ?? 0) <= 0)) {
    return "Starting price must be a positive number or blank.";
  }
  if (expectedCompletion && !/^\d{4}-\d{2}-\d{2}$/.test(expectedCompletion)) {
    return "Expected completion must be YYYY-MM-DD or blank.";
  }

  // Optional brochure replacement — only upload if a non-empty file was sent.
  let newBrochureUrl: string | null = null;
  let newBrochureFilename: string | null = null;
  const brochureFile = form.get("brochure");
  if (brochureFile instanceof File && brochureFile.size > 0) {
    const up = await uploadBrochureToStorage(brochureFile, brokerageId, projectId);
    if ("error" in up) return up.error;
    newBrochureUrl = up.url;
    newBrochureFilename = up.filename;
  }

  try {
    await db.execute(
      sql`UPDATE off_plan_projects
          SET project_name = ${projectName},
              developer = ${developer},
              area = ${area},
              community = ${community},
              starting_price_aed = ${startingPrice},
              bedroom_options = ${bedroomOptions},
              expected_completion = ${expectedCompletion ? sql`${expectedCompletion}::date` : null},
              payment_plan_summary = ${paymentPlanSummary},
              notes = ${notes},
              status = ${status},
              brochure_url = COALESCE(${newBrochureUrl}, brochure_url),
              brochure_filename = COALESCE(${newBrochureFilename}, brochure_filename),
              updated_at = now()
          WHERE id = ${projectId}::uuid AND brokerage_id = ${brokerageId}::uuid`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function deleteOffPlan(db: Database, brokerageId: string, projectId: string): Promise<void> {
  // Best-effort PDF cleanup — keep the row delete the source of truth, log
  // (but don't fail) on storage errors. The stable object path means a
  // re-created project would just overwrite this anyway.
  const env = getEnv();
  const objectPath = `${brokerageId}/${projectId}.pdf`;
  fetch(`${env.SUPABASE_URL}/storage/v1/object/off_plan_brochures/${objectPath}`, {
    method: "DELETE",
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
    },
  }).catch(() => undefined);
  await db.execute(
    sql`DELETE FROM off_plan_projects
        WHERE id = ${projectId}::uuid AND brokerage_id = ${brokerageId}::uuid`,
  );
}

// ----------------------------------------------------------------------------
// Off-plan list page
// ----------------------------------------------------------------------------
function offPlanListHtml(
  d: OffPlanListData,
  devMode: boolean,
  ok: string | null,
  role: Role = "admin",
): string {
  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const statusHref = (s: string) => {
    const p = new URLSearchParams();
    if (s) p.set("status", s);
    if (d.searchQuery) p.set("q", d.searchQuery);
    const qs = p.toString();
    return `/dashboard/${slugEnc}/off-plan${qs ? `?${qs}` : ""}`;
  };
  const tab = (key: string, label: string) =>
    `<a class="${d.filterStatus === key ? "active" : ""}" href="${statusHref(key)}">${label}</a>`;
  const statusTabs = `<div class="filter-tabs">
    ${tab("", "All")}
    ${tab("active", "Active")}
    ${tab("launching_soon", "Launching soon")}
    ${tab("sold_out", "Sold out")}
    ${tab("paused", "Paused")}
  </div>`;
  const searchBar = `<div class="section-head" style="margin-top: 0;">
    <div></div>
    <form method="GET" action="/dashboard/${slugEnc}/off-plan" class="search-form">
      ${d.filterStatus ? `<input type="hidden" name="status" value="${escapeHtml(d.filterStatus)}">` : ""}
      <input type="search" name="q" value="${escapeHtml(d.searchQuery)}" placeholder="Search by project, developer, area…" autocomplete="off">
      ${d.searchQuery ? `<a class="search-clear" href="${statusHref(d.filterStatus)}">Clear</a>` : ""}
    </form>
  </div>
  ${statusTabs}`;
  const empty = d.searchQuery
    ? `<div class="empty-state">
        <div class="empty-state-glyph">▭</div>
        <div class="empty-state-title">No off-plan projects match "${escapeHtml(d.searchQuery)}"</div>
        <div class="empty-state-sub">Try a different search, or <a href="/dashboard/${slugEnc}/off-plan">clear the filter</a>.</div>
      </div>`
    : `<div class="empty-state">
        <div class="empty-state-glyph">▭</div>
        <div class="empty-state-title">No off-plan projects yet</div>
        <div class="empty-state-sub">Add a project + upload its brochure PDF so the bot can send it to off-plan leads.</div>
      </div>`;
  const body =
    d.rows.length === 0
      ? searchBar + empty
      : `${searchBar}<div class="card" style="padding: 0;">
        <table>
          <thead><tr>
            <th style="padding-inline-start: 1rem;">Project</th>
            <th>Area</th>
            <th>From</th>
            <th>Handover</th>
            <th>Brochure</th>
            <th>Status</th>
            <th style="padding-inline-end: 1rem;"></th>
          </tr></thead>
          <tbody>
            ${d.rows
              .map(
                (p) => `<tr>
                <td style="padding-inline-start: 1rem;">
                  <div style="font-weight: 600;">${escapeHtml(p.projectName)}</div>
                  <div style="color: var(--muted); font-size: 0.75rem;">${escapeHtml(p.developer)}${p.bedroomOptions ? ` · ${escapeHtml(p.bedroomOptions)}` : ""}</div>
                </td>
                <td>${escapeHtml(p.area)}${p.community ? `<div style="color: var(--muted); font-size: 0.75rem;">${escapeHtml(p.community)}</div>` : ""}</td>
                <td>${p.startingPriceAed != null ? `AED ${p.startingPriceAed.toLocaleString()}` : "—"}</td>
                <td>${p.expectedCompletion ? escapeHtml(p.expectedCompletion) : "—"}</td>
                <td>${p.brochureUrl ? `<a href="${escapeHtml(p.brochureUrl)}" target="_blank" rel="noopener noreferrer" style="color: var(--brand); text-decoration: none; font-size: 0.875rem;">📎 ${escapeHtml(p.brochureFilename ?? "PDF")}</a>` : `<span style="color: var(--muted); font-size: 0.8125rem;">no PDF</span>`}</td>
                <td><span class="pill ${p.status === "active" ? "pill-sale" : ""}">${escapeHtml(p.status.replace(/_/g, " "))}</span></td>
                <td style="padding-inline-end: 1rem; text-align: end;">${
                  role === "admin"
                    ? `<a class="table-edit-link" href="/dashboard/${slugEnc}/off-plan/${encodeURIComponent(p.id)}/edit">Edit</a>`
                    : ""
                }</td>
              </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </div>`;
  const headerActions =
    role === "admin"
      ? `<a class="btn-primary" href="/dashboard/${slugEnc}/off-plan/new">+ Add off-plan project</a> ${renderAiPauseToggle(d.brokerageSlug, d.aiPaused)}`
      : "";
  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "off-plan",
    title: `Off-plan projects (${d.rows.length})`,
    crumb: "Inventory",
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${slugEnc}/off-plan`,
    headerActions,
    toast: ok,
    role,
  });
}

// ----------------------------------------------------------------------------
// Off-plan create/edit form (multipart for the brochure PDF)
// ----------------------------------------------------------------------------
function offPlanFormHtml(
  brok: BrokerageHeader,
  devMode: boolean,
  error: string | null,
  edit: OffPlanEditRow | null,
): string {
  const slugEnc = encodeURIComponent(brok.slug);
  const isEdit = edit !== null;
  const action = isEdit
    ? `/dashboard/${slugEnc}/off-plan/${edit.id}`
    : `/dashboard/${slugEnc}/off-plan`;
  const sel = (val: string, target: string | undefined) => (target === val ? "selected" : "");
  const statusDefault = edit?.status ?? "active";
  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
<form method="POST" action="${action}" class="card" enctype="multipart/form-data">
  <div class="form-grid">
    <div class="field full">
      <label>Project name *</label>
      <input type="text" name="project_name" required placeholder="e.g. Marina Shores by Emaar" value="${escapeHtml(edit?.projectName ?? "")}">
    </div>
    <div class="field">
      <label>Developer *</label>
      <input type="text" name="developer" required placeholder="e.g. Emaar" value="${escapeHtml(edit?.developer ?? "")}">
    </div>
    <div class="field">
      <label>Area *</label>
      <input type="text" name="area" required placeholder="e.g. Dubai Marina" value="${escapeHtml(edit?.area ?? "")}">
      <div class="hint">Match how leads typically refer to it</div>
    </div>
    <div class="field">
      <label>Community</label>
      <input type="text" name="community" placeholder="e.g. Marina Promenade" value="${escapeHtml(edit?.community ?? "")}">
    </div>
    <div class="field">
      <label>Starting price (AED)</label>
      <input type="text" name="starting_price_aed" placeholder="1700000" value="${edit?.startingPriceAed ?? ""}">
      <div class="hint">Cheapest unit's price; used by budget matching</div>
    </div>
    <div class="field">
      <label>Bedroom options</label>
      <input type="text" name="bedroom_options" placeholder="1BR/2BR/3BR" value="${escapeHtml(edit?.bedroomOptions ?? "")}">
      <div class="hint">Free text — shows in the WhatsApp caption</div>
    </div>
    <div class="field">
      <label>Expected completion</label>
      <input type="date" name="expected_completion" value="${escapeHtml(edit?.expectedCompletion ?? "")}">
      <div class="hint">YYYY-MM-DD (anywhere in the handover month)</div>
    </div>
    <div class="field">
      <label>Status</label>
      <select name="status">
        <option value="active" ${sel("active", statusDefault)}>Active</option>
        <option value="launching_soon" ${sel("launching_soon", statusDefault)}>Launching soon</option>
        <option value="sold_out" ${sel("sold_out", statusDefault)}>Sold out</option>
        <option value="paused" ${sel("paused", statusDefault)}>Paused</option>
      </select>
    </div>
    <div class="field full">
      <label>Payment plan summary</label>
      <input type="text" name="payment_plan_summary" placeholder="e.g. 80/20 plan — 20% on booking, 60% during construction, 20% on handover" value="${escapeHtml(edit?.paymentPlanSummary ?? "")}">
      <div class="hint">Shows in the WhatsApp caption above the brochure</div>
    </div>
    <div class="field full">
      <label>Brochure PDF</label>
      <input type="file" name="brochure" accept="application/pdf">
      <div class="hint">
        ${
          edit?.brochureUrl
            ? `Current: <a href="${escapeHtml(edit.brochureUrl)}" target="_blank" rel="noopener noreferrer" style="color: var(--brand);">📎 ${escapeHtml(edit.brochureFilename ?? "brochure.pdf")}</a> — uploading a new file replaces it.`
            : "PDF up to 16MB. The bot sends this file to leads matching this project's criteria."
        }
      </div>
    </div>
    <div class="field full">
      <label>Internal notes</label>
      <textarea name="notes" placeholder="Anything the team should know — e.g. agent contacts at the developer, launch dates...">${escapeHtml(edit?.notes ?? "")}</textarea>
      <div class="hint">Operator-only; never shown to the lead.</div>
    </div>
  </div>
  <div class="form-actions">
    <button type="submit" class="btn-primary">${isEdit ? "Save changes" : "Create off-plan project"}</button>
    <a href="/dashboard/${slugEnc}/off-plan" class="btn-secondary">Cancel</a>
    ${
      isEdit
        ? `<form method="POST" action="/dashboard/${slugEnc}/off-plan/${edit.id}/delete" style="display: inline; margin-inline-start: auto;" onsubmit="return confirm('Delete &quot;${escapeHtml(edit.projectName).replace(/'/g, "&#39;")}&quot;? This removes the project + its PDF. Cannot be undone.');">
          <button type="submit" class="btn-secondary" style="color: var(--red); border-color: var(--red);">Delete</button>
        </form>`
        : ""
    }
  </div>
</form>`;
  return opPageShell({
    brokerageName: brok.name,
    slug: brok.slug,
    active: "off-plan",
    title: isEdit ? "Edit off-plan project" : "Add off-plan project",
    crumb: isEdit
      ? `Inventory · Off-plan · Edit · ${edit.projectName}`
      : "Inventory · Off-plan · New",
    body,
    aiPaused: brok.aiPaused,
    devMode,
    returnPath: isEdit
      ? `/dashboard/${slugEnc}/off-plan/${edit.id}/edit`
      : `/dashboard/${slugEnc}/off-plan/new`,
    headerActions: renderAiPauseToggle(brok.slug, brok.aiPaused),
    toast: null,
  });
}

// ============================================================================
// EOI list page (admin only) + edit + CSV export
// Per the broker-fit "EOI capture for off-plan" MUST gap. Bot writes EOIs
// via capture_eoi tool; this page is where the human agent works the queue.
// ============================================================================

interface EoiListData {
  brokerageName: string;
  brokerageSlug: string;
  brokerageId: string;
  aiPaused: boolean;
  reraPermit: string | null;
  filterStatus: string;
  counts: {
    all: number;
    collected: number;
    submitted: number;
    confirmed: number;
    rejected: number;
    withdrawn: number;
  };
  rows: Array<{
    id: string;
    leadName: string | null;
    leadPhone: string | null;
    email: string | null;
    nationality: string | null;
    projectName: string;
    developer: string | null;
    preferredUnitType: string | null;
    preferredFloorPref: string | null;
    budgetMax: number | null;
    status: string;
    emiratesIdCollected: boolean;
    passportCollected: boolean;
    notes: string | null;
    createdAt: string;
    submittedAt: string | null;
  }>;
}

async function loadEoiList(
  db: Database,
  slug: string,
  filterStatus: string,
): Promise<EoiListData | null> {
  const brokRows = (await db.execute<{
    id: string;
    name: string;
    ai_paused: boolean;
    rera_permit: string | null;
  }>(
    sql`SELECT id, name, ai_paused, rera_permit FROM brokerages WHERE slug = ${slug} LIMIT 1`,
  )) as unknown as Array<{
    id: string;
    name: string;
    ai_paused: boolean;
    rera_permit: string | null;
  }>;
  const brok = brokRows[0];
  if (!brok) return null;

  // Status counts in one round-trip so the filter tabs render with badges.
  const countRows = (await db.execute<{ status: string; n: number }>(
    sql`SELECT status, COUNT(*)::int AS n
        FROM expressions_of_interest
        WHERE brokerage_id = ${brok.id}::uuid
        GROUP BY status`,
  )) as unknown as Array<{ status: string; n: number }>;
  const counts = { all: 0, collected: 0, submitted: 0, confirmed: 0, rejected: 0, withdrawn: 0 };
  for (const c of countRows) {
    counts.all += Number(c.n);
    if (c.status in counts) {
      counts[c.status as keyof typeof counts] = Number(c.n);
    }
  }

  const statusFilter = filterStatus && filterStatus !== "all" ? filterStatus : "";
  const rows = (await db.execute(
    sql`SELECT
          eoi.id,
          ld.name AS lead_name,
          ld.phone AS lead_phone,
          eoi.email,
          eoi.nationality,
          op.project_name,
          op.developer,
          eoi.preferred_unit_type,
          eoi.preferred_floor_pref,
          eoi.budget_max::text AS budget_max,
          eoi.status,
          eoi.emirates_id_collected,
          eoi.passport_collected,
          eoi.notes,
          eoi.created_at,
          eoi.submitted_at
        FROM expressions_of_interest eoi
        INNER JOIN leads ld ON ld.id = eoi.lead_id
        INNER JOIN off_plan_projects op ON op.id = eoi.off_plan_project_id
        WHERE eoi.brokerage_id = ${brok.id}::uuid
          AND (${statusFilter} = '' OR eoi.status = ${statusFilter})
        ORDER BY eoi.created_at DESC
        LIMIT 200`,
  )) as unknown as Array<Record<string, unknown>>;

  return {
    brokerageName: brok.name,
    brokerageSlug: slug,
    brokerageId: brok.id,
    aiPaused: Boolean(brok.ai_paused),
    reraPermit: brok.rera_permit,
    filterStatus: filterStatus || "all",
    counts,
    rows: rows.map((r) => ({
      id: String(r.id),
      leadName: (r.lead_name as string | null) ?? null,
      leadPhone: (r.lead_phone as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      nationality: (r.nationality as string | null) ?? null,
      projectName: String(r.project_name),
      developer: (r.developer as string | null) ?? null,
      preferredUnitType: (r.preferred_unit_type as string | null) ?? null,
      preferredFloorPref: (r.preferred_floor_pref as string | null) ?? null,
      budgetMax: r.budget_max != null ? Number(r.budget_max) : null,
      status: String(r.status),
      emiratesIdCollected: Boolean(r.emirates_id_collected),
      passportCollected: Boolean(r.passport_collected),
      notes: (r.notes as string | null) ?? null,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      submittedAt:
        r.submitted_at instanceof Date
          ? r.submitted_at.toISOString()
          : ((r.submitted_at as string | null) ?? null),
    })),
  };
}

async function updateEoi(
  db: Database,
  brokerageId: string,
  eoiId: string,
  form: FormData,
): Promise<string | null> {
  const status = String(form.get("status") ?? "").trim();
  const emiratesId = form.get("emirates_id_collected") === "on";
  const passport = form.get("passport_collected") === "on";
  const notes = String(form.get("notes") ?? "").trim() || null;
  const allowed = new Set(["collected", "submitted", "confirmed", "rejected", "withdrawn"]);
  if (!allowed.has(status)) return "Invalid status.";
  // submitted_at is set on the FIRST flip to status='submitted' and never
  // again — so the broker can see when the EOI actually went out.
  const setSubmittedAt =
    status === "submitted" ? sql`COALESCE(submitted_at, now())` : sql`submitted_at`;
  try {
    await db.execute(
      sql`UPDATE expressions_of_interest
          SET status = ${status},
              emirates_id_collected = ${emiratesId},
              passport_collected = ${passport},
              notes = ${notes},
              submitted_at = ${setSubmittedAt}
          WHERE id = ${eoiId}::uuid AND brokerage_id = ${brokerageId}::uuid`,
    );
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function buildEoiCsv(
  db: Database,
  slug: string,
  filterStatus: string,
): Promise<string | null> {
  const data = await loadEoiList(db, slug, filterStatus);
  if (!data) return null;
  // Headers match what a Dubai developer's launch team typically wants.
  // RERA is the brokerage's RERA permit number — same on every row.
  const headers = [
    "eoi_id",
    "lead_name",
    "lead_phone",
    "email",
    "nationality",
    "project",
    "developer",
    "unit_type",
    "floor_pref",
    "budget_aed",
    "broker_rera",
    "status",
    "emirates_id_collected",
    "passport_collected",
    "notes",
    "created_at",
    "submitted_at",
  ];
  const csvEscape = (v: string | number | boolean | null): string => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [headers.join(",")];
  for (const r of data.rows) {
    lines.push(
      [
        csvEscape(r.id),
        csvEscape(r.leadName),
        csvEscape(r.leadPhone),
        csvEscape(r.email),
        csvEscape(r.nationality),
        csvEscape(r.projectName),
        csvEscape(r.developer),
        csvEscape(r.preferredUnitType),
        csvEscape(r.preferredFloorPref),
        csvEscape(r.budgetMax),
        csvEscape(data.reraPermit),
        csvEscape(r.status),
        csvEscape(r.emiratesIdCollected),
        csvEscape(r.passportCollected),
        csvEscape(r.notes),
        csvEscape(r.createdAt),
        csvEscape(r.submittedAt),
      ].join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

function eoiListHtml(
  d: EoiListData,
  devMode: boolean,
  ok: string | null,
  error: string | null = null,
): string {
  const slugEnc = encodeURIComponent(d.brokerageSlug);
  const tab = (val: string, label: string) => {
    const active = d.filterStatus === val;
    const href = `/dashboard/${slugEnc}/eois${val === "all" ? "" : `?status=${val}`}`;
    const count = val === "all" ? d.counts.all : (d.counts[val as keyof typeof d.counts] ?? 0);
    return `<a href="${href}" class="${active ? "filter-tab active" : "filter-tab"}">${label} <span style="opacity: 0.7;">${count}</span></a>`;
  };
  const statusBadge = (s: string) => {
    const colors: Record<string, string> = {
      collected: "var(--amber)",
      submitted: "var(--blue, #0369a1)",
      confirmed: "var(--green, #15803d)",
      rejected: "var(--red, #b91c1c)",
      withdrawn: "var(--ink-soft)",
    };
    const color = colors[s] ?? "var(--ink-soft)";
    return `<span style="background: ${color}22; color: ${color}; font-size: 0.75rem; font-weight: 600; padding: 0.125rem 0.5rem; border-radius: 999px; text-transform: uppercase; letter-spacing: 0.04em;">${escapeHtml(s)}</span>`;
  };

  const rowsHtml =
    d.rows.length === 0
      ? `<div class="card" style="text-align: center; padding: 3rem 1rem; color: var(--ink-soft);">No EOIs ${d.filterStatus === "all" ? "captured yet" : `with status "${escapeHtml(d.filterStatus)}"`}.</div>`
      : `<div class="card" style="padding: 0; overflow-x: auto;">
          <table>
            <thead><tr>
              <th>Lead</th><th>Project</th><th>Unit</th><th>Floor</th><th>Email</th><th>Nationality</th><th>Status</th><th>Created</th><th></th>
            </tr></thead>
            <tbody>
              ${d.rows
                .map(
                  (r) => `<tr>
                <td><div style="font-weight: 600;">${escapeHtml(r.leadName ?? "Anonymous")}</div><div style="color: var(--ink-soft); font-size: 0.8125rem; font-variant-numeric: tabular-nums;">${escapeHtml(r.leadPhone ?? "")}</div></td>
                <td>${escapeHtml(r.projectName)}${r.developer ? `<div style="color: var(--ink-soft); font-size: 0.8125rem;">${escapeHtml(r.developer)}</div>` : ""}</td>
                <td>${escapeHtml(r.preferredUnitType ?? "")}</td>
                <td>${escapeHtml(r.preferredFloorPref ?? "")}</td>
                <td style="font-size: 0.8125rem;">${escapeHtml(r.email ?? "")}</td>
                <td style="font-size: 0.8125rem;">${escapeHtml(r.nationality ?? "")}</td>
                <td>${statusBadge(r.status)}${r.emiratesIdCollected ? '<div style="color: var(--ink-soft); font-size: 0.7rem; margin-top: 0.25rem;">EID ✓</div>' : ""}</td>
                <td style="font-size: 0.8125rem; color: var(--ink-soft); white-space: nowrap;">${escapeHtml(r.createdAt.slice(0, 10))}</td>
                <td>
                  <details style="position: relative;">
                    <summary style="cursor: pointer; padding: 0.25rem 0.5rem; background: var(--bg-alt); border-radius: 6px; font-size: 0.75rem; list-style: none;">Edit</summary>
                    <form method="POST" action="/dashboard/${slugEnc}/eois/${escapeHtml(r.id)}" style="position: absolute; inset-inline-end: 0; top: 100%; margin-block-start: 0.25rem; background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 0.75rem; min-width: 240px; z-index: 10; box-shadow: 0 4px 12px rgba(0,0,0,0.08);">
                      <label style="display: block; font-size: 0.75rem; font-weight: 600; margin-bottom: 0.25rem;">Status</label>
                      <select name="status" style="width: 100%; margin-bottom: 0.5rem;">
                        ${["collected", "submitted", "confirmed", "rejected", "withdrawn"].map((s) => `<option value="${s}"${s === r.status ? " selected" : ""}>${s}</option>`).join("")}
                      </select>
                      <label class="check" style="margin-bottom: 0.25rem;"><input type="checkbox" name="emirates_id_collected"${r.emiratesIdCollected ? " checked" : ""}> Emirates ID</label>
                      <label class="check" style="margin-bottom: 0.5rem;"><input type="checkbox" name="passport_collected"${r.passportCollected ? " checked" : ""}> Passport</label>
                      <textarea name="notes" rows="2" placeholder="Notes…" style="width: 100%; margin-bottom: 0.5rem; font-size: 0.8125rem;">${escapeHtml(r.notes ?? "")}</textarea>
                      <button type="submit" class="btn-primary" style="width: 100%; padding: 0.375rem;">Save</button>
                    </form>
                  </details>
                </td>
              </tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>`;

  const body = `
${error ? `<div class="form-error">${escapeHtml(error)}</div>` : ""}
${ok === "eoi-updated" ? '<div class="toast">EOI updated.</div>' : ""}
<p class="hint" style="margin: -0.25rem 0 1rem;">Captured by the WA bot during the off-plan flow. RERA permit on this brokerage (<code>${escapeHtml(d.reraPermit ?? "(none set)")}</code>) is auto-included on the CSV export so the developer's launch team gets a ready-to-file form.</p>
<div style="display: flex; gap: 0.375rem; flex-wrap: wrap; margin-bottom: 1rem;">
  ${tab("all", "All")} ${tab("collected", "Collected")} ${tab("submitted", "Submitted")} ${tab("confirmed", "Confirmed")} ${tab("rejected", "Rejected")} ${tab("withdrawn", "Withdrawn")}
</div>
${rowsHtml}`;

  return opPageShell({
    brokerageName: d.brokerageName,
    slug: d.brokerageSlug,
    active: "eois",
    title: "Expressions of Interest",
    crumb: "Off-plan · EOIs",
    body,
    aiPaused: d.aiPaused,
    devMode,
    returnPath: `/dashboard/${slugEnc}/eois`,
    headerActions: `<a class="btn-secondary" href="/dashboard/${slugEnc}/eois/export.csv${d.filterStatus !== "all" ? `?status=${d.filterStatus}` : ""}">Export CSV</a> ${renderAiPauseToggle(d.brokerageSlug, d.aiPaused)}`,
  });
}
