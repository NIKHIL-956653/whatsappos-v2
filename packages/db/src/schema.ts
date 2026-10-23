/**
 * Drizzle schema for whatsappOS V2 (Thretrix), originally transcribed from
 * product-design.md §3 (lines 731-1092). Engineering review fixes H1-H5
 * are baked in:
 *
 *   H1  brokerages.daily_anthropic_spend_cap_usd
 *   H2  brokerages.per_conversation_hourly_cost_cap_usd
 *       cost_tracking.conversation_id + hour for per-conv aggregation
 *   H3  agents.active (round-robin filter)
 *   H4  messages.status enum + partial index for recovery cron
 *   H5  messages.body_anonymized + audit_log table
 */

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

// ============ TENANCY & CONFIG ============

export const brokerages = pgTable(
  "brokerages",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    twilioPhoneNumber: text("twilio_phone_number").notNull(),
    twilioSubaccountSid: text("twilio_subaccount_sid"),
    reraPermit: text("rera_permit"),
    businessHoursStart: time("business_hours_start").default("10:00"),
    businessHoursEnd: time("business_hours_end").default("20:00"),
    businessDays: integer("business_days").array().default(sql`'{0,1,2,3,4,6}'`),
    timezone: text("timezone").default("Asia/Dubai"),
    defaultLanguage: text("default_language", { enum: ["en", "ar", "hi"] }).default("en"),
    consentMode: text("consent_mode", { enum: ["always", "after_hours", "off"] }).default("always"),
    slackWorkspaceId: text("slack_workspace_id"),
    slackLeadsChannelId: text("slack_leads_channel_id"),
    slackAdminChannelId: text("slack_admin_channel_id"),
    brokerPhone: text("broker_phone"),
    brokerSlackUserId: text("broker_slack_user_id"),
    reraDisclosureRequired: boolean("rera_disclosure_required").default(true),
    /** Phase 3 rollout flag: 'guard' (literal digits, post-checked) | 'placeholders'. */
    groundingMode: text("grounding_mode").notNull().default("guard"),
    aiPaused: boolean("ai_paused").default(false),
    aiPausedReason: text("ai_paused_reason"),
    aiPausedAt: timestamp("ai_paused_at", { withTimezone: true }),
    agentConfirmationTimeoutMinutesBusiness: integer(
      "agent_confirmation_timeout_minutes_business",
    ).default(30),
    agentConfirmationTimeoutMinutesAfterHours: integer(
      "agent_confirmation_timeout_minutes_after_hours",
    ).default(240),
    costAlertThresholdMultiplier: numeric("cost_alert_threshold_multiplier").default("3.0"),
    // H1: hard daily cap, checked before every Anthropic call.
    dailyAnthropicSpendCapUsd: numeric("daily_anthropic_spend_cap_usd").default("10.00"),
    // H2: per-conversation hourly ceiling, checked before every agent loop.
    perConversationHourlyCostCapUsd: numeric("per_conversation_hourly_cost_cap_usd").default(
      "1.00",
    ),
    // Google Calendar OAuth — used for real availability slot lookup.
    // The calendar id is set by us per brokerage. The refresh token is set
    // by the OAuth callback when the admin authorizes; null = not connected.
    googleCalendarId: text("google_calendar_id"),
    googleOauthRefreshToken: text("google_oauth_refresh_token"),
    googleOauthConnectedAt: timestamp("google_oauth_connected_at", { withTimezone: true }),
    // Portal email-bridge — per-brokerage inbound slug used to receive
    // forwarded Bayut/PF/Dubizzle lead emails at
    // `leads-<slug>@<PORTAL_INBOUND_DOMAIN>`. Null = not yet provisioned.
    // When a portal email arrives, we create a lead + (if portalAutoMessage)
    // fire the WhatsApp intro template within ~30s.
    portalInboundSlug: text("portal_inbound_slug"),
    portalAutoMessage: boolean("portal_auto_message").default(true),
    // Mortgage advisor handoff (SHOULD broker-fit gap). 40-50% of Dubai
    // buyers finance; this is the broker's referral-fee revenue stream
    // for them. All three nullable — brokerages without a partner just
    // don't get the bot offering the handoff.
    mortgagePartnerName: text("mortgage_partner_name"),
    mortgagePartnerPhone: text("mortgage_partner_phone"),
    mortgagePartnerIntro: text("mortgage_partner_intro"),
    // Per-brokerage notification channel. Front door for the Slack →
    // WhatsApp transition (locked decision #8, 2026-05-15). Existing
    // brokerages stay on 'slack' to preserve current behavior; new
    // brokerages onboarded after migration 0005 default to 'whatsapp'.
    notificationChannel: text("notification_channel", {
      enum: ["slack", "whatsapp", "both", "none"],
    }).default("whatsapp"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    check("brokerages_default_language_check", sql`${t.defaultLanguage} IN ('en','ar','hi')`),
    check("brokerages_consent_mode_check", sql`${t.consentMode} IN ('always','after_hours','off')`),
    check(
      "brokerages_notification_channel_check",
      sql`${t.notificationChannel} IN ('slack','whatsapp','both','none')`,
    ),
    check(
      "brokerages_portal_inbound_slug_format_check",
      sql`${t.portalInboundSlug} IS NULL OR ${t.portalInboundSlug} ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'`,
    ),
    uniqueIndex("brokerages_portal_inbound_slug_uniq")
      .on(t.portalInboundSlug)
      .where(sql`${t.portalInboundSlug} IS NOT NULL`),
  ],
);

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  brokerageId: uuid("brokerage_id")
    .notNull()
    .references(() => brokerages.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  email: text("email"),
  slackUserId: text("slack_user_id"),
  notificationChannel: text("notification_channel", {
    enum: ["slack", "whatsapp", "both"],
  }).default("slack"),
  confirmationTimeoutMinutes: integer("confirmation_timeout_minutes"),
  languages: text("languages").array().default(sql`'{en}'`),
  // H3: round-robin only picks active agents.
  active: boolean("active").default(true),
  inactiveReason: text("inactive_reason"),
  inactiveSince: timestamp("inactive_since", { withTimezone: true }),
  // Phase 1 auth: nullable FK to auth.users(id). Populated in Phase 2 when
  // existing agent rows are linked to login accounts. References auth.users
  // by uuid only — Drizzle doesn't model Supabase's auth schema, hence no
  // .references() chain here.
  userId: uuid("user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
});

