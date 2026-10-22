import {
  type Database,
  agents,
  brokerages,
  expressionsOfInterest,
  followUpQueue,
  leads,
  listings,
  offPlanProjects,
  sql,
  viewingConfirmations,
  viewings,
} from "@whatsappos/db";
import { type AgentContext, type Logger, getEnv } from "@whatsappos/shared";
import { resolveAreaForSearch } from "../lib/areas";
import {
  type BusinessHoursConfig,
  isWithinBusinessHours,
  nextBusinessSlots,
} from "../lib/business-hours";
import { getFreeSlots } from "../lib/google-calendar";
import {
  notifyAgentViewingCancelled,
  notifyAgentViewingRequest,
  notifyLeadEscalation,
  notifyOperationalAlert,
  resolveBrokerageRouting,
} from "../lib/notifications";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * Tool dispatcher. Each handler receives the tool input + agent context and
 * returns a JSON-serializable result. Errors are returned as
 * `{ error: "..." }` so the model sees them and can recover; throwing here
 * would abort the agent loop.
 */
export interface ToolHandlerContext {
  db: Database;
  agentContext: AgentContext;
  log: Logger;
}

export type ToolHandler = (
  input: Record<string, unknown>,
  ctx: ToolHandlerContext,
) => Promise<unknown>;

