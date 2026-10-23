/**
 * tools/setup-twilio-content.ts
 *
 * One-time setup script: create the Twilio Content templates we use for
 * WhatsApp interactive messages (quick-reply buttons + list pickers).
 *
 * Each Content resource lives in Twilio under a friendly name + SID. We
 * reference them at send time via `contentSid` (see lib/twilio.ts
 * sendWhatsAppTwoPhase).
 *
 * Run:
 *   bun run tools/setup-twilio-content.ts
 *
 * The script is idempotent — if a Content with the same friendly_name
 * already exists, we reuse its SID and do not create a duplicate.
 *
 * Output: a list of friendly_name → SID pairs. Add them to .env as:
 *   TWILIO_CONTENT_SID_WELCOME_MENU=HX...
 *   TWILIO_CONTENT_SID_BEDROOMS=HX...
 *   ...etc.
 *
 * Why Content API (vs sending freeform interactive directly): Twilio
 * pushes everyone toward Content resources, and using them means we can
 * later submit the same templates for Meta approval if we ever want to
 * send them OUTSIDE the 24h customer-service window (cold outreach).
 * Within the 24h window — our normal path — no approval is needed.
 *
 * Templates created here:
 *   - welcome_menu      : 3 quick-reply buttons (Start AI / Wait human / Stop)
 *   - bedrooms_picker   : list with 6 items (Studio, 1BR, ..., 5BR+)
 *   - financing_picker  : 3 quick-reply buttons (Cash / Mortgage / Both)
 *   - timeline_picker   : 3 quick-reply buttons (Within month / 1-3mo / Just looking)
 *   - viewing_confirm   : 3 quick-reply buttons (Yes / Show more / Talk to human)
 *
 * Dynamic-shape pickers (listings list, viewing slots list) are NOT
 * created here — those need 1-10 variable items per send, so we use
 * freeform interactive at runtime (see Phase 3).
 */

import { getEnv } from "@whatsappos/shared";
import {
  type PickerLanguage,
  SLOT_PICKER_COPY,
  STATIC_PICKER_COPY,
  TEMPLATED_PICKER_COPY,
} from "../apps/worker/src/agent/picker-copy";

const env = getEnv();
const AUTH = `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64")}`;
const CONTENT_BASE = "https://content.twilio.com/v1";

interface ContentTemplate {
  friendly_name: string;
  language: string;
  variables?: Record<string, string>;
  types: Record<string, unknown>;
}