// Phase 1 auth: maps Supabase auth.users -> brokerages with a role.
// A user can belong to multiple brokerages; one role per (user, brokerage).
export const brokerageMembers = pgTable(
  "brokerage_members",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull(),
    role: text("role", { enum: ["admin", "agent", "observer"] })
      .notNull()
      .default("agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`).notNull(),
  },
  (t) => ({
    userBrokerageUnique: uniqueIndex("brokerage_members_user_brokerage_uniq").on(
      t.userId,
      t.brokerageId,
    ),
    userIdx: index("brokerage_members_user_id_idx").on(t.userId),
    brokerageIdx: index("brokerage_members_brokerage_id_idx").on(t.brokerageId),
  }),
);

export const agentAvailability = pgTable(
  "agent_availability",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    availableFrom: timestamp("available_from", { withTimezone: true }).notNull(),
    availableTo: timestamp("available_to", { withTimezone: true }).notNull(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [index("agent_availability_lookup_idx").on(t.agentId, t.availableFrom, t.availableTo)],
);

// ============ MESSAGE TEMPLATES ============

export const messageTemplates = pgTable(
  "message_templates",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    templateKey: text("template_key").notNull(),
    language: text("language", { enum: ["en", "ar", "hi", "multi"] }).notNull(),
    body: text("body").notNull(),
    variables: text("variables").array(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    uniqueIndex("message_templates_key_lang_uniq").on(t.brokerageId, t.templateKey, t.language),
    check("message_templates_language_check", sql`${t.language} IN ('en','ar','hi','multi')`),
  ],
);

// ============ LISTINGS ============

export const listings = pgTable(
  "listings",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    refNo: text("ref_no"),
    title: text("title").notNull(),
    area: text("area").notNull(),
    building: text("building"),
    bedrooms: text("bedrooms").notNull(),
    bathrooms: numeric("bathrooms"),
    sqft: integer("sqft"),
    priceAed: numeric("price_aed").notNull(),
    transaction: text("transaction", { enum: ["sale", "rent"] }).notNull(),
    rentPeriod: text("rent_period"),
    status: text("status", {
      enum: ["active", "reserved", "sold", "off_market"],
    }).default("active"),
    statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).default(sql`now()`),
    listingUrl: text("listing_url"),
    imageUrls: text("image_urls").array(),
    floorPlanUrl: text("floor_plan_url"),
    brochureUrl: text("brochure_url"),
    videoUrl: text("video_url"),
    virtualTourUrl: text("virtual_tour_url"),
    agentId: uuid("agent_id").references(() => agents.id),
    description: text("description"),
    amenities: jsonb("amenities"),
    parkingSpaces: integer("parking_spaces"),
    furnished: boolean("furnished"),
    petPolicy: text("pet_policy"),
    schoolDistrictInfo: text("school_district_info"),
    // RERA Trakheesi permit number — Dubai DLD requires this on every
    // property advertisement (incl. WhatsApp marketing). Nullable for
    // graceful degradation: bot still describes listings without it but
    // admin sees a warning in the listings grid.
    trakheesiPermit: text("trakheesi_permit"),
    embedding: vector("embedding", { dimensions: 1536 }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    index("listings_search_idx").on(t.brokerageId, t.status, t.area, t.bedrooms, t.priceAed),
    // ivfflat index for embedding cosine similarity is created in a follow-up
    // raw-SQL migration because Drizzle does not yet support the USING clause
    // for vector index methods.
    check("listings_transaction_check", sql`${t.transaction} IN ('sale','rent')`),
    check("listings_status_check", sql`${t.status} IN ('active','reserved','sold','off_market')`),
  ],
);

