# Client onboarding playbook

> **What this is.** The step-by-step procedure for taking a new Dubai brokerage from "interested broker" to "first lead flowing through a live WhatsApp OS deploy." One copy of this file goes into the handbook; another lives in the repo so engineers pulling fresh clones know how to spin up a new client.
>
> **Who this is for.** Two audiences: (1) Sai or an Autometa engineer doing the on-the-ground onboarding, and (2) the broker on the other side, who needs to know what we need from them and roughly when.
>
> **What it is NOT.** A sales playbook. By the time you're using this doc, the pilot agreement is signed and you're configuring the build. Sales motion lives in `dubai-go-to-market.md`.

---

## The model

Per **locked design decision #7** (CLAUDE.md): each new client is a **fresh deploy** — own Railway project, own Supabase project, own Twilio number — through ~5 paying clients, then re-evaluate. This means each onboarding is mostly a config + provision exercise. Code is shared via the same repo on `main`; per-client state lives in env vars + one `brokerages` row in their own Supabase.

**Realistic onboarding effort:** 2-3 hours of Autometa time + 30-60 min of broker time, spread across 24-48 hours (mostly Meta approval wait).

---

## Phase 0 — Intake (broker side, before any Autometa work)

Ship the broker this checklist as soon as the pilot agreement is signed. Most brokers can fill it in under 30 minutes.

### What we need from the broker