export const TOOL_HANDLERS: Record<string, ToolHandler> = {
  get_matching_listings: async (input, ctx) => {
    const { area, budget_min, budget_max, bedrooms, transaction } = input as {
      area?: string;
      budget_min?: number | null;
      budget_max?: number | null;
      bedrooms?: string;
      transaction: "sale" | "rent";
    };
    // Phase 4: "JBR", "مارينا", "मरीना" and light typos resolve to the
    // canonical area name before the (unchanged) exact-match RPC runs.
    const resolved = await resolveAreaForSearch(
      ctx.db,
      ctx.log,
      ctx.agentContext.brokerageId,
      area,
    );
    const rows = (await ctx.db.execute(
      sql`SELECT * FROM get_matching_listings(
        ${ctx.agentContext.brokerageId}::uuid,
        ${resolved?.canonical ?? null},
        ${budget_min ?? null},
        ${budget_max ?? null},
        ${bedrooms ?? null},
        ${transaction}
      )`,
    )) as unknown as Array<Record<string, unknown>>;
    // Normalize snake_case RPC output to the camelCase the rest of the
    // codebase expects (run.ts reads priceAed, post-checks reads sqft, etc).
    const listings = rows.map((r) => ({
      id: String(r.id),
      ref_no: r.ref_no,
      title: r.title,
      area: r.area,
      building: r.building,
      bedrooms: r.bedrooms,
      bathrooms: r.bathrooms,
      sqft: r.sqft == null ? null : Number(r.sqft),
      priceAed: r.price_aed == null ? null : Number(r.price_aed),
      transaction: r.transaction,
      status: r.status,
      description: r.description,
      match_score: r.match_score,
    }));
    return {
      listings,
      // Tell the model what was actually searched, so "shops in JBR" can be
      // answered as Jumeirah Beach Residence without it guessing.
      area_searched: resolved
        ? { input: area, canonical: resolved.canonical, method: resolved.method }
        : null,
    };
  },

  get_listing_details: async (input, ctx) => {
    const { listing_id } = input as { listing_id: string };
    const rows = await ctx.db
      .select()
      .from(listings)
      .where(
        sql`${listings.id} = ${listing_id} AND ${listings.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const listing = rows[0];
    if (!listing) return { error: "listing_not_found" };
    // Strip the embedding (large + opaque) before returning to the model.
    const { embedding: _embedding, ...rest } = listing;
    return rest;
  },

  search_listings_semantic: async (input, ctx) => {
    const { query } = input as { query: string };
    if (!query || query.length === 0) return { error: "query_required" };
    // Embedding lookup happens in Stage 5 when whisper/vision land. For now,
    // fall back to LIKE on title + description so the tool is usable end-to-end.
    const pattern = `%${query.replace(/[%_]/g, "\\$&")}%`;
    const rows = await ctx.db
      .select()
      .from(listings)
      .where(
        sql`${listings.brokerageId} = ${ctx.agentContext.brokerageId}
            AND ${listings.status} = 'active'
            AND (${listings.title} ILIKE ${pattern} OR ${listings.description} ILIKE ${pattern} OR ${listings.area} ILIKE ${pattern})`,
      )
      .limit(5);
    return { listings: rows.map(({ embedding: _e, ...rest }) => rest) };
  },

  get_matching_off_plan: async (input, ctx) => {
    const { area, budget_max, completion_window } = input as {
      area?: string | null;
      budget_max?: number | null;
      completion_window?: "any" | "ready_within_year" | "1_to_3_years" | "3_plus_years";
    };

    // Build the WHERE clause incrementally. brokerage scope + active status
    // are always applied. Budget cap is applied with a 10% headroom (matches
    // the ready-property matching pattern — leads who say "5M" will accept
    // "5.4M starting price" for the right project).
    const filters: ReturnType<typeof sql>[] = [
      sql`${offPlanProjects.brokerageId} = ${ctx.agentContext.brokerageId}`,
      sql`${offPlanProjects.status} = 'active'`,
    ];

    if (typeof budget_max === "number" && Number.isFinite(budget_max)) {
      const ceiling = budget_max * 1.1;
      filters.push(
        sql`(${offPlanProjects.startingPriceAed} IS NULL OR ${offPlanProjects.startingPriceAed} <= ${ceiling})`,
      );
    }

    if (area && area.trim().length > 0 && area.toLowerCase() !== "anywhere") {
      const pattern = `%${area.replace(/[%_]/g, "\\$&")}%`;
      filters.push(
        sql`(${offPlanProjects.area} ILIKE ${pattern} OR ${offPlanProjects.community} ILIKE ${pattern})`,
      );
    }

    // completion_window maps to date ranges off NOW(). Postgres date arithmetic
    // handles NULL gracefully (NULL compared to anything is NULL → filtered out
    // unless we add IS NULL OR). Off-plan projects without an expected_completion
    // are unfiltered when window='any' and excluded otherwise (better to miss
    // a borderline match than to send the wrong handover timeline).
    if (completion_window === "ready_within_year") {
      filters.push(
        sql`${offPlanProjects.expectedCompletion} IS NOT NULL AND ${offPlanProjects.expectedCompletion} <= (now() + interval '12 months')`,
      );
    } else if (completion_window === "1_to_3_years") {
      filters.push(
        sql`${offPlanProjects.expectedCompletion} IS NOT NULL
            AND ${offPlanProjects.expectedCompletion} > (now() + interval '12 months')
            AND ${offPlanProjects.expectedCompletion} <= (now() + interval '36 months')`,
      );
    } else if (completion_window === "3_plus_years") {
      filters.push(
        sql`${offPlanProjects.expectedCompletion} IS NOT NULL AND ${offPlanProjects.expectedCompletion} > (now() + interval '36 months')`,
      );
    }

    const whereClause = filters.reduce<ReturnType<typeof sql>>(
      (acc, f, i) => (i === 0 ? f : sql`${acc} AND ${f}`),
      sql``,
    );

    const rows = await ctx.db
      .select({
        id: offPlanProjects.id,
        project_name: offPlanProjects.projectName,
        developer: offPlanProjects.developer,
        area: offPlanProjects.area,
        community: offPlanProjects.community,
        starting_price_aed: offPlanProjects.startingPriceAed,
        bedroom_options: offPlanProjects.bedroomOptions,
        expected_completion: offPlanProjects.expectedCompletion,
        payment_plan_summary: offPlanProjects.paymentPlanSummary,
        brochure_url: offPlanProjects.brochureUrl,
        brochure_filename: offPlanProjects.brochureFilename,
      })
      .from(offPlanProjects)
      .where(whereClause)
      .orderBy(sql`${offPlanProjects.startingPriceAed} ASC NULLS LAST`)
      .limit(3);

    const projects = rows.map((r) => ({
      id: String(r.id),
      project_name: r.project_name,
      developer: r.developer,
      area: r.area,
      community: r.community,
      starting_price_aed: r.starting_price_aed == null ? null : Number(r.starting_price_aed),
      bedroom_options: r.bedroom_options,
      expected_completion: r.expected_completion,
      payment_plan_summary: r.payment_plan_summary,
      brochure_url: r.brochure_url,
      brochure_filename: r.brochure_filename,
    }));

    return { projects };
  },

  send_brochures: async (input, ctx) => {
    const { items } = input as {
      items?: Array<{ project_id?: string; caption?: string }>;
    };
    if (!Array.isArray(items) || items.length === 0) {
      return { error: "items_required" };
    }

    // Look up the lead's phone once — used for all sends in this batch.
    const leadRow = await ctx.db
      .select({ phone: leads.phone })
      .from(leads)
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
      .limit(1);
    const phone = leadRow[0]?.phone;
    if (!phone) return { error: "lead_phone_missing" };

    const sent: Array<{ project_id: string; project_name: string; message_id: string }> = [];
    const failed: Array<{ project_id: string; reason: string }> = [];
    let lastMessageId = "";

    for (const item of items) {
      const projectId = item.project_id;
      const caption = item.caption;
      if (!projectId || !caption) {
        failed.push({
          project_id: projectId ?? "unknown",
          reason: "project_id_or_caption_missing",
        });
        continue;
      }
      const trimmedCaption = caption.length > 600 ? `${caption.slice(0, 597)}...` : caption;

      const projectRows = await ctx.db
        .select({
          id: offPlanProjects.id,
          projectName: offPlanProjects.projectName,
          brochureUrl: offPlanProjects.brochureUrl,
          brochureFilename: offPlanProjects.brochureFilename,
        })
        .from(offPlanProjects)
        .where(
          sql`${offPlanProjects.id} = ${projectId} AND ${offPlanProjects.brokerageId} = ${ctx.agentContext.brokerageId}`,
        )
        .limit(1);
      const project = projectRows[0];
      if (!project) {
        failed.push({ project_id: projectId, reason: "project_not_found" });
        continue;
      }
      if (!project.brochureUrl) {
        failed.push({ project_id: projectId, reason: "brochure_url_missing" });
        continue;
      }

      // Sends are sequential so the lead receives brochures in the order
      // the AI listed them. Parallel sends would race and arrive in random
      // order, which reads worse for a sales conversation.
      const sendResult = await sendWhatsAppTwoPhase(ctx.db, {
        conversationId: ctx.agentContext.conversationId,
        toPhone: phone,
        content: {
          kind: "media",
          body: trimmedCaption,
          mediaUrl: project.brochureUrl,
          mediaFilename: project.brochureFilename ?? `${project.projectName}.pdf`,
        },
        agentActionJson: {
          tool: "send_brochures",
          off_plan_project_id: project.id,
          project_name: project.projectName,
        },
      });
      sent.push({
        project_id: project.id,
        project_name: project.projectName,
        message_id: sendResult.messageId,
      });
      lastMessageId = sendResult.messageId;
    }

    // _finalized ends the agent loop turn after the full batch has been
    // sent. The lead sees the brochures as a sequence of WhatsApp messages;
    // the AI then waits for the next inbound (typically the lead asking
    // about one of the projects).
    return {
      _finalized: true,
      _messageId: lastMessageId,
      sent_count: sent.length,
      failed_count: failed.length,
      sent,
      failed,
    };
  },

  // OFF-PLAN FLOW: capture EOI for a specific project after the lead has
  // confirmed Yes-register on ask_eoi_interest and answered the 4 EOI fields.
  // Pre-fills full_name + phone + budget_max from the lead row. Returns
  // the EOI id which the agent loop includes in the escalation summary
  // so the human agent can find it in the dashboard.
  capture_eoi: async (input, ctx) => {
    const { project_id, email, nationality, preferred_unit_type, preferred_floor_pref } = input as {
      project_id?: string;
      email?: string;
      nationality?: string;
      preferred_unit_type?: string;
      preferred_floor_pref?: string;
    };
    if (!project_id) return { error: "project_id_required" };
    if (!email) return { error: "email_required" };
    if (!nationality) return { error: "nationality_required" };
    if (!preferred_unit_type) return { error: "preferred_unit_type_required" };
    if (!preferred_floor_pref) return { error: "preferred_floor_pref_required" };

    // Verify project exists for this brokerage (defense-in-depth — the AI
    // should be using ids from get_matching_off_plan but we validate
    // anyway so a hallucinated id can't poison the DB).
    const projectRows = await ctx.db
      .select({ id: offPlanProjects.id, projectName: offPlanProjects.projectName })
      .from(offPlanProjects)
      .where(
        sql`${offPlanProjects.id} = ${project_id} AND ${offPlanProjects.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    if (!projectRows[0]) return { error: "project_not_found" };

    // Pre-fill from lead.
    const leadRows = await ctx.db
      .select({ name: leads.name, phone: leads.phone, budgetMax: leads.budgetMax })
      .from(leads)
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
      .limit(1);
    const lead = leadRows[0];

    const inserted = await ctx.db
      .insert(expressionsOfInterest)
      .values({
        brokerageId: ctx.agentContext.brokerageId,
        leadId: ctx.agentContext.leadId,
        conversationId: ctx.agentContext.conversationId,
        offPlanProjectId: project_id,
        status: "collected",
        fullName: lead?.name ?? null,
        phone: lead?.phone ?? null,
        email,
        nationality,
        preferredUnitType: preferred_unit_type,
        preferredFloorPref: preferred_floor_pref,
        budgetMax: lead?.budgetMax ?? null,
      })
      .returning({ id: expressionsOfInterest.id });

    const eoiId = inserted[0]?.id;
    if (!eoiId) return { error: "eoi_insert_failed" };

    return {
      eoi_id: eoiId,
      project_id,
      project_name: projectRows[0].projectName,
      lead_email: email,
      lead_nationality: nationality,
      preferred_unit_type,
      preferred_floor_pref,
    };
  },

  get_brokerage_info: async (_input, ctx) => {
    const rows = await ctx.db
      .select()
      .from(brokerages)
      .where(sql`${brokerages.id} = ${ctx.agentContext.brokerageId}`)
      .limit(1);
    const b = rows[0];
    if (!b) return { error: "brokerage_not_found" };
    return {
      name: b.name,
      rera_permit: b.reraPermit,
      business_hours: `${b.businessHoursStart}–${b.businessHoursEnd} ${b.timezone}`,
      consent_mode: b.consentMode,
      languages: b.defaultLanguage,
    };
  },

  get_agent_info: async (input, ctx) => {
    const { agent_id } = input as { agent_id: string };
    const rows = await ctx.db
      .select({
        id: agents.id,
        name: agents.name,
        languages: agents.languages,
        active: agents.active,
      })
      .from(agents)
      .where(
        sql`${agents.id} = ${agent_id} AND ${agents.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const a = rows[0];
    if (!a) return { error: "agent_not_found" };
    return a;
  },

  mark_qualified: async (input, ctx) => {
    const raw = input as Record<string, unknown>;
    // Sonnet occasionally sends "null" / "undefined" / "" instead of omitting
    // the field. Coerce to a real number-or-null so the SQL numeric column
    // doesn't choke. (Saw this in production 2026-05-10 with budget_min: "null".)
    const coerceNum = (v: unknown): number | null => {
      if (v === null || v === undefined) return null;
      if (typeof v === "number" && Number.isFinite(v)) return v;
      if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (s === "" || s === "null" || s === "undefined" || s === "n/a") return null;
        const n = Number(s.replace(/[, ]/g, ""));
        return Number.isFinite(n) ? n : null;
      }
      return null;
    };
    const budget_min = coerceNum(raw.budget_min);
    const budget_max = coerceNum(raw.budget_max);
    const area = String(raw.area ?? "").trim();
    const bedrooms = String(raw.bedrooms ?? "").trim();
    const timeline = String(raw.timeline ?? "").trim();
    const financing = String(raw.financing ?? "").trim();
    const intentRaw = String(raw.intent ?? "")
      .trim()
      .toLowerCase();
    const intent: "invest" | "live_in" | "flip" | "unspecified" | null =
      intentRaw === "invest" || intentRaw === "live_in" || intentRaw === "flip"
        ? intentRaw
        : intentRaw === "" || intentRaw === "null" || intentRaw === "undefined"
          ? null
          : "unspecified";

    if (budget_max == null) {
      return { error: "missing_required_field", reason: "budget_max is required" };
    }
    // G22 quality gate: budget_max >= 200000 AND timeline != 'just looking'
    if (budget_max < 200_000) {
      return {
        error: "below_quality_threshold",
        reason: "budget_max must be at least 200,000 AED to qualify",
      };
    }
    if (/just\s*looking/i.test(timeline)) {
      return {
        error: "below_quality_threshold",
        reason: "timeline 'just looking' does not qualify",
      };
    }
    await ctx.db
      .update(leads)
      .set({
        budgetMin: budget_min == null ? null : String(budget_min),
        budgetMax: String(budget_max),
        areaPreference: area,
        bedrooms,
        timeline,
        financing,
        qualificationStatus: "qualified",
        ...(intent !== null ? { intent } : {}),
      })
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`);
    return { qualified: true, lead_id: ctx.agentContext.leadId };
  },

  escalate_to_human: async (input, ctx) => {
    const { reason, summary } = input as { reason: string; summary: string };
    await ctx.db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE conversations
            SET current_handler = 'escalated', state = 'escalated', updated_at = now()
            WHERE id = ${ctx.agentContext.conversationId}::uuid`,
      );
      await tx.execute(
        sql`UPDATE leads SET escalated = true WHERE id = ${ctx.agentContext.leadId}::uuid`,
      );
    });

    const routing = await resolveBrokerageRouting(ctx.db, ctx.agentContext.brokerageId);

    // Pull lead profile + last 6 turns for the escalation card. The human
    // agent can scan the card and pick up the conversation without opening
    // anything else.
    const leadRows = await ctx.db
      .select({
        phone: leads.phone,
        name: leads.name,
        budgetMax: leads.budgetMax,
        area: leads.areaPreference,
        bedrooms: leads.bedrooms,
        timeline: leads.timeline,
        financing: leads.financing,
      })
      .from(leads)
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
      .limit(1);
    const lead = leadRows[0];

    const recentTurns = ctx.agentContext.recentMessages
      .slice(-6)
      .map((m) => {
        const who = m.direction === "inbound" ? "Lead" : m.direction === "outbound" ? "Bot" : "•";
        const text = m.bodyAnonymized ? "(deleted)" : m.body;
        return `*${who}:* ${text.length > 220 ? `${text.slice(0, 220)}…` : text}`;
      })
      .join("\n");

    const profile = lead
      ? [
          lead.area ? `Area: *${lead.area}*` : null,
          lead.bedrooms ? `Beds: *${lead.bedrooms}*` : null,
          lead.budgetMax ? `Budget: *AED ${Number(lead.budgetMax).toLocaleString()}*` : null,
          lead.timeline ? `Timeline: *${lead.timeline}*` : null,
          lead.financing ? `Financing: *${lead.financing}*` : null,
        ]
          .filter(Boolean)
          .join("  ·  ") || "_(no fields captured yet)_"
      : "";

    const dashOrigin = process.env.RAILWAY_PUBLIC_URL ?? "http://localhost:8080";
    const threadUrl = `${dashOrigin}/chat/${encodeURIComponent(lead?.phone ?? "")}`;

    if (routing) {
      await notifyLeadEscalation({
        db: ctx.db,
        routing,
        reason,
        text: `Escalation needed (${reason}): ${summary}`,
        blocks: [
          {
            type: "header",
            text: { type: "plain_text", text: "Lead needs a human" },
          },
          {
            type: "section",
            fields: [
              {
                type: "mrkdwn",
                text: `*Lead*\n${lead?.name ?? "Anonymous"}\n${lead?.phone ?? "(unknown)"}`,
              },
              { type: "mrkdwn", text: `*Reason*\n${reason}` },
            ],
          },
          { type: "section", text: { type: "mrkdwn", text: `*Profile so far*\n${profile}` } },
          { type: "section", text: { type: "mrkdwn", text: `*Why bot escalated*\n${summary}` } },
          { type: "divider" },
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*Last ${ctx.agentContext.recentMessages.slice(-6).length} turns*\n${recentTurns || "_(none)_"}`,
            },
          },
          {
            type: "actions",
            elements: [
              {
                type: "button",
                text: { type: "plain_text", text: "Open full thread" },
                url: threadUrl,
                action_id: `open_thread:${ctx.agentContext.conversationId}`,
              },
            ],
          },
        ],
      });
    }
    return {
      escalated: true,
      reason,
      summary,
      alert: routing ? "sent" : "skipped",
    };
  },

  escalate_to_mortgage_advisor: async (input, ctx) => {
    const { summary } = input as { summary?: string };
    if (!summary) return { error: "summary_required" };

    // Pull this brokerage's mortgage partner config + lead context.
    const brokRows = await ctx.db
      .select({
        mortgagePartnerName: brokerages.mortgagePartnerName,
        mortgagePartnerPhone: brokerages.mortgagePartnerPhone,
        mortgagePartnerIntro: brokerages.mortgagePartnerIntro,
      })
      .from(brokerages)
      .where(sql`${brokerages.id} = ${ctx.agentContext.brokerageId}`)
      .limit(1);
    const brok = brokRows[0];
    if (!brok?.mortgagePartnerName || !brok.mortgagePartnerPhone) {
      // Brokerage hasn't configured a partner. Bot should fall back to
      // escalate_to_human(reason='out_of_scope') per the tool's docstring.
      return { error: "no_mortgage_partner" };
    }

    const leadRows = await ctx.db
      .select({ name: leads.name, phone: leads.phone, budgetMax: leads.budgetMax })
      .from(leads)
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
      .limit(1);
    const lead = leadRows[0];

    // Audit-log the handoff. Same pattern as PII deletion / cap-hit:
    // event_type 'mortgage_handoff' (added in migration 0011 + Drizzle
    // enum). Metadata carries lead phone + budget + summary so the
    // broker can find the lead in the dashboard.
    try {
      await ctx.db.execute(
        sql`INSERT INTO audit_log
              (brokerage_id, event_type, actor, target_lead_id, target_conversation_id, metadata)
            VALUES (
              ${ctx.agentContext.brokerageId}::uuid,
              'mortgage_handoff',
              'system:agent',
              ${ctx.agentContext.leadId}::uuid,
              ${ctx.agentContext.conversationId}::uuid,
              jsonb_build_object(
                'lead_name', ${lead?.name ?? null},
                'lead_phone', ${lead?.phone ?? null},
                'budget_max', ${lead?.budgetMax ?? null},
                'summary', ${summary},
                'partner_name', ${brok.mortgagePartnerName},
                'partner_phone', ${brok.mortgagePartnerPhone}
              )
            )`,
      );
    } catch {
      // audit-log failure must not break the handoff path
    }

    // Notify the broker via the existing notifications.ts abstraction.
    // Reuses notifyOperationalAlert (text + URL → admin destination)
    // since this is a fire-and-forget signal that a lead is being routed
    // to a partner. The broker can then intro the lead manually.
    const routing = await resolveBrokerageRouting(ctx.db, ctx.agentContext.brokerageId);
    if (routing) {
      try {
        await notifyOperationalAlert({
          db: ctx.db,
          routing,
          destination: "admin",
          text: `Mortgage handoff\n\nLead: ${lead?.name ?? "Anonymous"} (${lead?.phone ?? "?"})\nReferred to: ${brok.mortgagePartnerName} (${brok.mortgagePartnerPhone})\n\n${summary}`,
        });
      } catch {
        // notification failure must not block the AI's reply to the lead
      }
    }

    return {
      handed_off: true,
      partner_name: brok.mortgagePartnerName,
      partner_phone: brok.mortgagePartnerPhone,
      partner_intro: brok.mortgagePartnerIntro ?? null,
    };
  },

  propose_viewing_slots: async (input, ctx) => {
    const { days_ahead } = (input ?? {}) as { days_ahead?: number };
    try {
      const result = await getFreeSlots({
        db: ctx.db,
        brokerageId: ctx.agentContext.brokerageId,
        daysAhead: days_ahead ?? 7,
        slotMinutes: 60,
        maxSlots: 3,
      });
      if (!result.connected) {
        return { connected: false, reason: result.reason };
      }
      return {
        connected: true,
        slots: result.slots.map((s) => ({
          start_iso: s.startIso,
          end_iso: s.endIso,
          label: s.label,
        })),
      };
    } catch (err) {
      return {
        connected: false,
        reason: "calendar_error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  request_viewing: async (input, ctx) => {
    const { listing_id, preferred_at_iso } = input as {
      listing_id: string;
      preferred_at_iso: string;
    };
    const scheduledAt = new Date(preferred_at_iso);
    if (Number.isNaN(scheduledAt.getTime())) {
      return { error: "invalid_iso_date" };
    }

    // Look up listing + agent_id.
    const listingRows = await ctx.db
      .select({
        id: listings.id,
        title: listings.title,
        area: listings.area,
        priceAed: listings.priceAed,
        transaction: listings.transaction,
        status: listings.status,
        agentId: listings.agentId,
      })
      .from(listings)
      .where(
        sql`${listings.id} = ${listing_id} AND ${listings.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const listing = listingRows[0];
    if (!listing) return { error: "listing_not_found" };
    if (listing.status !== "active")
      return { error: "listing_not_available", status: listing.status };

    // Look up brokerage business hours + slack channel ids.
    const brokRows = await ctx.db
      .select({
        timezone: brokerages.timezone,
        businessHoursStart: brokerages.businessHoursStart,
        businessHoursEnd: brokerages.businessHoursEnd,
        businessDays: brokerages.businessDays,
        slackLeadsChannelId: brokerages.slackLeadsChannelId,
        agentConfirmationTimeoutMinutesBusiness: brokerages.agentConfirmationTimeoutMinutesBusiness,
        agentConfirmationTimeoutMinutesAfterHours:
          brokerages.agentConfirmationTimeoutMinutesAfterHours,
      })
      .from(brokerages)
      .where(sql`${brokerages.id} = ${ctx.agentContext.brokerageId}`)
      .limit(1);
    const brok = brokRows[0];
    if (!brok) return { error: "brokerage_not_found" };

    const cfg: BusinessHoursConfig = {
      startHHMM: brok.businessHoursStart ?? "10:00",
      endHHMM: brok.businessHoursEnd ?? "20:00",
      daysOfWeek: brok.businessDays ?? [0, 1, 2, 3, 4, 6],
      timezone: brok.timezone ?? "Asia/Dubai",
    };

    if (!isWithinBusinessHours(scheduledAt, cfg)) {
      return {
        error: "outside_business_hours",
        next_slots: nextBusinessSlots(scheduledAt, cfg, 3),
        business_hours: `${cfg.startHHMM}–${cfg.endHHMM} ${cfg.timezone}`,
      };
    }

    // H3: agent fallback chain.
    let agentId: string | null = null;
    let agentRow: {
      id: string;
      name: string;
      phone: string | null;
      slackUserId: string | null;
    } | null = null;
    if (listing.agentId) {
      const candidate = await ctx.db
        .select({
          id: agents.id,
          name: agents.name,
          phone: agents.phone,
          slackUserId: agents.slackUserId,
          active: agents.active,
        })
        .from(agents)
        .where(sql`${agents.id} = ${listing.agentId}`)
        .limit(1);
      if (candidate[0]?.active) {
        agentId = candidate[0].id;
        agentRow = {
          id: candidate[0].id,
          name: candidate[0].name,
          phone: candidate[0].phone,
          slackUserId: candidate[0].slackUserId,
        };
      }
    }
    if (!agentId) {
      // Fall back to round-robin among active agents (H3).
      const rr = (await ctx.db.execute<{ find_round_robin_agent: string | null }>(
        sql`SELECT find_round_robin_agent(${ctx.agentContext.brokerageId}::uuid) AS find_round_robin_agent`,
      )) as unknown as Array<{ find_round_robin_agent: string | null }>;
      const rrAgentId = rr[0]?.find_round_robin_agent ?? null;
      if (rrAgentId) {
        const detail = await ctx.db
          .select({
            id: agents.id,
            name: agents.name,
            phone: agents.phone,
            slackUserId: agents.slackUserId,
          })
          .from(agents)
          .where(sql`${agents.id} = ${rrAgentId}`)
          .limit(1);
        if (detail[0]) {
          agentId = detail[0].id;
          agentRow = detail[0];
        }
      }
    }
    if (!agentId || !agentRow) {
      // No active agent — alert broker and return error.
      const routingForUrgent = await resolveBrokerageRouting(ctx.db, ctx.agentContext.brokerageId);
      if (routingForUrgent) {
        await notifyOperationalAlert({
          db: ctx.db,
          routing: routingForUrgent,
          destination: "leads",
          text: `URGENT: viewing requested but no active agent available for ${listing.title}.`,
        });
      }
      return { error: "no_active_agent" };
    }

    // Look up lead phone+name for the Slack DM.
    const leadRows = await ctx.db
      .select({ phone: leads.phone, name: leads.name })
      .from(leads)
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
      .limit(1);
    const lead = leadRows[0];
    if (!lead) return { error: "lead_not_found" };

    // Insert the viewing + confirmation row.
    const timeoutMinutes = brok.agentConfirmationTimeoutMinutesBusiness ?? 30;
    const timeoutAt = new Date(Date.now() + timeoutMinutes * 60 * 1000);

    const inserted = await ctx.db
      .insert(viewings)
      .values({
        leadId: ctx.agentContext.leadId,
        listingId: listing.id,
        agentId,
        brokerageId: ctx.agentContext.brokerageId,
        scheduledAt,
        status: "proposed",
      })
      .returning({ id: viewings.id });
    const viewingId = inserted[0]?.id;
    if (!viewingId) return { error: "viewing_insert_failed" };

    await ctx.db.insert(viewingConfirmations).values({
      viewingId,
      agentId,
      sentVia: "slack",
      timeoutAt,
    });

    // Notify the agent. If the channel is down or unconfigured, leave the
    // viewing row in proposed state — the viewing-timeout cron will catch it.
    const routingForViewing = await resolveBrokerageRouting(ctx.db, ctx.agentContext.brokerageId);
    let notifyResult: { delivered: number; skipped: number; error?: string } | null = null;
    if (routingForViewing) {
      try {
        const r = await notifyAgentViewingRequest({
          db: ctx.db,
          routing: routingForViewing,
          agent: {
            id: agentId,
            name: agentRow.name,
            phone: agentRow.phone ?? "",
            slackUserId: agentRow.slackUserId,
          },
          viewing: { id: viewingId, scheduledAt },
          listing: {
            title: listing.title,
            area: listing.area,
            priceAed: Number(listing.priceAed),
            transaction: listing.transaction as "sale" | "rent",
          },
          lead: { name: lead.name, phone: lead.phone },
          timezone: cfg.timezone,
        });
        notifyResult = { delivered: r.delivered.length, skipped: r.skipped.length };
      } catch (err) {
        notifyResult = {
          delivered: 0,
          skipped: 1,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    return {
      viewing_id: viewingId,
      agent_id: agentId,
      agent_name: agentRow.name,
      scheduled_at: scheduledAt.toISOString(),
      notification: notifyResult ?? { delivered: 0, skipped: 0 },
    };
  },

  cancel_viewing: async (input, ctx) => {
    const { viewing_id, reason } = input as { viewing_id: string; reason: string };

    const rows = await ctx.db
      .select({
        id: viewings.id,
        status: viewings.status,
        agentId: viewings.agentId,
        leadId: viewings.leadId,
        scheduledAt: viewings.scheduledAt,
      })
      .from(viewings)
      .where(
        sql`${viewings.id} = ${viewing_id} AND ${viewings.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const v = rows[0];
    if (!v) return { error: "viewing_not_found" };
    if (v.leadId !== ctx.agentContext.leadId) return { error: "viewing_not_yours" };
    if (v.status === "cancelled") return { error: "already_cancelled" };
    if (v.status === "completed") return { error: "already_completed" };

    await ctx.db
      .update(viewings)
      .set({
        status: "cancelled",
        cancelledBy: "lead",
        cancellationReason: reason,
      })
      .where(sql`${viewings.id} = ${viewing_id}`);

    // Notify the assigned agent if there was one.
    if (v.agentId) {
      const agentRows = await ctx.db
        .select({
          id: agents.id,
          name: agents.name,
          phone: agents.phone,
          slackUserId: agents.slackUserId,
        })
        .from(agents)
        .where(sql`${agents.id} = ${v.agentId}`)
        .limit(1);
      const a = agentRows[0];
      if (a) {
        const routingForCancel = await resolveBrokerageRouting(
          ctx.db,
          ctx.agentContext.brokerageId,
        );
        if (routingForCancel) {
          await notifyAgentViewingCancelled({
            db: ctx.db,
            routing: routingForCancel,
            agent: { id: a.id, phone: a.phone ?? "", slackUserId: a.slackUserId },
            text: `Lead cancelled the viewing on ${v.scheduledAt.toISOString()} — reason: ${reason}`,
          });
        }
      }
    }

    return { cancelled: true, viewing_id };
  },

  schedule_followup: async (input, ctx) => {
    const { delay_hours } = input as { delay_hours: 24 | 48 };
    if (delay_hours !== 24 && delay_hours !== 48) {
      return { error: "invalid_delay" };
    }
    const dueAt = new Date(Date.now() + delay_hours * 3600 * 1000);
    await ctx.db.insert(followUpQueue).values({
      conversationId: ctx.agentContext.conversationId,
      leadId: ctx.agentContext.leadId,
      dueAt,
      type: delay_hours === 24 ? "24h" : "48h",
    });
    return { scheduled: true, due_at: dueAt.toISOString() };
  },
};

// ──────────────────────────────────────────────────────────────────────
// Phase 5 picker tools (registered below). Each handler:
//   1. Sends the appropriate Twilio Content template (interactive UI) to
//      the lead via sendWhatsAppTwoPhase. The lead sees buttons or a
//      list picker with tappable items.
//   2. Returns { _finalized: true, _messageId } so the agent loop in
//      run.ts ends the turn — the picker IS the message; the AI does
//      not generate any additional text reply.
//   3. If the corresponding TWILIO_CONTENT_SID_* env var is unset, the
//      handler returns { error: "interactive_disabled" } and the AI is
//      expected to fall back to typing the question as free text.
// ──────────────────────────────────────────────────────────────────────

async function sendPickerTemplate(
  ctx: ToolHandlerContext,
  args: {
    contentSid: string | undefined;
    contentVariables?: Record<string, string>;
    bodySnapshot: string;
    /**
     * Buttons / list items the picker shows. Stored on the outbound
     * message row so the /chat dev UI can render clickable buttons
     * identical to what WhatsApp displays.
     */
    actions: Array<{ id: string; title: string; description?: string }>;
  },
): Promise<{ _finalized: true; _messageId: string } | { error: string }> {
  if (!args.contentSid) {
    return { error: "interactive_disabled" };
  }
  // Pull the lead's phone (we don't have it on AgentContext directly).
  const leadRow = await ctx.db
    .select({ phone: leads.phone })
    .from(leads)
    .where(sql`${leads.id} = ${ctx.agentContext.leadId}`)
    .limit(1);
  const phone = leadRow[0]?.phone;
  if (!phone) {
    return { error: "lead_phone_missing" };
  }
  const result = await sendWhatsAppTwoPhase(ctx.db, {
    conversationId: ctx.agentContext.conversationId,
    toPhone: phone,
    content: {
      kind: "interactive",
      contentSid: args.contentSid,
      contentVariables: args.contentVariables,
      bodySnapshot: args.bodySnapshot,
      actions: args.actions,
    },
  });
  return { _finalized: true, _messageId: result.messageId };
}

const PICKER_HANDLERS: Record<string, ToolHandler> = {
  ask_transaction_type: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_TRANSACTION_TYPE_PICKER,
      bodySnapshot: "Perfect. Let's narrow it down. What are you looking for?",
      actions: [
        { id: "buy_ready", title: "Buy a ready property" },
        { id: "rent", title: "Rent a place" },
        { id: "off_plan", title: "Off-plan project" },
      ],
    });
  },
  ask_intent: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_INTENT_PICKER,
      bodySnapshot: "And are you buying to live in, invest, or flip?",
      actions: [
        { id: "live_in", title: "Live in it" },
        { id: "invest", title: "Investment / yield" },
        { id: "flip", title: "Flip / short hold" },
      ],
    });
  },
  ask_bedrooms: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_BEDROOMS_PICKER_V2,
      bodySnapshot: "How many bedrooms are you looking for?",
      actions: [
        { id: "studio", title: "Studio", description: "0 bedrooms" },
        { id: "1br", title: "1 bedroom" },
        { id: "2br", title: "2 bedrooms" },
        { id: "3br", title: "3 bedrooms" },
        { id: "4br", title: "4 bedrooms" },
        { id: "5br_plus", title: "5+ bedrooms" },
        {
          id: "flexible_bedrooms",
          title: "Flexible / Multiple",
          description: "I'd consider a range",
        },
      ],
    });
  },
  ask_financing: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_FINANCING_PICKER,
      bodySnapshot: "How are you financing?",
      actions: [
        { id: "cash", title: "Cash" },
        { id: "mortgage", title: "Mortgage" },
        { id: "both", title: "Both / Unsure" },
      ],
    });
  },
  ask_budget_range: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_BUDGET_RANGE_PICKER,
      bodySnapshot: "What's your budget range?",
      actions: [
        { id: "under_1m", title: "Under AED 1M" },
        { id: "1_2m", title: "AED 1M-2M" },
        { id: "2_3m", title: "AED 2M-3M" },
        { id: "3_5m", title: "AED 3M-5M" },
        { id: "5_10m", title: "AED 5M-10M" },
        { id: "10m_plus", title: "AED 10M+" },
      ],
    });
  },
  ask_timeline: async (_input, ctx) => {
    const env = getEnv();
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_TIMELINE_PICKER,
      bodySnapshot: "When are you looking to move?",
      actions: [
        { id: "within_month", title: "Within a month" },
        { id: "one_to_three", title: "1-3 months" },
        { id: "just_looking", title: "Just exploring" },
      ],
    });
  },
  confirm_viewing: async (input, ctx) => {
    const env = getEnv();
    const { listing_name } = input as { listing_name?: string };
    const display = (listing_name ?? "this property").slice(0, 60);
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_VIEWING_CONFIRM,
      contentVariables: { "1": display },
      bodySnapshot: `Want me to set up a viewing for ${display}?`,
      actions: [
        { id: "yes_viewing", title: "Yes, book it" },
        { id: "more_listings", title: "Show me others" },
        { id: "talk_human", title: "Talk to an agent" },
      ],
    });
  },
  // OFF-PLAN FLOW: after send_brochures, ask the lead if they want to register
  // an EOI for a SPECIFIC project. Three buttons; selection_ids drive the
  // next agent turn (eoi_yes → 4 questions + capture_eoi; eoi_more → re-prompt;
  // eoi_no → escalate without EOI).
  ask_eoi_interest: async (input, ctx) => {
    const env = getEnv();
    const { project_name } = input as { project_name?: string };
    const display = (project_name ?? "this project").slice(0, 60);
    return sendPickerTemplate(ctx, {
      contentSid: env.TWILIO_CONTENT_SID_EOI_INTEREST,
      contentVariables: { "1": display },
      bodySnapshot: `Want to register your interest in *${display}* with the developer? It locks the unit to you when this launches.`,
      actions: [
        { id: "eoi_yes", title: "Yes, register" },
        { id: "eoi_more", title: "Tell me more" },
        { id: "eoi_no", title: "Not right now" },
      ],
    });
  },

  // ────────────────────────────────────────────────────────────────────
  // Two-step viewing slot picker (Phase 4):
  //
  //   1. ask_viewing_date()             → date list (next 7 days with availability)
  //   2. lead taps a date               → buttonPayload = ISO date (e.g. 2026-05-13)
  //   3. ask_viewing_time({ date_iso }) → time list for that date
  //   4. lead taps a time               → buttonPayload = ISO datetime
  //   5. AI calls request_viewing(listing_id, preferred_at_iso)
  //
  // Each tool calls Google Calendar via getFreeSlots, groups/filters
  // accordingly, picks the matching N-item template, and sends it. The
  // lead's tap reply arrives as a normal inbound with the title in body
  // and the structured ID in interactive.listId — the agent loop in
  // run.ts injects "(selection_id: <listId>)" into the body so the AI
  // can read it directly for the follow-up tool call.
  // ────────────────────────────────────────────────────────────────────

  ask_viewing_date: async (_input, ctx) => {
    const env = getEnv();
    // Pull 50 slots over the next 14 days so we have enough granularity
    // to group by date and find 7 unique days with availability.
    const result = await getFreeSlots({
      db: ctx.db,
      brokerageId: ctx.agentContext.brokerageId,
      daysAhead: 14,
      slotMinutes: 60,
      maxSlots: 50,
    });
    if (!result.connected) {
      return { connected: false, reason: result.reason };
    }
    if (result.slots.length === 0) {
      return { connected: true, slots_available: 0 };
    }

    const timezone = ctx.agentContext.brokerageInfo?.timezone ?? "Asia/Dubai";
    const datesMap = new Map<string, { label: string; count: number }>();
    for (const slot of result.slots) {
      const local = new Date(slot.startIso);
      const dateKey = local.toLocaleDateString("en-CA", { timeZone: timezone });
      const label = local.toLocaleDateString("en-GB", {
        timeZone: timezone,
        weekday: "short",
        day: "numeric",
        month: "short",
      });
      const existing = datesMap.get(dateKey);
      if (existing) existing.count += 1;
      else datesMap.set(dateKey, { label, count: 1 });
    }
    const dates = Array.from(datesMap.entries()).slice(0, 7);

    const sid = pickDateOrTimeSid(env, "date", dates.length);
    if (!sid) return { error: "interactive_disabled" };

    const variables: Record<string, string> = {};
    const actions: Array<{ id: string; title: string; description?: string }> = [];
    for (let i = 0; i < dates.length; i++) {
      // biome-ignore lint/style/noNonNullAssertion: i is bounded by dates.length
      const [iso, info] = dates[i]!;
      const title = info.label.slice(0, 24);
      const desc = `${info.count} slot${info.count === 1 ? "" : "s"}`.slice(0, 72);
      variables[`${i + 1}id`] = iso;
      variables[`${i + 1}title`] = title;
      variables[`${i + 1}desc`] = desc;
      actions.push({ id: iso, title, description: desc });
    }
    const snapshot = `Which date works for the viewing? Available: ${dates.map(([, info]) => info.label).join(", ")}`;

    return sendPickerTemplate(ctx, {
      contentSid: sid,
      contentVariables: variables,
      bodySnapshot: snapshot,
      actions,
    });
  },

  ask_viewing_time: async (input, ctx) => {
    const env = getEnv();
    const { date_iso } = input as { date_iso?: string };
    if (!date_iso || !/^\d{4}-\d{2}-\d{2}$/.test(date_iso)) {
      return { error: "invalid_date_iso", got: date_iso };
    }

    // Pull slots within a 2-day window to be safe (timezone edge cases).
    const result = await getFreeSlots({
      db: ctx.db,
      brokerageId: ctx.agentContext.brokerageId,
      fromDate: new Date(`${date_iso}T00:00:00Z`),
      daysAhead: 2,
      slotMinutes: 60,
      maxSlots: 50,
    });
    if (!result.connected) {
      return { connected: false, reason: result.reason };
    }

    const timezone = ctx.agentContext.brokerageInfo?.timezone ?? "Asia/Dubai";
    const times = result.slots
      .filter((s) => {
        const local = new Date(s.startIso);
        const dateKey = local.toLocaleDateString("en-CA", { timeZone: timezone });
        return dateKey === date_iso;
      })
      .slice(0, 7);
    if (times.length === 0) {
      return { connected: true, slots_available: 0, date: date_iso };
    }

    const dateLabel = new Date(`${date_iso}T12:00:00Z`).toLocaleDateString("en-GB", {
      timeZone: timezone,
      weekday: "short",
      day: "numeric",
      month: "short",
    });

    const sid = pickDateOrTimeSid(env, "time", times.length);
    if (!sid) return { error: "interactive_disabled" };

    const variables: Record<string, string> = { date_label: dateLabel.slice(0, 50) };
    const actions: Array<{ id: string; title: string; description?: string }> = [];
    for (let i = 0; i < times.length; i++) {
      // biome-ignore lint/style/noNonNullAssertion: i is bounded by times.length
      const slot = times[i]!;
      const timeLabel = new Date(slot.startIso)
        .toLocaleTimeString("en-GB", {
          timeZone: timezone,
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        })
        .slice(0, 24);
      variables[`${i + 1}id`] = slot.startIso;
      variables[`${i + 1}title`] = timeLabel;
      variables[`${i + 1}desc`] = "60 min";
      actions.push({ id: slot.startIso, title: timeLabel, description: "60 min" });
    }
    const snapshot = `Which time works on ${dateLabel}? Available: ${times
      .map((s) =>
        new Date(s.startIso).toLocaleTimeString("en-GB", {
          timeZone: timezone,
          hour: "numeric",
          minute: "2-digit",
          hour12: true,
        }),
      )
      .join(", ")}`;

    return sendPickerTemplate(ctx, {
      contentSid: sid,
      contentVariables: variables,
      bodySnapshot: snapshot,
      actions,
    });
  },
};