export const listingStatusChanges = pgTable("listing_status_changes", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  listingId: uuid("listing_id")
    .notNull()
    .references(() => listings.id, { onDelete: "cascade" }),
  brokerageId: uuid("brokerage_id")
    .notNull()
    .references(() => brokerages.id, { onDelete: "cascade" }),
  oldStatus: text("old_status").notNull(),
  newStatus: text("new_status").notNull(),
  changedAt: timestamp("changed_at", { withTimezone: true }).default(sql`now()`),
  affectedConversationsCount: integer("affected_conversations_count").default(0),
  notificationsSent: boolean("notifications_sent").default(false),
});

// ============ LEADS & CONVERSATIONS ============

export const leads = pgTable(
  "leads",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    phone: text("phone").notNull(),
    name: text("name"),
    source: text("source"),
    preferredLanguage: text("preferred_language", { enum: ["en", "ar", "hi"] }).default("en"),
    budgetMin: numeric("budget_min"),
    budgetMax: numeric("budget_max"),
    areaPreference: text("area_preference"),
    bedrooms: text("bedrooms"),
    timeline: text("timeline"),
    financing: text("financing"),
    // Investor vs end-user qualification branch. Captured by the
    // ask_intent picker early in BUY-READY qualification (skipped for
    // rent + off-plan). Drives branched downstream prompts: investors
    // want ROI/yield/payback questions; end-users want lifestyle.
    intent: text("intent", { enum: ["invest", "live_in", "flip", "unspecified"] }),
    qualificationStatus: text("qualification_status", {
      enum: [
        "new",
        "qualifying",
        "qualified",
        "disqualified",
        "viewing_requested",
        "booked",
        "won",
        "lost",
      ],
    }).default("new"),
    assignedAgentId: uuid("assigned_agent_id").references(() => agents.id),
    escalated: boolean("escalated").default(false),
    optedOut: boolean("opted_out").default(false),
    // H5: marker that PII has been anonymized; aggregate analytics still valid.
    piiDeletedAt: timestamp("pii_deleted_at", { withTimezone: true }),
    // Lifetime no-show count. Incremented when an agent flips a viewing
    // to status='no_show' from the dashboard (UX deferred). Bot can use
    // this in future to deprioritize repeat no-shows.
    noShowCount: integer("no_show_count").default(0),
    firstContactAt: timestamp("first_contact_at", { withTimezone: true }).default(sql`now()`),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).default(sql`now()`),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    uniqueIndex("leads_brokerage_phone_uniq").on(t.brokerageId, t.phone),
    index("leads_qualification_idx").on(
      t.brokerageId,
      t.qualificationStatus,
      sql`${t.lastMessageAt} DESC`,
    ),
    check("leads_preferred_language_check", sql`${t.preferredLanguage} IN ('en','ar','hi')`),
    check(
      "leads_intent_check",
      sql`${t.intent} IS NULL OR ${t.intent} IN ('invest','live_in','flip','unspecified')`,
    ),
    check(
      "leads_qualification_status_check",
      sql`${t.qualificationStatus} IN ('new','qualifying','qualified','disqualified','viewing_requested','booked','won','lost')`,
    ),
  ],
);