const templates: ContentTemplate[] = [
  // welcome_menu_v2 — rewritten to be warmer + explain the AI's value
  // ("you never have to repeat yourself" hook). Per-broker feedback.
  // "aren't available" covers both off-hours AND with-other-clients
  // scenarios; v1's "with other clients" was wrong at 3 AM Friday.
  {
    friendly_name: "welcome_menu_v2",
    language: "en",
    variables: { "1": "Dubai Sky Realty", "2": "12345" },
    types: {
      "twilio/quick-reply": {
        body: "Hi! Thanks for reaching out to *{{1}}* (RERA {{2}}).\n\nOur agents aren't available right now, but we really appreciate you contacting us.\n\nWhile they free up, I'm the AI receptionist. I can answer questions about our listings, understand what you're looking for, and pass your requirements directly to an agent. When they take over, they pick up exactly where we left off so you never have to repeat yourself.\n\nTap one below to begin:",
        actions: [
          { id: "start_ai", title: "Chat with AI now" },
          { id: "wait_human", title: "Wait for an agent" },
          { id: "opt_out", title: "Stop messaging" },
        ],
      },
    },
  },
  // transaction_type_picker — buy / rent / off-plan. Replaces the
  // text "Are you looking to buy or rent?" question. Off-plan is the
  // third option per broker request (off-plan is ~40% of Dubai market).
  // For pilot 1 the off_plan tap routes to human escalation; full
  // off-plan flow (brochure auto-send, off_plan_projects table) lands
  // in a multi-session follow-up (see memory/off-plan-feature.md).
  {
    friendly_name: "transaction_type_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "Perfect. Let's narrow it down. What are you looking for?",
        actions: [
          { id: "buy_ready", title: "Buy a ready property" },
          { id: "rent", title: "Rent a place" },
          { id: "off_plan", title: "Off-plan project" },
        ],
      },
    },
  },
  {
    friendly_name: "financing_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "How are you financing?",
        actions: [
          { id: "cash", title: "Cash" },
          { id: "mortgage", title: "Mortgage" },
          { id: "both", title: "Both / Unsure" },
        ],
      },
    },
  },
  {
    friendly_name: "timeline_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "When are you looking to move?",
        actions: [
          { id: "within_month", title: "Within a month" },
          { id: "one_to_three", title: "1-3 months" },
          { id: "just_looking", title: "Just exploring" },
        ],
      },
    },
  },
  {
    friendly_name: "viewing_confirm",
    language: "en",
    variables: { "1": "Marina Gate 1" },
    types: {
      "twilio/quick-reply": {
        body: "Want me to set up a viewing for *{{1}}*?",
        actions: [
          { id: "yes_viewing", title: "Yes, book it" },
          { id: "more_listings", title: "Show me others" },
          { id: "talk_human", title: "Talk to an agent" },
        ],
      },
    },
  },
  // budget_range_picker — used by BOTH ready-property and off-plan flows.
  // List picker (not quick-reply buttons) because 6 options doesn't fit
  // WhatsApp's 3-button quick-reply cap. Payload IDs feed straight into
  // budget_max as a numeric ceiling: under_1m → 1_000_000, 1_2m → 2_000_000,
  // etc., with 10m_plus modeling "no ceiling" via a sentinel the handler
  // resolves to a high number.
  {
    friendly_name: "budget_range_picker",
    language: "en",
    types: {
      "twilio/list-picker": {
        body: "What's your budget range?",
        button: "Choose a range",
        items: [
          { id: "under_1m", item: "Under AED 1M" },
          { id: "1_2m", item: "AED 1M-2M" },
          { id: "2_3m", item: "AED 2M-3M" },
          { id: "3_5m", item: "AED 3M-5M" },
          { id: "5_10m", item: "AED 5M-10M" },
          { id: "10m_plus", item: "AED 10M+" },
        ],
      },
    },
  },
  // Bedrooms v2 — adds "Flexible / Multiple" so leads who want a range
  // (e.g. "1 or 2 BR") can tap one tile that triggers a text follow-up.
  // The system prompt instructs the AI to ask which counts work and
  // parse the text reply. True multi-select would require WhatsApp Flows
  // (planned but out of pilot 1 scope).
  {
    friendly_name: "bedrooms_picker_v2",
    language: "en",
    types: {
      "twilio/list-picker": {
        body: "How many bedrooms are you looking for?",
        button: "Choose bedrooms",
        items: [
          { id: "studio", item: "Studio", description: "0 bedrooms" },
          { id: "1br", item: "1 bedroom" },
          { id: "2br", item: "2 bedrooms" },
          { id: "3br", item: "3 bedrooms" },
          { id: "4br", item: "4 bedrooms" },
          { id: "5br_plus", item: "5+ bedrooms" },
          {
            id: "flexible_bedrooms",
            item: "Flexible / Multiple",
            description: "I'd consider a range",
          },
        ],
      },
    },
  },
  ...makeViewingDateTemplates(),
  ...makeViewingTimeTemplates(),
  // Investor vs end-user qualification picker. Buy-ready flow only.
  // Sent right after ask_transaction_type if transaction='buy_ready';
  // skipped for rent + off-plan. Selection_ids: live_in / invest / flip.
  {
    friendly_name: "intent_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "And are you buying to live in, invest, or flip?",
        actions: [
          { id: "live_in", title: "Live in it" },
          { id: "invest", title: "Investment / yield" },
          { id: "flip", title: "Flip / short hold" },
        ],
      },
    },
  },
  // Viewing reconfirmation reminders. Sent to LEAD by the
  // viewing-reconfirmation cron, 24h and 2h before scheduled_at.
  // Variables: {{1}} agent name, {{2}} listing title, {{3}} formatted
  // local time (e.g. "Sat 31 May, 18:00 GST").
  {
    friendly_name: "viewing_reminder_24h",
    language: "en",
    variables: { "1": "Layla", "2": "Marina Promenade 2BR", "3": "Sat 31 May, 18:00 GST" },
    types: {
      "twilio/text": {
        body: "Reminder: viewing tomorrow with {{1}} for *{{2}}* at {{3}}. Reply CANCEL if you can't make it; otherwise see you then.",
      },
    },
  },
  {
    friendly_name: "viewing_reminder_2h",
    language: "en",
    variables: { "1": "Layla", "2": "Marina Promenade 2BR", "3": "18:00 GST" },
    types: {
      "twilio/text": {
        body: "Quick check: still on for *{{2}}* at {{3}}? {{1}} will meet you there. Reply CANCEL if anything's changed.",
      },
    },
  },
  // EOI capture — off-plan flow. After send_brochures, the bot asks the
  // lead to register interest with the developer for a specific project.
  // Variable {{1}} is the project's display name (e.g. "Marina Shores").
  // Selection_ids: eoi_yes / eoi_more / eoi_no — see system prompt off-plan
  // flow Steps 7+ for what each button triggers.
  {
    friendly_name: "eoi_interest_picker",
    language: "en",
    variables: { "1": "Marina Shores" },
    types: {
      "twilio/quick-reply": {
        body: "Want to register your interest in *{{1}}* with the developer? It locks the unit to you when this launches.",
        actions: [
          { id: "eoi_yes", title: "Yes, register" },
          { id: "eoi_more", title: "Tell me more" },
          { id: "eoi_no", title: "Not right now" },
        ],
      },
    },
  },
  // ===========================================================================
  // Operator-facing templates (Slack → WhatsApp transition, locked decision #8)
  //
  // These four cover the 4 notification flows that previously went to Slack:
  //   agent_viewing_confirm    → AGENT receives, with Confirm/Suggest/Reject
  //   lead_escalation_alert    → BROKER receives, with Open thread URL button
  //   pii_deletion_approval    → ADMIN receives, with Approve/Hold buttons
  //   broker_admin_alert       → BROKER receives, with Open dashboard URL
  //
  // Category: UTILITY (operational notifications to known contacts).
  //
  // Reassign action for viewing_confirm is intentionally NOT a button (Meta
  // caps quick-reply at 3). It's a free-text fallback: agent texts
  // "REASSIGN" → agent-actions.ts handles. Day 3 wires this.
  // ===========================================================================
  {
    friendly_name: "agent_viewing_confirm",
    language: "en",
    variables: {
      "1": "Ahmed", // lead name
      "2": "Marina Promenade 2BR", // listing title
      "3": "Dubai Marina", // area
      "4": "Sat 31 May, 18:00 GST", // scheduled time (already formatted)
      "5": "Sale", // transaction (Sale or Rent)
      "6": "AED 3,500,000", // price (already formatted)
    },
    types: {
      "twilio/quick-reply": {
        body: "New viewing request.\n\nLead: {{1}}\nProperty: {{2}}, {{3}}\nWhen: {{4}}\n{{5}}: {{6}}",
        actions: [
          { id: "viewing_confirm", title: "Confirm" },
          { id: "viewing_suggest_time", title: "Suggest new time" },
          { id: "viewing_reject", title: "Reject" },
        ],
      },
    },
  },
  {
    friendly_name: "lead_escalation_alert",
    language: "en",
    variables: {
      "1": "Ahmed", // lead name
      "2": "+971501234567", // lead phone
      "3": "negotiation", // reason
      "4": "https://example.com/dashboard/dubai-sky-realty/leads/abc",
    },
    types: {
      "twilio/call-to-action": {
        body: "Lead needs you.\n\n{{1}} ({{2}})\nReason: {{3}}",
        actions: [{ type: "URL", title: "Open thread", url: "{{4}}" }],
      },
    },
  },
  {
    friendly_name: "pii_deletion_approval",
    language: "en",
    variables: {
      "1": "Ahmed", // lead name
      "2": "+971501234567", // lead phone
      "3": "Please delete all my data per UAE PDPL request", // request excerpt
    },
    types: {
      "twilio/quick-reply": {
        body: 'PII deletion request.\n\nLead: {{1}} ({{2}})\nRequest: "{{3}}"\n\nApproving anonymizes phone+name and redacts every message body. Cannot be undone.',
        actions: [
          { id: "pii_approve", title: "Approve deletion" },
          { id: "pii_hold", title: "Hold" },
        ],
      },
    },
  },
  {
    friendly_name: "broker_admin_alert",
    language: "en",
    variables: {
      "1": "Cost spike", // alert title
      "2": "Yesterday's Anthropic spend was $42.18, 4.1x the 7-day average ($10.34/day).", // alert body
      "3": "https://example.com/dashboard/dubai-sky-realty", // dashboard URL
    },
    types: {
      "twilio/call-to-action": {
        body: "{{1}}\n\n{{2}}",
        actions: [{ type: "URL", title: "Open dashboard", url: "{{3}}" }],
      },
    },
  },
];

