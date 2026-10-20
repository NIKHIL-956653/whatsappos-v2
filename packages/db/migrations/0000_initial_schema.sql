-- pgvector is required by listings.embedding (vector(1536)). Must be installed
-- before this migration's tables are created. CREATE EXTENSION is idempotent.
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agent_availability" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"available_from" timestamp with time zone NOT NULL,
	"available_to" timestamp with time zone NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "agents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"email" text,
	"slack_user_id" text,
	"notification_channel" text DEFAULT 'slack',
	"confirmation_timeout_minutes" integer,
	"languages" text[] DEFAULT '{en}',
	"active" boolean DEFAULT true,
	"inactive_reason" text,
	"inactive_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid,
	"event_type" text NOT NULL,
	"actor" text,
	"target_lead_id" uuid,
	"target_conversation_id" uuid,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "audit_log_event_type_check" CHECK ("audit_log"."event_type" IN ('pii_deletion_requested','pii_deletion_approved','pii_deletion_executed','ai_paused','ai_resumed','daily_spend_cap_hit','per_conversation_cap_hit','manual_db_edit','broker_setting_change'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "brokerages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"twilio_phone_number" text NOT NULL,
	"twilio_subaccount_sid" text,
	"rera_permit" text,
	"business_hours_start" time DEFAULT '10:00',
	"business_hours_end" time DEFAULT '20:00',
	"business_days" integer[] DEFAULT '{0,1,2,3,4,6}',
	"timezone" text DEFAULT 'Asia/Dubai',
	"default_language" text DEFAULT 'en',
	"consent_mode" text DEFAULT 'always',
	"slack_workspace_id" text,
	"slack_leads_channel_id" text,
	"slack_admin_channel_id" text,
	"broker_phone" text,
	"broker_slack_user_id" text,
	"rera_disclosure_required" boolean DEFAULT true,
	"ai_paused" boolean DEFAULT false,
	"ai_paused_reason" text,
	"ai_paused_at" timestamp with time zone,
	"agent_confirmation_timeout_minutes_business" integer DEFAULT 30,
	"agent_confirmation_timeout_minutes_after_hours" integer DEFAULT 240,
	"cost_alert_threshold_multiplier" numeric DEFAULT '3.0',
	"daily_anthropic_spend_cap_usd" numeric DEFAULT '10.00',
	"per_conversation_hourly_cost_cap_usd" numeric DEFAULT '1.00',
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "brokerages_slug_unique" UNIQUE("slug"),
	CONSTRAINT "brokerages_default_language_check" CHECK ("brokerages"."default_language" IN ('en','ar','hi')),
	CONSTRAINT "brokerages_consent_mode_check" CHECK ("brokerages"."consent_mode" IN ('always','after_hours','off'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "conversation_listings" (
	"conversation_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"interest_score" numeric DEFAULT '1.0',
	"last_mentioned_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "conversation_listings_conversation_id_listing_id_pk" PRIMARY KEY("conversation_id","listing_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"state" text DEFAULT 'active',
	"current_step" text DEFAULT 'awaiting_consent',
	"current_handler" text DEFAULT 'none',
	"consent_choice" text,
	"consent_given_at" timestamp with time zone,
	"context_summary" text,
	"inbound_debounce_until" timestamp with time zone,
	"ai_outage_started_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "conversations_state_check" CHECK ("conversations"."state" IN ('active','dormant','escalated','closed','spam')),
	CONSTRAINT "conversations_current_step_check" CHECK ("conversations"."current_step" IN ('awaiting_consent','greeting','qualifying','matching','viewing_requested','viewing_confirmed','post_booking','re_engage','dormant','awaiting_human','ai_pending_recovery')),
	CONSTRAINT "conversations_current_handler_check" CHECK ("conversations"."current_handler" IN ('none','ai','human','escalated')),
	CONSTRAINT "conversations_consent_choice_check" CHECK ("conversations"."consent_choice" IS NULL OR "conversations"."consent_choice" IN ('pending','ai','ai_implicit','human','none'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cost_tracking" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid,
	"conversation_id" uuid,
	"date" date NOT NULL,
	"hour" integer,
	"anthropic_input_tokens" bigint DEFAULT 0,
	"anthropic_output_tokens" bigint DEFAULT 0,
	"anthropic_estimated_usd" numeric(10, 4) DEFAULT '0',
	"whisper_minutes" numeric(10, 2) DEFAULT '0',
	"whisper_estimated_usd" numeric(10, 4) DEFAULT '0',
	"twilio_messages_count" integer DEFAULT 0,
	"twilio_estimated_usd" numeric(10, 4) DEFAULT '0',
	"total_estimated_usd" numeric(10, 4) DEFAULT '0',
	"recorded_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "daily_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"report_date" date NOT NULL,
	"leads_received" integer DEFAULT 0,
	"leads_qualified" integer DEFAULT 0,
	"viewings_proposed" integer DEFAULT 0,
	"viewings_confirmed" integer DEFAULT 0,
	"viewings_rejected" integer DEFAULT 0,
	"viewings_cancelled_by_lead" integer DEFAULT 0,
	"escalations" integer DEFAULT 0,
	"human_handoffs" integer DEFAULT 0,
	"spam_filtered" integer DEFAULT 0,
	"voice_notes_handled" integer DEFAULT 0,
	"images_handled" integer DEFAULT 0,
	"avg_ai_response_seconds" integer,
	"avg_human_confirmation_minutes" integer,
	"leak_events_count" integer DEFAULT 0,
	"leak_rate_percent" numeric(5, 2),
	"recovered_leads" integer DEFAULT 0,
	"is_ramadan" boolean DEFAULT false,
	"is_holiday" boolean DEFAULT false,
	"day_of_week" integer,
	"sent_at" timestamp with time zone,
	"raw_metrics" jsonb
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "follow_up_queue" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"lead_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'pending',
	"cancel_reason" text,
	"bullmq_job_id" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"sent_at" timestamp with time zone,
	CONSTRAINT "follow_up_queue_type_check" CHECK ("follow_up_queue"."type" IN ('24h','48h','custom')),
	CONSTRAINT "follow_up_queue_status_check" CHECK ("follow_up_queue"."status" IN ('pending','sent','cancelled','superseded'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"name" text,
	"source" text,
	"preferred_language" text DEFAULT 'en',
	"budget_min" numeric,
	"budget_max" numeric,
	"area_preference" text,
	"bedrooms" text,
	"timeline" text,
	"financing" text,
	"qualification_status" text DEFAULT 'new',
	"assigned_agent_id" uuid,
	"escalated" boolean DEFAULT false,
	"opted_out" boolean DEFAULT false,
	"pii_deleted_at" timestamp with time zone,
	"first_contact_at" timestamp with time zone DEFAULT now(),
	"last_message_at" timestamp with time zone DEFAULT now(),
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "leads_preferred_language_check" CHECK ("leads"."preferred_language" IN ('en','ar','hi')),
	CONSTRAINT "leads_qualification_status_check" CHECK ("leads"."qualification_status" IN ('new','qualifying','qualified','disqualified','viewing_requested','booked','won','lost'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leak_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"lead_id" uuid,
	"conversation_id" uuid,
	"event_type" text NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now(),
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	"is_baseline" boolean DEFAULT false,
	"metadata" jsonb,
	CONSTRAINT "leak_events_event_type_check" CHECK ("leak_events"."event_type" IN ('no_response_30min','no_response_12h','duplicate_touch','no_followup_24h','outside_hours_no_ack','opted_out_after_too_many','human_requested_no_response_60min','viewing_confirmation_timeout','escalation_question','agent_loop_exceeded','transcription_failed','ai_outage_unhandled','listing_sold_mid_conversation')),
	CONSTRAINT "leak_events_resolved_by_check" CHECK ("leak_events"."resolved_by" IS NULL OR "leak_events"."resolved_by" IN ('ai_followup','human_intervention','lead_returned','timeout'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "listing_status_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"listing_id" uuid NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"old_status" text NOT NULL,
	"new_status" text NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now(),
	"affected_conversations_count" integer DEFAULT 0,
	"notifications_sent" boolean DEFAULT false
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "listings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"ref_no" text,
	"title" text NOT NULL,
	"area" text NOT NULL,
	"building" text,
	"bedrooms" text NOT NULL,
	"bathrooms" numeric,
	"sqft" integer,
	"price_aed" numeric NOT NULL,
	"transaction" text NOT NULL,
	"rent_period" text,
	"status" text DEFAULT 'active',
	"status_changed_at" timestamp with time zone DEFAULT now(),
	"listing_url" text,
	"image_urls" text[],
	"floor_plan_url" text,
	"brochure_url" text,
	"video_url" text,
	"virtual_tour_url" text,
	"agent_id" uuid,
	"description" text,
	"amenities" jsonb,
	"parking_spaces" integer,
	"furnished" boolean,
	"pet_policy" text,
	"school_district_info" text,
	"embedding" vector(1536),
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "listings_transaction_check" CHECK ("listings"."transaction" IN ('sale','rent')),
	CONSTRAINT "listings_status_check" CHECK ("listings"."status" IN ('active','reserved','sold','off_market'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "message_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brokerage_id" uuid NOT NULL,
	"template_key" text NOT NULL,
	"language" text NOT NULL,
	"body" text NOT NULL,
	"variables" text[],
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "message_templates_language_check" CHECK ("message_templates"."language" IN ('en','ar','hi','multi'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"body" text NOT NULL,
	"body_anonymized" boolean DEFAULT false,
	"language_detected" text,
	"code_switched" boolean DEFAULT false,
	"media_urls" text[],
	"media_types" text[],
	"voice_transcript" text,
	"image_description" text,
	"twilio_sid" text,
	"agent_action_json" jsonb,
	"grounded_listing_ids" uuid[],
	"hallucination_check_result" text,
	"generic_check_result" text,
	"response_latency_seconds" integer,
	"was_batched" boolean DEFAULT false,
	"batch_size" integer,
	"status" text DEFAULT 'sent',
	"sent_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "messages_twilio_sid_unique" UNIQUE("twilio_sid"),
	CONSTRAINT "messages_direction_check" CHECK ("messages"."direction" IN ('inbound','outbound','system')),
	CONSTRAINT "messages_status_check" CHECK ("messages"."status" IN ('pending','sent','failed','anonymized'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "viewing_confirmations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"viewing_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"sent_via" text NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now(),
	"responded_at" timestamp with time zone,
	"response" text,
	"escalated_at" timestamp with time zone,
	"escalated_to" text,
	"timeout_at" timestamp with time zone NOT NULL,
	CONSTRAINT "viewing_confirmations_sent_via_check" CHECK ("viewing_confirmations"."sent_via" IN ('slack','whatsapp','both'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "viewings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"listing_id" uuid NOT NULL,
	"agent_id" uuid,
	"brokerage_id" uuid NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'proposed',
	"status_proposed_at" timestamp with time zone DEFAULT now(),
	"agent_response_at" timestamp with time zone,
	"agent_response" text,
	"suggested_alternate_at" timestamp with time zone,
	"lead_notified_at" timestamp with time zone,
	"cancelled_by" text,
	"cancellation_reason" text,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "viewings_status_check" CHECK ("viewings"."status" IN ('proposed','confirmed','rejected','rescheduled','completed','no_show','cancelled')),
	CONSTRAINT "viewings_cancelled_by_check" CHECK ("viewings"."cancelled_by" IS NULL OR "viewings"."cancelled_by" IN ('lead','agent','system','listing_status'))
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "agent_availability" ADD CONSTRAINT "agent_availability_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "agents" ADD CONSTRAINT "agents_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_target_lead_id_leads_id_fk" FOREIGN KEY ("target_lead_id") REFERENCES "public"."leads"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_target_conversation_id_conversations_id_fk" FOREIGN KEY ("target_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "conversation_listings" ADD CONSTRAINT "conversation_listings_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "conversation_listings" ADD CONSTRAINT "conversation_listings_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "conversations" ADD CONSTRAINT "conversations_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "conversations" ADD CONSTRAINT "conversations_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cost_tracking" ADD CONSTRAINT "cost_tracking_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "cost_tracking" ADD CONSTRAINT "cost_tracking_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "daily_reports" ADD CONSTRAINT "daily_reports_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "follow_up_queue" ADD CONSTRAINT "follow_up_queue_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "follow_up_queue" ADD CONSTRAINT "follow_up_queue_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "leads" ADD CONSTRAINT "leads_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "leads" ADD CONSTRAINT "leads_assigned_agent_id_agents_id_fk" FOREIGN KEY ("assigned_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "leak_events" ADD CONSTRAINT "leak_events_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "leak_events" ADD CONSTRAINT "leak_events_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "leak_events" ADD CONSTRAINT "leak_events_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "listing_status_changes" ADD CONSTRAINT "listing_status_changes_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "listing_status_changes" ADD CONSTRAINT "listing_status_changes_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "listings" ADD CONSTRAINT "listings_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "listings" ADD CONSTRAINT "listings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "message_templates" ADD CONSTRAINT "message_templates_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewing_confirmations" ADD CONSTRAINT "viewing_confirmations_viewing_id_viewings_id_fk" FOREIGN KEY ("viewing_id") REFERENCES "public"."viewings"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewing_confirmations" ADD CONSTRAINT "viewing_confirmations_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewings" ADD CONSTRAINT "viewings_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewings" ADD CONSTRAINT "viewings_listing_id_listings_id_fk" FOREIGN KEY ("listing_id") REFERENCES "public"."listings"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewings" ADD CONSTRAINT "viewings_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "viewings" ADD CONSTRAINT "viewings_brokerage_id_brokerages_id_fk" FOREIGN KEY ("brokerage_id") REFERENCES "public"."brokerages"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_availability_lookup_idx" ON "agent_availability" USING btree ("agent_id","available_from","available_to");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_log_event_idx" ON "audit_log" USING btree ("brokerage_id","event_type","created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversations_by_lead_idx" ON "conversations" USING btree ("lead_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "conversations_by_step_idx" ON "conversations" USING btree ("brokerage_id","state","current_step");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_tracking_brokerage_date_idx" ON "cost_tracking" USING btree ("brokerage_id","date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cost_tracking_conv_recent_idx" ON "cost_tracking" USING btree ("conversation_id","recorded_at" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "daily_reports_date_uniq" ON "daily_reports" USING btree ("brokerage_id","report_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "follow_up_queue_due_idx" ON "follow_up_queue" USING btree ("status","due_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "leads_brokerage_phone_uniq" ON "leads" USING btree ("brokerage_id","phone");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leads_qualification_idx" ON "leads" USING btree ("brokerage_id","qualification_status","last_message_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leak_events_brokerage_detected_idx" ON "leak_events" USING btree ("brokerage_id","detected_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "listings_search_idx" ON "listings" USING btree ("brokerage_id","status","area","bedrooms","price_aed");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "message_templates_key_lang_uniq" ON "message_templates" USING btree ("brokerage_id","template_key","language");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_conv_sent_idx" ON "messages" USING btree ("conversation_id","sent_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_grounded_listings_gin_idx" ON "messages" USING gin ("grounded_listing_ids") WITH (fastupdate=true);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_pending_idx" ON "messages" USING btree ("status","sent_at") WHERE "messages"."status" = 'pending';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "viewing_confirmations_timeout_idx" ON "viewing_confirmations" USING btree ("timeout_at") WHERE "viewing_confirmations"."responded_at" IS NULL;