export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    state: text("state", {
      enum: ["active", "dormant", "escalated", "closed", "spam"],
    }).default("active"),
    currentStep: text("current_step", {
      enum: [
        "awaiting_consent",
        "greeting",
        "qualifying",
        "matching",
        "viewing_requested",
        "viewing_confirmed",
        "post_booking",
        "re_engage",
        "dormant",
        "awaiting_human",
        "ai_pending_recovery",
      ],
    }).default("awaiting_consent"),
    currentHandler: text("current_handler", {
      enum: ["none", "ai", "human", "escalated"],
    }).default("none"),
    consentChoice: text("consent_choice", {
      enum: ["pending", "ai", "ai_implicit", "human", "none"],
    }),
    consentGivenAt: timestamp("consent_given_at", { withTimezone: true }),
    contextSummary: text("context_summary"),
    /** sent_at of the last message the summary covers (Phase 5, F6). */
    contextSummaryThrough: timestamp("context_summary_through", { withTimezone: true }),
    contextSummaryUpdatedAt: timestamp("context_summary_updated_at", { withTimezone: true }),
    inboundDebounceUntil: timestamp("inbound_debounce_until", { withTimezone: true }),
    aiOutageStartedAt: timestamp("ai_outage_started_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    index("conversations_by_lead_idx").on(t.leadId, t.state),
    index("conversations_by_step_idx").on(t.brokerageId, t.state, t.currentStep),
    check(
      "conversations_state_check",
      sql`${t.state} IN ('active','dormant','escalated','closed','spam')`,
    ),
    check(
      "conversations_current_step_check",
      sql`${t.currentStep} IN ('awaiting_consent','greeting','qualifying','matching','viewing_requested','viewing_confirmed','post_booking','re_engage','dormant','awaiting_human','ai_pending_recovery')`,
    ),
    check(
      "conversations_current_handler_check",
      sql`${t.currentHandler} IN ('none','ai','human','escalated')`,
    ),
    check(
      "conversations_consent_choice_check",
      sql`${t.consentChoice} IS NULL OR ${t.consentChoice} IN ('pending','ai','ai_implicit','human','none')`,
    ),
  ],
);