/**
 * Viewing DATE picker — 7 fixed templates, one per item count (1..7).
 * The agent picks the template matching the number of dates Google
 * Calendar returns. Each item carries the ISO date as id, the
 * human label as title, slot count as description.
 *
 * Why fixed count templates: Twilio Content list-picker items are
 * structurally fixed at template-create time. The variable placeholders
 * fill text content but can't change the item count. So 7 templates
 * is the simplest reliable way to support 1-7 dynamic dates.
 */
function makeViewingDateTemplates(): ContentTemplate[] {
  const out: ContentTemplate[] = [];
  for (let count = 1; count <= 7; count++) {
    const items: Array<Record<string, string>> = [];
    const variables: Record<string, string> = {};
    for (let i = 1; i <= count; i++) {
      items.push({
        id: `{{${i}id}}`,
        item: `{{${i}title}}`,
        description: `{{${i}desc}}`,
      });
      // Defaults — overridden at send time via contentVariables.
      variables[`${i}id`] = `date_${i}`;
      variables[`${i}title`] = `Date ${i}`;
      variables[`${i}desc`] = "";
    }
    out.push({
      friendly_name: `viewing_date_picker_${count}`,
      language: "en",
      variables,
      types: {
        "twilio/list-picker": {
          body: "Which date works for the viewing?",
          button: "Choose a date",
          items,
        },
      },
    });
  }
  return out;
}

