import { z } from "zod";

const BoolFromString = z
  .union([z.literal("true"), z.literal("false"), z.literal("1"), z.literal("0")])
  .transform((v) => v === "true" || v === "1");

const EnvSchema = z.object({
  // Runtime
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("debug"),
  PORT: z.coerce.number().int().positive().default(8080),

  // Database
  DATABASE_URL: z.string().min(1, "DATABASE_URL required"),
  SUPABASE_URL: z.string().url(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1),
  SUPABASE_ANON_KEY: z.string().min(1),
  SUPABASE_PROJECT_REF: z.string().min(1).optional(),
  SUPABASE_ACCESS_TOKEN: z.string().min(1).optional(),

  // Anthropic
  ANTHROPIC_API_KEY: z.string().startsWith("sk-ant-"),

  // OpenAI (Whisper)
  OPENAI_API_KEY: z.string().startsWith("sk-").optional(),

  // Gemini (embeddings — Phase 4B hybrid retrieval)
  GEMINI_API_KEY: z.string().optional(),

  // Twilio
  TWILIO_ACCOUNT_SID: z.string().startsWith("AC"),
  TWILIO_AUTH_TOKEN: z.string().min(1),
  TWILIO_WHATSAPP_FROM: z.string().startsWith("whatsapp:"),
  // Twilio Content template SIDs for WhatsApp interactive messages
  // (created via tools/setup-twilio-content.ts). Optional because the
  // worker can fall back to text outbound if a template SID is missing.
  // Arabic/Hindi picker template overlays: one JSON map per language from
  // the EN env-var suffix to that language's template SID, e.g.
  // {"TRANSACTION_TYPE_PICKER":"HX…"}. Missing/malformed → EN fallback.
  TWILIO_CONTENT_SIDS_AR: z.string().optional(),
  TWILIO_CONTENT_SIDS_HI: z.string().optional(),
  TWILIO_CONTENT_SID_WELCOME_MENU_V2: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_TRANSACTION_TYPE_PICKER: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_BEDROOMS_PICKER_V2: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_BUDGET_RANGE_PICKER: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_FINANCING_PICKER: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_TIMELINE_PICKER: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_CONFIRM: z.string().startsWith("HX").optional(),
  // Date + time pickers for the two-step viewing flow. 7 SIDs each,
  // one per item count (1..7). Agent picks the right one based on how
  // many free slots Google Calendar returns.
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_1: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_2: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_3: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_4: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_5: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_6: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_DATE_PICKER_7: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_1: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_2: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_3: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_4: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_5: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_6: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_TIME_PICKER_7: z.string().startsWith("HX").optional(),
  // EOI capture picker — off-plan flow only. After send_brochures, the bot
  // asks the lead to register interest in a specific project (3 buttons).
  TWILIO_CONTENT_SID_EOI_INTEREST: z.string().startsWith("HX").optional(),
  // Viewing reconfirmation reminders. Lead-facing templates (utility category).
  // 24h-before fires roughly 1 day before scheduled_at; 2h-before fires roughly
  // 2h before. Both are text-only templates (no buttons) — leads can reply
  // freeform within the WA session window opened by the template.
  TWILIO_CONTENT_SID_VIEWING_REMINDER_24H: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_VIEWING_REMINDER_2H: z.string().startsWith("HX").optional(),
  // Investor vs end-user qualification picker. Buy-ready flow only.
  TWILIO_CONTENT_SID_INTENT_PICKER: z.string().startsWith("HX").optional(),
  // Operator-facing templates for the Slack → WhatsApp transition (locked
  // decision #8). Day 4 of the rip-out wires the WA branch of notifications.ts
  // to send these via sendWhatsAppTwoPhase. Optional because pre-Meta-approval
  // the SIDs don't exist yet; notifications.ts falls back to the audit-log
  // gap path when an SID is missing.
  TWILIO_CONTENT_SID_AGENT_VIEWING_CONFIRM: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_LEAD_ESCALATION_ALERT: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_PII_DELETION_APPROVAL: z.string().startsWith("HX").optional(),
  TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT: z.string().startsWith("HX").optional(),

  // Redis
  REDIS_URL: z.string().startsWith("rediss://"),

  // Slack
  SLACK_BOT_TOKEN: z.string().startsWith("xoxb-"),
  SLACK_SIGNING_SECRET: z.string().min(1),
  SLACK_LEADS_CHANNEL_ID: z.string().startsWith("C"),
  SLACK_ADMIN_CHANNEL_ID: z.string().startsWith("C"),

  // Google Calendar OAuth (optional — feature is off if any of these are missing)
  GOOGLE_OAUTH_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().url().optional(),

  // Symmetric AES-256-GCM key for column-level encryption of secrets at rest
  // (currently the Google OAuth refresh token). 32 random bytes, base64.
  // Generate: node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))'
  // Required in production; optional in dev/test so unit tests can run
  // without a configured key (the crypto module throws on use, not on load).
  OAUTH_ENCRYPTION_KEY: z.string().min(1).optional(),

  // Observability
  SENTRY_DSN: z.string().url().optional(),
  LOGFIRE_TOKEN: z.string().min(1).optional(),
  POSTHOG_API_KEY: z.string().min(1).optional(),
  POSTHOG_HOST: z.string().url().default("https://app.posthog.com"),

  // Public URL — used to construct the canonical URL Twilio signs against.
  // Set to your Railway / ngrok / cloudflared host in dev.
  RAILWAY_PUBLIC_URL: z.string().url().optional(),

  // Demo seed
  DEMO_BROKERAGE_ID: z.string().uuid().default("00000000-0000-0000-0000-000000000001"),
  DEMO_BROKERAGE_SLUG: z.string().default("dubai-sky-realty"),
  SEED_BROKER_PHONE: z.string().default("+971500000000"),
  SEED_BROKER_SLACK_USER_ID: z.string().default("U_BROKER"),
  SEED_AGENT_PRANAV_PHONE: z.string().default("+971500000001"),
  SEED_AGENT_PRANAV_SLACK_ID: z.string().default("U_PRANAV"),
  SEED_AGENT_LAYLA_PHONE: z.string().default("+971500000002"),
  SEED_AGENT_LAYLA_SLACK_ID: z.string().default("U_LAYLA"),
  SEED_AGENT_RAKESH_PHONE: z.string().default("+971500000003"),
  SEED_AGENT_RAKESH_SLACK_ID: z.string().default("U_RAKESH"),

  // Cost caps (defaults; can be overridden per brokerage in DB — H1, H2)
  DEFAULT_DAILY_ANTHROPIC_SPEND_CAP_USD: z.coerce.number().positive().default(10.0),
  DEFAULT_PER_CONVERSATION_HOURLY_COST_CAP_USD: z.coerce.number().positive().default(1.0),

  // Models
  ANTHROPIC_MODEL_BRAIN: z.string().default("claude-sonnet-4-6"),
  // Haiku 5.5 since the 2026-10-21 model experiment: same 29/29, gate stage
  // 1.98 s → 1.69 s, ~10× cheaper per call than Haiku 4.5.
  ANTHROPIC_MODEL_CLASSIFIER: z.string().default("claude-haiku-5-5"),
  // gemini-embedding-001 truncated to 1536 dims (matches the schema's
  // vector(1536)); truncated MRL vectors are not pre-normalized, so the
  // embeddings module L2-normalizes before storing/querying.
  GEMINI_EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),
  OPENAI_WHISPER_MODEL: z.string().default("whisper-1"),

  // Portal email-bridge (Postmark Inbound) — Phase 1 of broker-fit portal
  // ingestion. Brokers auto-forward Bayut/PF/Dubizzle lead emails to a
  // per-brokerage address on PORTAL_INBOUND_DOMAIN; Postmark POSTs them to
  // /portal-inbound. Webhook is protected with HTTP basic auth (Postmark's
  // recommended auth — see https://postmarkapp.com/developer/user-guide/inbound).
  PORTAL_INBOUND_PROVIDER: z.enum(["postmark"]).default("postmark"),
  POSTMARK_INBOUND_WEBHOOK_USER: z.string().min(1).optional(),
  POSTMARK_INBOUND_WEBHOOK_PASS: z.string().min(1).optional(),
  PORTAL_INBOUND_DOMAIN: z.string().default("in.example.com"),

  // Test/dev knobs
  STRICT_ENV: BoolFromString.default("false"),
});

export type Env = z.infer<typeof EnvSchema>;

let cached: Env | undefined;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): Env {
  const result = EnvSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  return result.data;
}

export function getEnv(): Env {
  if (!cached) cached = parseEnv();
  return cached;
}

export function resetEnvCache(): void {
  cached = undefined;
}