// Tier 2 schema (added now, used in pilot 2+).
export const conversationListings = pgTable(
  "conversation_listings",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    listingId: uuid("listing_id")
      .notNull()
      .references(() => listings.id, { onDelete: "cascade" }),
    interestScore: numeric("interest_score").default("1.0"),
    lastMentionedAt: timestamp("last_mentioned_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.listingId] })],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    direction: text("direction", { enum: ["inbound", "outbound", "system"] }).notNull(),
    body: text("body").notNull(),
    // H5: when true, body has been anonymized via delete_lead_pii RPC.
    bodyAnonymized: boolean("body_anonymized").default(false),
    languageDetected: text("language_detected"),
    codeSwitched: boolean("code_switched").default(false),
    mediaUrls: text("media_urls").array(),
    mediaTypes: text("media_types").array(),
    // Outbound media sends (brochure PDFs etc.) store the filename here so
    // the /chat UI can render a labeled link. Twilio itself derives the
    // displayed filename from the Content-Disposition of mediaUrl, so this
    // column is for our UI only — not pushed to Twilio.
    mediaFilename: text("media_filename"),
    voiceTranscript: text("voice_transcript"),
    imageDescription: text("image_description"),
    twilioSid: text("twilio_sid").unique(),
    agentActionJson: jsonb("agent_action_json"),
    /** Per-message translation cache for the operator view: {"en": "...", "ar": "..."} (migration 0020). */
    translations: jsonb("translations"),
    groundedListingIds: uuid("grounded_listing_ids").array(),
    hallucinationCheckResult: text("hallucination_check_result"),
    genericCheckResult: text("generic_check_result"),
    responseLatencySeconds: integer("response_latency_seconds"),
    wasBatched: boolean("was_batched").default(false),
    batchSize: integer("batch_size"),
    // H4: 'pending' is set during the two-phase send before Twilio confirms.
    status: text("status", { enum: ["pending", "sent", "failed", "anonymized"] }).default("sent"),
    // /chat parity with WhatsApp interactive Content templates. Set on
    // outbound rows when the bot sends a picker (quick-reply or list).
    // Each action is { id, title, description? }. The /chat UI reads
    // this to render clickable buttons; clicks dispatch through the
    // agent loop exactly like a Twilio button tap (buttonPayload).
    interactiveActions:
      jsonb("interactive_actions").$type<
        Array<{ id: string; title: string; description?: string }>
      >(),
    sentAt: timestamp("sent_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    index("messages_conv_sent_idx").on(t.conversationId, t.sentAt),
    index("messages_grounded_listings_gin_idx")
      .using("gin", t.groundedListingIds)
      .with({ fastupdate: "true" }),
    // H4: partial index for the recovery cron, which scans pending rows >60s old.
    index("messages_pending_idx")
      .on(t.status, t.sentAt)
      .where(sql`${t.status} = 'pending'`),
    check("messages_direction_check", sql`${t.direction} IN ('inbound','outbound','system')`),
    check("messages_status_check", sql`${t.status} IN ('pending','sent','failed','anonymized')`),
  ],
);

// ============ OFF-PLAN PROJECTS ============

/**
 * Off-plan / pre-launch project inventory. Distinct from `listings`,
 * which holds ready-to-handover units. Off-plan leads go through a
 * separate qualification flow (area + budget + completion window —
 * no "when can you move in?" since handover is months/years out) and
 * the bot sends developer brochure PDFs via Twilio media messages.
 *
 * brochure_url must be a publicly accessible HTTPS URL returning the
 * PDF directly (no auth). Supabase Storage / developer sites both work.
 */
export const offPlanProjects = pgTable(
  "off_plan_projects",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    projectName: text("project_name").notNull(),
    developer: text("developer").notNull(),
    area: text("area").notNull(),
    community: text("community"),
    startingPriceAed: numeric("starting_price_aed"),
    bedroomOptions: text("bedroom_options"),
    expectedCompletion: date("expected_completion"),
    paymentPlanSummary: text("payment_plan_summary"),
    brochureUrl: text("brochure_url"),
    brochureFilename: text("brochure_filename"),
    status: text("status", {
      enum: ["active", "launching_soon", "sold_out", "paused"],
    })
      .notNull()
      .default("active"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [
    index("off_plan_projects_brokerage_idx").on(t.brokerageId),
    index("off_plan_projects_area_idx").on(t.brokerageId, t.area, t.status),
    index("off_plan_projects_budget_idx").on(t.brokerageId, t.startingPriceAed, t.status),
    check(
      "off_plan_projects_status_check",
      sql`${t.status} IN ('active','launching_soon','sold_out','paused')`,
    ),
  ],
);

// Expressions of Interest (EOI) for off-plan projects. Captured by the WA
// bot's off-plan flow after send_brochures + ask_eoi_interest. The bot
// collects 4 fields (email, nationality, preferred_unit_type, preferred_
// floor_pref); the human agent collects Emirates ID / passport / deposit
// at the viewing. The brokerage's RERA permit (auto-pulled from
// brokerages.rera_permit) goes on the developer-facing EOI export, which
// is what locks the broker's commission attribution.
//
// See ARCHITECTURE.md § EOI capture.
export const expressionsOfInterest = pgTable(
  "expressions_of_interest",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    offPlanProjectId: uuid("off_plan_project_id")
      .notNull()
      .references(() => offPlanProjects.id, { onDelete: "restrict" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    status: text("status", {
      enum: ["collected", "submitted", "confirmed", "rejected", "withdrawn"],
    })
      .notNull()
      .default("collected"),
    fullName: text("full_name"),
    phone: text("phone"),
    email: text("email"),
    nationality: text("nationality"),
    preferredUnitType: text("preferred_unit_type"),
    preferredFloorPref: text("preferred_floor_pref"),
    budgetMax: numeric("budget_max"),
    emiratesIdCollected: boolean("emirates_id_collected").default(false),
    passportCollected: boolean("passport_collected").default(false),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    developerResponseAt: timestamp("developer_response_at", { withTimezone: true }),
  },
  (t) => [
    index("expressions_of_interest_brokerage_status_idx").on(
      t.brokerageId,
      t.status,
      sql`${t.createdAt} DESC`,
    ),
    index("expressions_of_interest_lead_idx").on(t.leadId),
    index("expressions_of_interest_project_idx").on(t.offPlanProjectId, t.status),
    check(
      "expressions_of_interest_status_check",
      sql`${t.status} IN ('collected','submitted','confirmed','rejected','withdrawn')`,
    ),
  ],
);

// ============ VIEWINGS ============

export const viewings = pgTable(
  "viewings",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    listingId: uuid("listing_id")
      .notNull()
      .references(() => listings.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    status: text("status", {
      enum: [
        "proposed",
        "confirmed",
        "rejected",
        "rescheduled",
        "completed",
        "no_show",
        "cancelled",
      ],
    }).default("proposed"),
    statusProposedAt: timestamp("status_proposed_at", { withTimezone: true }).default(sql`now()`),
    agentResponseAt: timestamp("agent_response_at", { withTimezone: true }),
    agentResponse: text("agent_response"),
    suggestedAlternateAt: timestamp("suggested_alternate_at", { withTimezone: true }),
    leadNotifiedAt: timestamp("lead_notified_at", { withTimezone: true }),
    cancelledBy: text("cancelled_by", {
      enum: ["lead", "agent", "system", "listing_status"],
    }),
    cancellationReason: text("cancellation_reason"),
    notes: text("notes"),
    // Reconfirmation cron timestamps. Set when each reminder fires;
    // null = not yet sent. Cron filters confirmed viewings whose
    // scheduled_at is in the appropriate window AND timestamp is null.
    reminder24hSentAt: timestamp("reminder_24h_sent_at", { withTimezone: true }),
    reminder2hSentAt: timestamp("reminder_2h_sent_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    check(
      "viewings_status_check",
      sql`${t.status} IN ('proposed','confirmed','rejected','rescheduled','completed','no_show','cancelled')`,
    ),
    index("viewings_reminder_24h_pending_idx")
      .on(t.scheduledAt)
      .where(sql`${t.status} = 'confirmed' AND ${t.reminder24hSentAt} IS NULL`),
    index("viewings_reminder_2h_pending_idx")
      .on(t.scheduledAt)
      .where(sql`${t.status} = 'confirmed' AND ${t.reminder2hSentAt} IS NULL`),
    check(
      "viewings_cancelled_by_check",
      sql`${t.cancelledBy} IS NULL OR ${t.cancelledBy} IN ('lead','agent','system','listing_status')`,
    ),
  ],
);

export const viewingConfirmations = pgTable(
  "viewing_confirmations",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    viewingId: uuid("viewing_id")
      .notNull()
      .references(() => viewings.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agents.id),
    sentVia: text("sent_via", { enum: ["slack", "whatsapp", "both"] }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).default(sql`now()`),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
    response: text("response"),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    escalatedTo: text("escalated_to"),
    timeoutAt: timestamp("timeout_at", { withTimezone: true }).notNull(),
    // Provider message id (Twilio MessageSid for WA, Slack ts for Slack).
    // Day 3 of Slack→WA: agent-actions.ts uses this to map agent's
    // button-tap → viewing_id via OriginalRepliedMessageSid lookup.
    providerMessageId: text("provider_message_id"),
  },
  (t) => [
    // Partial index used by viewing-timeout cron to find pending confirmations.
    index("viewing_confirmations_timeout_idx")
      .on(t.timeoutAt)
      .where(sql`${t.respondedAt} IS NULL`),
    check("viewing_confirmations_sent_via_check", sql`${t.sentVia} IN ('slack','whatsapp','both')`),
    // Used by agent-actions.ts to resolve viewing from OriginalRepliedMessageSid.
    index("viewing_confirmations_provider_msg_idx")
      .on(t.providerMessageId)
      .where(sql`${t.providerMessageId} IS NOT NULL`),
  ],
);

// ============ FOLLOW-UPS ============

export const followUpQueue = pgTable(
  "follow_up_queue",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    type: text("type", { enum: ["24h", "48h", "custom"] }).notNull(),
    status: text("status", {
      enum: ["pending", "sent", "cancelled", "superseded"],
    }).default("pending"),
    cancelReason: text("cancel_reason"),
    bullmqJobId: text("bullmq_job_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    index("follow_up_queue_due_idx").on(t.status, t.dueAt),
    check("follow_up_queue_type_check", sql`${t.type} IN ('24h','48h','custom')`),
    check(
      "follow_up_queue_status_check",
      sql`${t.status} IN ('pending','sent','cancelled','superseded')`,
    ),
  ],
);

// ============ INSTRUMENTATION ============

export const leakEvents = pgTable(
  "leak_events",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    leadId: uuid("lead_id").references(() => leads.id),
    conversationId: uuid("conversation_id").references(() => conversations.id),
    eventType: text("event_type", {
      enum: [
        "no_response_30min",
        "no_response_12h",
        "duplicate_touch",
        "no_followup_24h",
        "outside_hours_no_ack",
        "opted_out_after_too_many",
        "human_requested_no_response_60min",
        "viewing_confirmation_timeout",
        "escalation_question",
        "agent_loop_exceeded",
        "transcription_failed",
        "ai_outage_unhandled",
        "listing_sold_mid_conversation",
      ],
    }).notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).default(sql`now()`),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by", {
      enum: ["ai_followup", "human_intervention", "lead_returned", "timeout"],
    }),
    isBaseline: boolean("is_baseline").default(false),
    metadata: jsonb("metadata"),
  },
  (t) => [
    index("leak_events_brokerage_detected_idx").on(t.brokerageId, t.detectedAt),
    check(
      "leak_events_event_type_check",
      sql`${t.eventType} IN ('no_response_30min','no_response_12h','duplicate_touch','no_followup_24h','outside_hours_no_ack','opted_out_after_too_many','human_requested_no_response_60min','viewing_confirmation_timeout','escalation_question','agent_loop_exceeded','transcription_failed','ai_outage_unhandled','listing_sold_mid_conversation')`,
    ),
    check(
      "leak_events_resolved_by_check",
      sql`${t.resolvedBy} IS NULL OR ${t.resolvedBy} IN ('ai_followup','human_intervention','lead_returned','timeout')`,
    ),
  ],
);