**Brokerage identity**
- Legal brokerage name (exact spelling, both English and Arabic if available)
- Preferred dashboard slug (lowercase, hyphens — e.g. `dubai-sky-realty`). We'll use this as the URL slug AND the portal-inbound email slug.
- RERA broker license number (the brokerage's license)
- Brokerage's office address + main phone

**Operations**
- Working hours (start + end, local time)
- Working days (Dubai default: Sun–Thu + Sat; Friday off)
- Timezone (default: `Asia/Dubai`)
- Default language for outbound when language is undetected — `en`, `ar`, or `hi`
- Preferred notification channel — `whatsapp` (recommended; new default) or `slack` (legacy, for brokers already on Slack)

**Customer-facing comms**
- Brokerage's customer-facing WhatsApp Business number (this becomes the Twilio sender)
- Are they already on the Twilio WhatsApp Business sandbox, or do we need to provision a new number?

**Agent roster** (per agent, repeat as needed)
- Full name
- Personal WhatsApp phone (this is where viewing-confirm DMs will land once notification_channel='whatsapp')
- Email
- Languages they speak (subset of `en`, `ar`, `hi`)
- Whether they're active (currently selling) or on leave
- (Optional) Slack member ID if notification_channel='slack' or 'both'

**Inventory**
- CSV export of all active listings from their current CRM (PropSpace, MasterKey, MyCRM, etc.). We'll bulk-import via `/dashboard/<slug>/listings/import`. See "Listing CSV import" section below for the required + optional columns.
- For each listing, the **Trakheesi permit number** if they have it. Required by DLD for property advertisements; nullable in our schema so missing values gracefully degrade (bot still describes the listing).

**Lead sourcing** (for portal email-bridge)
- Bayut account email + password (so we can together set up the auto-forward rule from their Bayut inbox to our Postmark address)
- Property Finder account email + password (same)
- Dubizzle account email + password (same)
- Any other portals they advertise on

**Off-plan inventory** (optional — only if they sell off-plan)
- List of off-plan projects they have allocation in, with: project name, developer, area, starting price, bedroom options, expected completion date, payment plan summary, brochure PDF URL or file
- Per off-plan project: any specific developer EOI form requirements

**Calendar**
- Google Workspace account that will host the brokerage's viewings calendar
- Calendar ID (the calendar you'd like the bot to read/write to — often the owner's primary calendar or a dedicated "Viewings" calendar)
- Permission for Autometa to OAuth into the calendar (we do this with you live on a call)

**Mortgage advisor** (optional — only if broker has a referral partner)
- Mortgage advisor's name
- Mortgage advisor's WhatsApp phone
- One-line intro the bot can use ("Khalid handles all our buyer mortgages — fluent in EN/AR.")

**Compliance**
- Any custom RERA disclosure wording the broker wants appended to first messages
- Any sensitive areas / phrases / topics the broker explicitly does NOT want the bot to discuss
- AED daily AI spend ceiling the broker is comfortable with (default $10/day; bot pauses when hit)

### How we collect

For pilot 1, a single Google Form with the above fields works. By pilot 5, we'll have a self-serve onboarding wizard in the dashboard (`brokerages` insert + agents seeding + listings import + calendar OAuth). For now: form + 1-hour kickoff call to fill any gaps.

---

## Phase 1 — Autometa-side provisioning (~1 hour)

Done by Sai or an Autometa engineer once Phase 0 intake is back. Each step has a checkbox so the engineer can run through this list during the onboarding call.

### 1. Railway project (~5 min)

- [ ] In Railway, clone the existing `whatsappos` project: New Project → "Start from a template" → pick the existing prod project → name `whatsappos-<broker-slug>`. Region: `asia-southeast1` (Singapore) for the ~200ms latency win to Dubai.
- [ ] Connect the GitHub repo `Autometa-AI/whatsappOS` to the new Railway project. Auto-deploy from `main`.
- [ ] Leave deploys paused until env vars + Supabase are wired.

### 2. Supabase project (~10 min)

- [ ] In Supabase, create a new project: name `whatsappos-<broker-slug>`. Region: Frankfurt (matches existing).
- [ ] Wait for provisioning (~3 min).
- [ ] Copy: project URL, anon key, service role key, database connection string (Transaction pooler URL).
- [ ] Run all migrations against the new project. Easiest: use the Supabase MCP `apply_migration` tool, applying `packages/db/migrations/*.sql` in order. Or via Supabase Studio SQL editor, paste each file. As of this writing there are 11 migrations (0000-0011) plus a few descriptively-named ones.
- [ ] Seed message templates: `bun run tools/seed-demo.ts` — this seeds the demo brokerage; modify the brokerage_id constant in the script to match this client's brokerage_id, OR run the SQL directly.

### 3. Twilio number (~15 min)

Two options, pick based on broker preference:

**Option A — Subaccount under Autometa's master Twilio account (recommended).** Sai stays the billed party; the broker doesn't need a Twilio account. We provision a new WhatsApp sender under our master.
- [ ] In Twilio Console, create a subaccount named `whatsappos-<broker-slug>`. Note the subaccount SID + auth token.
- [ ] Request a WhatsApp Business sender for this subaccount. Use the broker's existing customer-facing WhatsApp number (Twilio will verify it via SMS or call to the broker). 3-5 days for Twilio review if production; instant if sandbox.

**Option B — Broker's own Twilio account.** Broker keeps direct billing; we get API credentials.
- [ ] Broker creates a Twilio account in their name, applies for WhatsApp Business sender.
- [ ] Broker shares: account SID + auth token + WhatsApp from number.

Either way, end state: we have `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_WHATSAPP_FROM` for this brokerage's Railway deploy.

### 4. Twilio Content templates (~5 min + 24-48h Meta queue)

- [ ] In your local repo on a fresh clone with the new Twilio creds in `.env`, run:
  ```
  bun run tools/setup-twilio-content.ts
  ```
  This creates ~30 Twilio Content templates (welcome menu, pickers, viewing reminders, EOI picker, intent picker, operator notifications, mortgage handoff — see `tools/setup-twilio-content.ts` for the full list) and submits each for Meta approval.
- [ ] Wait 24-48h. Meta approves them in parallel.
- [ ] When Twilio surfaces the approved Content SIDs (HX...), write each into Railway env vars. The script prints the env var names; copy-paste verbatim.

### 5. Postmark inbound (one-time per Autometa deployment, ~15 min)

Done ONCE per Autometa-AI as a company (not per broker). Skip if already done.

- [ ] Sign up at postmarkapp.com → create Server "WhatsApp OS Inbound".
- [ ] In Server settings → Inbound, set the webhook URL to:
  `https://<USER>:<PASS>@<this-broker-railway-url>/portal-inbound`
  where `<USER>/<PASS>` are random strings.
  > **Note:** if each client has their own Railway deploy, the webhook URL is per-deploy. So Postmark needs ONE Server per broker (or one shared Server with rules that route by To-address — but per-broker Server is simpler).
- [ ] Add MX record on `in.autometa-ai.com` → `inbound.postmarkapp.com` priority 10. In Cloudflare / your DNS host.
- [ ] Set `POSTMARK_INBOUND_WEBHOOK_USER` / `_PASS` in Railway env to match step 2.

For each new broker, just provision a Postmark Server pointing at THEIR Railway URL, OR use the same Server for all brokers (the inbound-address-based routing per `leads-<broker-slug>@in.autometa-ai.com` already handles per-broker routing).

### 6. Calendar OAuth (~10 min — live with broker)

- [ ] Broker opens `https://<their-railway-url>/dashboard/<broker-slug>/settings/google-oauth/start`.
- [ ] Broker grants Google Calendar read+write permission to the Autometa OAuth app.
- [ ] Verify in dashboard that `brokerages.google_calendar_id` is populated and a test event reads cleanly.

### 7. Insert the brokerage row + seed agents + listings (~20 min)

- [ ] In Supabase Studio SQL editor or via Drizzle, insert the brokerages row. Required fields populated from Phase 0 intake. Critical fields per intake:
  ```sql
  INSERT INTO brokerages (
    name, slug, twilio_phone_number,
    rera_permit, business_hours_start, business_hours_end, business_days,
    timezone, default_language, consent_mode,
    broker_phone, daily_anthropic_spend_cap_usd,
    portal_inbound_slug, portal_auto_message,
    notification_channel,
    mortgage_partner_name, mortgage_partner_phone, mortgage_partner_intro,
    google_calendar_id
  ) VALUES (...);
  ```
- [ ] Insert one `agents` row per agent (name, phone, email, languages array, active=true).
- [ ] Run the listing CSV import: open `/dashboard/<broker-slug>/listings/import`, upload broker's CSV. Dry-run first to catch errors; commit when clean.
- [ ] (Optional) Seed off-plan projects via `/dashboard/<broker-slug>/off-plan` — manual entry or future CSV import.

### 8. Portal email-bridge wiring (~15 min — live with broker)

This unlocks Bayut/PF/Dubizzle lead ingestion.

- [ ] In `/dashboard/<broker-slug>/settings`, confirm the "Portal lead ingestion" section shows `leads-<broker-slug>@in.autometa-ai.com`. If empty, click Save once — the slug auto-provisions from the brokerage's slug.
- [ ] Live with broker, set up auto-forward rules in their email client:
  - Gmail: Settings → Forwarding → Add forwarding address → `leads-<slug>@in.autometa-ai.com`. Verify. Create filter: from `@bayut.com` OR `@propertyfinder.ae` OR `@dubizzle.com` → forward.
  - Outlook: Mail → Rules → New → Define a filter on the same domains → forward.
- [ ] Have broker forward you a test Bayut lead email (or any portal email) → verify it lands in `portal_lead_intakes` table within 30 seconds.
- [ ] (Once portal Day 3+ parsers ship) Confirm the WhatsApp auto-response fires within 30s to the test lead.

### 9. Verify end-to-end on real phone (~15 min)

The "demo" route now is `/chat` (browser-based) but for real onboarding, send a real WhatsApp:

- [ ] From a personal phone, WhatsApp the brokerage's Twilio number. Confirm welcome menu arrives.
- [ ] Tap "Chat with AI now" — confirm transaction-type picker arrives.
- [ ] Tap "Buy a ready property" — confirm intent picker arrives.
- [ ] Tap "Live in it" — confirm bot proceeds to area/budget/bedrooms qualification.
- [ ] Complete qualification → confirm `get_matching_listings` returns the broker's actual listings → confirm bot proposes a viewing.
- [ ] If `notification_channel='whatsapp'`, confirm the assigned agent receives the viewing-confirm template on THEIR phone.
- [ ] Agent taps Confirm → confirm lead gets "Confirmed" message on WA.
- [ ] If `notification_channel='slack'`, confirm Slack DM arrives at the agent's Slack with the buttons.

### 10. Hand off to broker (~5 min)

- [ ] Share dashboard URL: `https://<railway-url>/dashboard/<broker-slug>/`.
- [ ] Create the broker's admin login at `/dashboard/<broker-slug>/members` (admin role).
- [ ] Walk them through the dashboard live: Leads list, conversation thread, AI pause toggle, settings, EOI page, listings import.
- [ ] Set up weekly check-in (per pilot 1 free-month terms).

---

## Phase 2 — Pilot 1 watch (first 30 days)

Once Phase 1 is live, the broker is on the free 30-day pilot per `dubai-go-to-market.md`.

### What we monitor

- `/dashboard/<broker-slug>/activity` — audit log of significant events (PII deletion requests, AI auto-pause, cap hits)
- Sentry alerts (errors only)
- Cost-alert cron (if Anthropic spend spikes >3× the 7-day rolling average)
- Daily-report cron (sends a WhatsApp summary to broker_phone every morning)

### Weekly feedback call

Per pilot agreement, weekly 30-min call with the broker. Topics:
- Conversations the bot handled well (request a specific example to use in marketing)
- Conversations the bot handled poorly (we patch the prompt or the data)
- Features the broker wants we don't have
- Net Promoter Score after week 4

### When to charge

Day 30 of the pilot: invoice the broker $400/month flat per `dubai-go-to-market.md`, 6-month commit. If they don't sign, archive the data per their request (PII deletion flow exists in code) and close the deploy.

---

## Common issues + troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Welcome message doesn't arrive | TWILIO_WHATSAPP_FROM not set, or sandbox not joined | Check env, ask the test phone to text the sandbox join code if applicable |
| Bot replies in English to Arabic lead | `detectLanguage` Haiku misfire or `preferred_language` not yet set | Check `leads.preferred_language` in DB; force-set via SQL while debugging |
| Viewing confirm not arriving on agent's phone | `notification_channel='whatsapp'` set but Meta hasn't approved `agent_viewing_confirm` template, OR agent.phone is missing | Check `/status` audit log for `wa_template_sid_missing`; fill in agent phone |
| Portal email-bridge: forwarded email doesn't create a lead | DNS MX record not propagated yet, OR broker's forwarding rule misconfigured | Wait 5 min for DNS, check Postmark inbound logs |
| Listings show in dashboard but bot says "no matches" | Listing CSV imported but `area` field doesn't match how lead phrases it (case-sensitive in some places) | Check exact `area` value in DB; bot does case-insensitive ILIKE in get_matching_off_plan but exact lower in get_matching_listings — fix in CSV or SQL |
| Bot describes a listing but skips Trakheesi | Listing's `trakheesi_permit` field is null | Add Trakheesi number in `/dashboard/<slug>/listings/<id>/edit` |
| Off-plan brochures don't send | Brochure URL not publicly accessible or >16MB | Re-host PDF (Supabase Storage works), make URL public, retry |
| Dashboard 500s | Likely a migration didn't run on this brokerage's Supabase | Compare `_supabase_migrations` table with `packages/db/migrations/` directory, apply missing ones via Supabase MCP |

---

## After 5 paying clients — re-evaluate the model

Per locked decision #7: at 5 paying clients, we evaluate multi-tenant + RLS. The build cost is ~1-2 weeks for proper RLS policies; the unlock is "1 Railway + 1 Supabase serves all clients" + a self-serve onboarding wizard. The trigger to actually do it: when a 6th client costs more than the multi-tenant build amortized over 12 months of margins.

Until then, keep this playbook in sync with the per-deploy reality.