/**
 * Returns the right Twilio Content SID for an N-item date or time
 * picker, where N is between 1 and 7. Returns undefined if N is out of
 * range or the env var is unset.
 */
function pickDateOrTimeSid(
  env: ReturnType<typeof getEnv>,
  kind: "date" | "time",
  count: number,
): string | undefined {
  if (count < 1 || count > 7) return undefined;
  const map: Record<string, string | undefined> = {
    date_1: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_1,
    date_2: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_2,
    date_3: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_3,
    date_4: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_4,
    date_5: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_5,
    date_6: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_6,
    date_7: env.TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_7,
    time_1: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_1,
    time_2: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_2,
    time_3: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_3,
    time_4: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_4,
    time_5: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_5,
    time_6: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_6,
    time_7: env.TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_7,
  };
  return map[`${kind}_${count}`];
}

// Merge picker handlers into the main TOOL_HANDLERS map.
Object.assign(TOOL_HANDLERS, PICKER_HANDLERS);

export async function dispatchTool(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolHandlerContext,
): Promise<unknown> {
  const handler = TOOL_HANDLERS[toolName];
  if (!handler) return { error: "unknown_tool", tool: toolName };
  try {
    return await handler(input, ctx);
  } catch (err) {
    return {
      error: "tool_failed",
      tool: toolName,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