export const dailyReports = pgTable(
  "daily_reports",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id")
      .notNull()
      .references(() => brokerages.id, { onDelete: "cascade" }),
    reportDate: date("report_date").notNull(),
    leadsReceived: integer("leads_received").default(0),
    leadsQualified: integer("leads_qualified").default(0),
    viewingsProposed: integer("viewings_proposed").default(0),
    viewingsConfirmed: integer("viewings_confirmed").default(0),
    viewingsRejected: integer("viewings_rejected").default(0),
    viewingsCancelledByLead: integer("viewings_cancelled_by_lead").default(0),
    escalations: integer("escalations").default(0),
    humanHandoffs: integer("human_handoffs").default(0),
    spamFiltered: integer("spam_filtered").default(0),
    voiceNotesHandled: integer("voice_notes_handled").default(0),
    imagesHandled: integer("images_handled").default(0),
    avgAiResponseSeconds: integer("avg_ai_response_seconds"),
    avgHumanConfirmationMinutes: integer("avg_human_confirmation_minutes"),
    leakEventsCount: integer("leak_events_count").default(0),
    leakRatePercent: numeric("leak_rate_percent", { precision: 5, scale: 2 }),
    recoveredLeads: integer("recovered_leads").default(0),
    isRamadan: boolean("is_ramadan").default(false),
    isHoliday: boolean("is_holiday").default(false),
    dayOfWeek: integer("day_of_week"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    rawMetrics: jsonb("raw_metrics"),
  },
  (t) => [uniqueIndex("daily_reports_date_uniq").on(t.brokerageId, t.reportDate)],
);