/**
 * Viewing TIME picker — 7 fixed templates, one per item count (1..7).
 * Same shape as date templates. Body mentions which date these times
 * are on (variable {{date_label}}).
 */
function makeViewingTimeTemplates(): ContentTemplate[] {
  const out: ContentTemplate[] = [];
  for (let count = 1; count <= 7; count++) {
    const items: Array<Record<string, string>> = [];
    const variables: Record<string, string> = { date_label: "the day" };
    for (let i = 1; i <= count; i++) {
      items.push({
        id: `{{${i}id}}`,
        item: `{{${i}title}}`,
        description: `{{${i}desc}}`,
      });
      variables[`${i}id`] = `time_${i}`;
      variables[`${i}title`] = `Time ${i}`;
      variables[`${i}desc`] = "";
    }
    out.push({
      friendly_name: `viewing_time_picker_${count}`,
      language: "en",
      variables,
      types: {
        "twilio/list-picker": {
          body: "Which time works on {{date_label}}?",
          button: "Choose a time",
          items,
        },
      },
    });
  }
  return out;
}

/**
 * Arabic + Hindi picker variants, derived from the same copy module the
 * worker reads at runtime (apps/worker/src/agent/picker-copy.ts), so the
 * template text and the stored bodySnapshot can never drift. Each variant's
 * SID goes into the per-language JSON overlay env var
 * (TWILIO_CONTENT_SIDS_AR / _HI) printed at the end, keyed by the English
 * env-var suffix that lib/picker-sids.ts resolves against.
 */
