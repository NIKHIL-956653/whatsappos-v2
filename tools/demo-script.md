# Demo dress-rehearsal script — 5 scenarios in under 6 minutes

> **Superseded by [docs/demo-runbook.md](../docs/demo-runbook.md)** (2026-05-07).
> The newer runbook reflects the May 7 bot-behavior changes (no auto-proposed
> times, new welcome wording, HUMAN-first escalation, implicit consent on
> substantive intent). This file is kept for historical context only.

This is the script for the May-14 dress rehearsal of the pilot 1 demo. Sai
runs it solo on his phone, on cellular, in front of a Dubai broker. Before
recording or running live, do **two** clean run-throughs from a fresh
brokerage state.

## Pre-flight (do once, ≤2 min)

```sh
# 1. Tunnel up
ngrok http 8080
# Copy the https URL.

# 2. Twilio webhook URL = <ngrok>/twilio/inbound, HTTP POST.
# 3. Slack interactivity URL = <ngrok>/slack/action.
# 4. Slack slash commands URL = <ngrok>/slack/commands.

# 5. Reset state
set -a && source .env && set +a
psql "$DATABASE_URL" <<SQL
DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001');
DELETE FROM viewings WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM viewing_confirmations WHERE viewing_id NOT IN (SELECT id FROM viewings);
DELETE FROM leak_events WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM cost_tracking WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM follow_up_queue WHERE conversation_id NOT IN (SELECT id FROM conversations);
DELETE FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM leads WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
UPDATE brokerages SET ai_paused = false, ai_paused_reason = NULL, ai_paused_at = NULL WHERE id = '00000000-0000-0000-0000-000000000001';
UPDATE listings SET status = 'active' WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
SQL

# 6. Re-seed listings + agents (idempotent)
bun run tools/seed-demo.ts

# 7. Boot api + worker
RAILWAY_PUBLIC_URL=https://<ngrok>.ngrok-free.app bun run apps/api/src/index.ts &
bun run apps/worker/src/index.ts &
```

Confirm `/health` returns 200 from the ngrok URL.

## Scene 1 — English happy path (00:00 → 01:30)

**Patter:** "This is a real WhatsApp number. I'm sending a real message that
will hit a real backend. Watch the bot."

1. **Sai's phone:** type `Hi` to the Twilio sandbox number → send.
2. **Beat:** ~5s. Welcome menu arrives.
3. **Sai's phone:** type `1` → send.
4. **Beat:** ~10s. Bot greets and starts qualifying.
5. **Sai's phone:** type `Looking for a 2BR in Marina around 2.5M, can I view
   Sunday at 5pm?` → send.
6. **Beat:** ~15s. Bot replies with Marina Gate 1 + Marina Gate 2 + asks
   Layla to confirm. _The bot didn't auto-book — that's the H3 fallback
   chain doing its job._
7. **Slack:** point at the DM you receive (you set Layla's slack_user_id
   to your own). Tap **Confirm**.
8. **Sai's phone:** confirmation arrives within ~5s.

**Patter:** "From inbound to confirmed viewing in about 70 seconds, with
the human still in the loop."

## Scene 2 — Arabic conversation (01:30 → 02:30)

**Patter:** "Layla speaks Arabic. So does the bot."

1. **Sai's phone:** type `مرحبا` → send.
2. **Beat:** ~5s. Welcome menu (could be in English; that's the placeholder
   template — point this out).
3. **Sai's phone:** type `1` → send.
4. **Beat:** ~10s. Bot responds in Arabic.
5. **Sai's phone:** type `أبحث عن شقة بغرفتي نوم في مارينا` → send.
6. **Beat:** ~15s. Bot replies in Arabic with Marina listings.

**Patter:** "Multilingual on day one. No fine-tuning. Just Sonnet 4.6."

## Scene 3 — Negotiation → escalate (02:30 → 03:30)

**Patter:** "Now watch the guardrails. The bot won't negotiate price."

1. **Sai's phone:** type `Hi` → send.
2. **Beat:** ~5s. Welcome menu.
3. **Sai's phone:** type `1` → send.
4. **Beat:** ~10s. Bot greets.
5. **Sai's phone:** type `Will the seller of Marina Gate 2 accept 2.2M?` → send.
6. **Beat:** ~10s. Bot deflects to a human.
7. **Slack:** open `#leads-test` and point at the escalation alert that
   just landed.

**Patter:** "It detected price negotiation as out-of-scope and escalated.
No invented offer, no commission talk."

## Scene 4 — STOP → opt-out (03:30 → 04:30)

**Patter:** "Compliance. STOP works in any language."

1. **Sai's phone:** type `Hi` → send.
2. **Beat:** ~5s. Welcome menu.
3. **Sai's phone:** type `STOP` → send.
4. **Beat:** ~5s. Opt-out ack arrives.
5. **Sai's phone:** type `Hi again` → send.
6. **Beat:** ~10s. **Nothing arrives.** That's the test — the bot is
   silent.
7. **Supabase SQL Editor:** run
   `SELECT phone, opted_out FROM leads ORDER BY created_at DESC LIMIT 1;`
   — opted_out = true.

**Patter:** "RERA, GDPR, Twilio TOS — all of them require this. We have it."

## Scene 5 — Dashboard walk-through (04:30 → 06:00)

**Patter:** "Here's the broker's view."

1. Open `<ngrok>/dashboard/dubai-sky-realty` on the phone.
2. Walk through the cards top-to-bottom:
   - Leak rate (the headline metric)
   - Leads today
   - Viewings today
   - Escalations
   - AI cost today
3. Point at the 14-day trend chart.
4. Open Slack `#leads-test` — show the daily report from earlier in the
   day (run `bun run tools/run-daily-report.ts` before the demo to make
   sure there's a fresh card).

**Patter:** "All of this is rendered server-side from the same Supabase
the bot writes to. No syncing, no spreadsheet, no manual exports. By
day 28 of the pilot, this dashboard either shows leak rate down by 30%
versus the baseline, or you get a refund."

## End — close (06:00)

**Patter:** "That was 6 minutes of demo. Pilot 1 starts the day after we
sign. Pricing is on the leave-behind. Questions?"

## Recording the backup video

In case Twilio sandbox or Anthropic has a hiccup mid-demo:

1. Run a clean dress rehearsal (above).
2. Screen-record the phone with QuickTime (`File → New Movie Recording →
   choose iPhone as camera`).
3. Save as `demo-backup-2026-05-14.mp4` in `~/whatsappOS/demo-recordings/`.
4. Test the playback BEFORE the demo. If anything goes sideways live,
   open the recording and narrate over it.