export const costTracking = pgTable(
  "cost_tracking",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id").references(() => brokerages.id, { onDelete: "cascade" }),
    // H2: per-conversation aggregation column.
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "cascade",
    }),
    date: date("date").notNull(),
    // H2: 0-23 hour-of-day, used for hourly per-conversation cap checks.
    hour: integer("hour"),
    anthropicInputTokens: bigint("anthropic_input_tokens", { mode: "number" }).default(0),
    anthropicOutputTokens: bigint("anthropic_output_tokens", { mode: "number" }).default(0),
    // Phase 0: prompt-cache token counts (migration 0012). Billed at 1.25× /
    // 0.1× base input and folded into anthropic_estimated_usd for H1/H2.
    anthropicCacheCreationTokens: bigint("anthropic_cache_creation_tokens", {
      mode: "number",
    }).default(0),
    anthropicCacheReadTokens: bigint("anthropic_cache_read_tokens", { mode: "number" }).default(0),
    anthropicEstimatedUsd: numeric("anthropic_estimated_usd", { precision: 10, scale: 4 }).default(
      "0",
    ),
    whisperMinutes: numeric("whisper_minutes", { precision: 10, scale: 2 }).default("0"),
    whisperEstimatedUsd: numeric("whisper_estimated_usd", { precision: 10, scale: 4 }).default("0"),
    twilioMessagesCount: integer("twilio_messages_count").default(0),
    twilioEstimatedUsd: numeric("twilio_estimated_usd", { precision: 10, scale: 4 }).default("0"),
    totalEstimatedUsd: numeric("total_estimated_usd", { precision: 10, scale: 4 }).default("0"),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    index("cost_tracking_brokerage_date_idx").on(t.brokerageId, t.date),
    // H2: per-conversation hourly lookup for check_per_conversation_hourly_cost.
    index("cost_tracking_conv_recent_idx").on(t.conversationId, sql`${t.recordedAt} DESC`),
  ],
);

// Phase 4 (migration 0018): bilingual area vocabulary. alias_norm is
// normalize_place(alias); canonical must match listings.area spellings.
export const areaAliases = pgTable("area_aliases", {
  aliasNorm: text("alias_norm").primaryKey(),
  canonical: text("canonical").notNull(),
});

// Unresolved area inputs, for the weekly alias-coverage review.
export const areaAliasMisses = pgTable("area_alias_misses", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  brokerageId: uuid("brokerage_id"),
  raw: text("raw").notNull(),
  normalized: text("normalized").notNull(),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull().default(sql`now()`),
});