const PICKER_LANGS: Array<"ar" | "hi"> = ["ar", "hi"];
const LIST_BUTTON: Record<PickerLanguage, string> = { en: "Choose", ar: "اختر", hi: "चुनें" };

interface LocalizedVariant extends ContentTemplate {
  envKey: string;
  pickerLang: "ar" | "hi";
}

function localizedPickerVariants(): LocalizedVariant[] {
  const out: LocalizedVariant[] = [];
  const staticDefs: Array<{
    tool: keyof typeof STATIC_PICKER_COPY;
    friendly: string;
    envKey: string;
    kind: "quick" | "list";
  }> = [
    {
      tool: "ask_transaction_type",
      friendly: "transaction_type_picker",
      envKey: "TRANSACTION_TYPE_PICKER",
      kind: "quick",
    },
    { tool: "ask_intent", friendly: "intent_picker", envKey: "INTENT_PICKER", kind: "quick" },
    {
      tool: "ask_financing",
      friendly: "financing_picker",
      envKey: "FINANCING_PICKER",
      kind: "quick",
    },
    { tool: "ask_timeline", friendly: "timeline_picker", envKey: "TIMELINE_PICKER", kind: "quick" },
    {
      tool: "ask_bedrooms",
      friendly: "bedrooms_picker_v2",
      envKey: "BEDROOMS_PICKER_V2",
      kind: "list",
    },
    {
      tool: "ask_budget_range",
      friendly: "budget_range_picker",
      envKey: "BUDGET_RANGE_PICKER",
      kind: "list",
    },
  ];
  for (const lang of PICKER_LANGS) {
    for (const def of staticDefs) {
      const copy = STATIC_PICKER_COPY[def.tool][lang];
      const types =
        def.kind === "quick"
          ? {
              "twilio/quick-reply": {
                body: copy.body,
                actions: copy.actions.map((a) => ({ id: a.id, title: a.title })),
              },
            }
          : {
              "twilio/list-picker": {
                body: copy.body,
                button: LIST_BUTTON[lang],
                items: copy.actions.map((a) => ({
                  id: a.id,
                  item: a.title,
                  ...(a.description ? { description: a.description } : {}),
                })),
              },
            };
      out.push({
        friendly_name: `${def.friendly}_${lang}`,
        language: lang,
        types,
        envKey: def.envKey,
        pickerLang: lang,
      });
    }
    const templatedDefs: Array<{
      tool: keyof typeof TEMPLATED_PICKER_COPY;
      friendly: string;
      envKey: string;
    }> = [
      { tool: "confirm_viewing", friendly: "viewing_confirm", envKey: "VIEWING_CONFIRM" },
      { tool: "ask_eoi_interest", friendly: "eoi_interest", envKey: "EOI_INTEREST" },
    ];
    for (const def of templatedDefs) {
      const copy = TEMPLATED_PICKER_COPY[def.tool][lang];
      out.push({
        friendly_name: `${def.friendly}_${lang}`,
        language: lang,
        variables: { "1": "Marina Gate 1" },
        types: {
          "twilio/quick-reply": {
            body: copy.templateBody,
            actions: copy.actions.map((a) => ({ id: a.id, title: a.title })),
          },
        },
        envKey: def.envKey,
        pickerLang: lang,
      });
    }
    // Viewing date/time slot pickers: items are per-send variables; only the
    // body and the list button change per language.
    for (const slot of ["date", "time"] as const) {
      const body =
        slot === "date"
          ? SLOT_PICKER_COPY.ask_viewing_date[lang].body
          : SLOT_PICKER_COPY.ask_viewing_time[lang].body;
      for (let count = 1; count <= 7; count++) {
        const items: Array<Record<string, string>> = [];
        const variables: Record<string, string> = slot === "time" ? { date_label: "the day" } : {};
        for (let i = 1; i <= count; i++) {
          items.push({ id: `{{${i}id}}`, item: `{{${i}title}}`, description: `{{${i}desc}}` });
          variables[`${i}id`] = `${slot}_${i}`;
          variables[`${i}title`] = `${slot} ${i}`;
          variables[`${i}desc`] = "";
        }
        out.push({
          friendly_name: `viewing_${slot}_picker_${count}_${lang}`,
          language: lang,
          variables,
          types: { "twilio/list-picker": { body, button: LIST_BUTTON[lang], items } },
          envKey: `VIEWING_${slot.toUpperCase()}_PICKER_${count}`,
          pickerLang: lang,
        });
      }
    }
  }
  return out;
}