// H5: audit trail for sensitive operations (PII deletion, ai_paused flips,
// cost-cap triggers). Required for compliance and incident review.
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id").references(() => brokerages.id, { onDelete: "cascade" }),
    eventType: text("event_type", {
      enum: [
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
        "mortgage_handoff",
      ],
    }).notNull(),
    actor: text("actor"),
    // ON DELETE SET NULL so an audit row outlives its target. Deletes of a
    // lead or conversation should not be blocked by audit history; the
    // event_type, actor, brokerage_id, metadata, and created_at remain
    // meaningful even when the target id has been wiped.
    targetLeadId: uuid("target_lead_id").references(() => leads.id, { onDelete: "set null" }),
    targetConversationId: uuid("target_conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    metadata: jsonb("metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    index("audit_log_event_idx").on(t.brokerageId, t.eventType, sql`${t.createdAt} DESC`),
    check(
      "audit_log_event_type_check",
      sql`${t.eventType} IN ('pii_deletion_requested','pii_deletion_approved','pii_deletion_executed','ai_paused','ai_resumed','daily_spend_cap_hit','per_conversation_cap_hit','manual_db_edit','broker_setting_change','member_invited','member_role_changed','member_removed','mortgage_handoff')`,
    ),
  ],
);

// Portal email-bridge intake log. Every inbound email Postmark forwards us
// lands here first — parsed or not — for idempotency, parse-failure
// debugging, per-brokerage volume metrics, and broker-side troubleshooting.
// See ARCHITECTURE.md § Portal lead ingestion (email-bridge).
export const portalLeadIntakes = pgTable(
  "portal_lead_intakes",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id").references(() => brokerages.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("postmark"),
    // Postmark MessageID (or other provider equivalent). Idempotency key.
    providerMessageId: text("provider_message_id").notNull(),
    // Carry PII; respect right-to-erasure flow.
    fromAddress: text("from_address"),
    toAddress: text("to_address"),
    subject: text("subject"),
    // bayut_portal | propertyfinder_portal | dubizzle_portal | portal_other
    detectedSource: text("detected_source"),
    // received | parsed | lead_created | parse_failed | duplicate
    //         | rejected_unknown_brokerage | rejected_signature
    status: text("status").notNull(),
    parsedData: jsonb("parsed_data"),
    leadId: uuid("lead_id").references(() => leads.id, { onDelete: "set null" }),
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).default(sql`now()`),
  },
  (t) => [
    uniqueIndex("portal_lead_intakes_provider_msg_uniq").on(t.provider, t.providerMessageId),
    index("portal_lead_intakes_brokerage_recent_idx").on(t.brokerageId, sql`${t.createdAt} DESC`),
  ],
);

// ---------------------------------------------------------------------------
// Eval harness (Phase 0, migration 0013). Append-only history of eval runs;
// the agent never touches these. See apps/worker/src/eval and tools/eval.
// ---------------------------------------------------------------------------

export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    brokerageId: uuid("brokerage_id").references(() => brokerages.id, { onDelete: "cascade" }),
    gitSha: text("git_sha"),
    label: text("label"),
    // live | record | replay
    mode: text("mode").notNull(),
    brainModel: text("brain_model").notNull(),
    classifierModel: text("classifier_model").notNull(),
    fixedNow: timestamp("fixed_now", { withTimezone: true }),
    casesTotal: integer("cases_total").notNull().default(0),
    casesPassed: integer("cases_passed").notNull().default(0),
    turnsTotal: integer("turns_total").notNull().default(0),
    turnsPassed: integer("turns_passed").notNull().default(0),
    metrics: jsonb("metrics").notNull().default(sql`'{}'::jsonb`),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().default(sql`now()`),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    check("eval_runs_mode_check", sql`${t.mode} IN ('live', 'record', 'replay')`),
    index("eval_runs_started_idx").on(sql`${t.startedAt} DESC`),
  ],
);

export const evalTurnResults = pgTable(
  "eval_turn_results",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    runId: uuid("run_id")
      .notNull()
      .references(() => evalRuns.id, { onDelete: "cascade" }),
    caseKey: text("case_key").notNull(),
    language: text("language").notNull(),
    turnIndex: integer("turn_index").notNull(),
    inboundBody: text("inbound_body").notNull(),
    replyBody: text("reply_body"),
    // en | ar | hi | mixed | none (script-based, deterministic)
    replyLanguage: text("reply_language"),
    // AgentResult kind[:reason]
    outcome: text("outcome").notNull(),
    conversationId: uuid("conversation_id"),
    checks: jsonb("checks").notNull().default(sql`'[]'::jsonb`),
    passed: boolean("passed").notNull(),
    latencyMs: integer("latency_ms"),
    timing: jsonb("timing"),
    modelCalls: integer("model_calls").notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).notNull().default(0),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }).notNull().default("0"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => [
    check("eval_turn_results_language_check", sql`${t.language} IN ('en', 'ar', 'hi')`),
    uniqueIndex("eval_turn_results_run_case_turn_uniq").on(t.runId, t.caseKey, t.turnIndex),
  ],
);