interface ListedContent {
  sid: string;
  friendly_name: string;
}

async function listExistingContent(): Promise<ListedContent[]> {
  const out: ListedContent[] = [];
  let url: string | null = `${CONTENT_BASE}/Content?PageSize=50`;
  while (url) {
    const resp = await fetch(url, { headers: { Authorization: AUTH } });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Twilio list Content failed: ${resp.status} ${body}`);
    }
    const json = (await resp.json()) as {
      contents?: ListedContent[];
      meta?: { next_page_url?: string };
    };
    if (json.contents) out.push(...json.contents);
    url = json.meta?.next_page_url ?? null;
  }
  return out;
}

async function createContent(t: ContentTemplate): Promise<string> {
  const resp = await fetch(`${CONTENT_BASE}/Content`, {
    method: "POST",
    headers: { Authorization: AUTH, "Content-Type": "application/json" },
    body: JSON.stringify(t),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Twilio create Content '${t.friendly_name}' failed: ${resp.status} ${body}`);
  }
  const json = (await resp.json()) as { sid: string };
  return json.sid;
}

(async () => {
  console.log("Listing existing Twilio Content templates...");
  const existing = await listExistingContent();
  const existingByName = new Map(existing.map((c) => [c.friendly_name, c.sid]));

  const results: Array<{ name: string; sid: string; created: boolean }> = [];
  for (const t of templates) {
    const found = existingByName.get(t.friendly_name);
    if (found) {
      console.log(`  ✓ reused  ${t.friendly_name}  ${found}`);
      results.push({ name: t.friendly_name, sid: found, created: false });
      continue;
    }
    const sid = await createContent(t);
    console.log(`  + created ${t.friendly_name}  ${sid}`);
    results.push({ name: t.friendly_name, sid, created: true });
  }

  // Arabic + Hindi variants, one Content template per picker per language.
  const overlays: Record<"ar" | "hi", Record<string, string>> = { ar: {}, hi: {} };
  let variantsCreated = 0;
  let variantsReused = 0;
  for (const v of localizedPickerVariants()) {
    const found = existingByName.get(v.friendly_name);
    let sid: string;
    if (found) {
      sid = found;
      variantsReused++;
      console.log(`  ✓ reused  ${v.friendly_name}  ${sid}`);
    } else {
      const { envKey: _e, pickerLang: _l, ...template } = v;
      sid = await createContent(template);
      variantsCreated++;
      console.log(`  + created ${v.friendly_name}  ${sid}`);
    }
    overlays[v.pickerLang][v.envKey] = sid;
  }

  console.log("\nAdd these to your .env:");
  console.log("");
  for (const r of results) {
    const envName = `TWILIO_CONTENT_SID_${r.name.toUpperCase()}`;
    console.log(`${envName}=${r.sid}`);
  }
  console.log("");
  console.log(`TWILIO_CONTENT_SIDS_AR=${JSON.stringify(overlays.ar)}`);
  console.log(`TWILIO_CONTENT_SIDS_HI=${JSON.stringify(overlays.hi)}`);
  console.log("");
  console.log(
    `Done. Created ${results.filter((r) => r.created).length + variantsCreated}, reused ${results.filter((r) => !r.created).length + variantsReused}.`,
  );
})();
