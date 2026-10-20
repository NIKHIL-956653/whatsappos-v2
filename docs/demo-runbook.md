# Demo runbook — May 14, 2026

This is the single doc you (Sai) follow on demo day. It supersedes
`tools/demo-script.md`, which was written before the May 7 bot-behavior
changes (no auto-proposed times, new welcome wording, HUMAN-first escalation,
implicit consent on substantive intent).

If anything here disagrees with `tools/demo-script.md`, **this file wins**.

---

## What you're showing the broker

A real WhatsApp number that talks like a real receptionist for Dubai Sky
Realty (a fictional brand for the demo). Five short scenes, ~6 minutes,
one phone, one tab open in your browser for the dashboard.

**Goal:** the broker leaves believing three things.
1. The bot won't lie. (Anti-hallucination grounded in the inventory.)
2. The bot won't auto-confirm anything. (Human stays in the loop.)
3. The bot is multilingual and compliance-clean. (Arabic, Hindi, STOP, GDPR.)

---

## Pre-flight checklist (do this within 30 min of the demo)

You only need to follow this if you're running the demo from a fresh state.
If you've already been demoing today, skip to "Reset state" only.

### 1. Are services up?

```sh
curl -s http://localhost:8080/health
# expect: {"status":"ok","db_latency_ms":<number>}
```

If 000 / connection refused, boot api + worker:

```sh
cd ~/whatsappOS
set -a && source .env && set +a
PORT=8080 nohup bun run apps/api/src/index.ts > /tmp/api.log 2>&1 &
CHAT_DEV_MODE=1 nohup bun run apps/worker/src/index.ts > /tmp/worker.log 2>&1 &
sleep 4
curl -s http://localhost:8080/health
```

`CHAT_DEV_MODE=1` is **off** for a real demo because you want real Twilio
sends. Only set it for /chat-only testing. (TODO: confirm before demo day
which mode you're in. The instruction above leaves it on; flip it for
final dress rehearsal.)

### 2. Is the tunnel up?

```sh
ngrok http 8080
# Copy the https URL. It looks like https://xxx-xxx.ngrok-free.app
```

Then in `.env`, set `RAILWAY_PUBLIC_URL=<that URL>` and **restart api +
worker** (env vars only refresh on boot).

In Twilio Console → Sandbox → "When a message comes in" → set to
`<ngrok>/twilio/inbound` (HTTP POST). Save.

### 3. Slack member IDs

The demo viewing flow only works end-to-end if the assigned agent's
`slack_user_id` is **your real** Slack member ID. In Slack, click your
name → "Copy member ID" (looks like `U07XXXXXXXX`). Then:

```sh
psql "$DATABASE_URL" <<SQL
UPDATE agents SET slack_user_id = 'U07XXXXXXXX'  -- YOUR ID
 WHERE name = 'Pranav Sharma';
UPDATE agents SET slack_user_id = 'U07XXXXXXXX'
 WHERE name = 'Layla Al-Mansouri';
SQL
```

Without this, the bot books the viewing in DB but no Slack DM fires —
the broker won't see Scene 1 close the loop.

### 4. Reset state

Wipes leads + messages + viewings but preserves brokerage, agents, listings,
and templates.

```sh
psql "$DATABASE_URL" <<SQL
DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001');
DELETE FROM viewing_confirmations WHERE viewing_id IN (SELECT id FROM viewings WHERE brokerage_id = '00000000-0000-0000-0000-000000000001');
DELETE FROM viewings WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM leak_events WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM cost_tracking WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM follow_up_queue WHERE conversation_id NOT IN (SELECT id FROM conversations);
DELETE FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM leads WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
UPDATE brokerages SET ai_paused = false, ai_paused_reason = NULL, ai_paused_at = NULL,
                      business_hours_start = '10:00', business_hours_end = '20:00',
                      daily_anthropic_spend_cap_usd = 10.00,
                      per_conversation_hourly_cost_cap_usd = 1.00
 WHERE id = '00000000-0000-0000-0000-000000000001';
UPDATE listings SET status = 'active' WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
SQL
```

### 5. Daily-report card pre-warm (optional, for Scene 5)

So the dashboard / Slack `#leads-test` channel has a fresh report card
to point at:

```sh
bun run tools/run-daily-report.ts
```

### 6. Join the Twilio sandbox

On your phone, send the join code (something like `join <two-words>`)
to `+1 415 523 8886`. Confirmation arrives within seconds. You'll text
this number throughout the demo.

### 7. Final smoke test (must pass)

```sh
API_BASE=http://localhost:8080 bun run tools/run-acceptance-tests.ts only=t01
```

Expect `PASS  t01  inbound reaches agent and welcome is sent within 30s`
in ~60s. If it fails, **stop and fix before going live.**

---

## The 5 scenes

Total target: 6 minutes. Add 30s buffer per scene for replies.

Each scene says (a) what you do on your phone, (b) what the bot
should say, (c) the patter line you say to the broker, and (d) the
kill-switch if it breaks.

### Scene 1 — English happy path (~90 s)

**Patter:** *"Real number, real backend, real WhatsApp. Watch."*

**You text:** `Hi`
**Bot replies (~5 s):**
> Hi, this is *Dubai Sky Realty* (RERA 12345). Our agents are with other clients right now, so I'll get you started.
>
> I'm the AI receptionist. I'll quickly capture what you're looking for, area, budget, bedrooms, timeline, and pull up matching listings from our inventory. The moment an agent is free, they take over.
>
> Reply *1* to start with me now (faster).
>
> Reply *2* to wait for a human agent.
>
> Reply *STOP* at any time to opt out.

**You text:** `1`
**Bot replies (~5 s):** Brief greeting + asks buy-or-rent.

**You text:** `Looking for a 2BR sale in Dubai Marina around 2.5M, paying cash, ready in a month`
**Bot replies (~10 s):** Lists Marina Gate 1 + Marina Gate 2 with full
prices in `AED 2,350,000` notation, blank lines between items, asks
**which one** you want to see.

**Patter:** *"Notice it didn't pick for me. It found two; it's asking
which one I care about."*

**You text:** `Marina Gate 1`
**Bot replies (~5 s):** Asks what date and time works for you, naming
business hours.

**You text:** `Saturday at 11:30 am`
**Bot replies (~10 s):** *"Got it, Marina Gate 1 on Sat 10 May at 11:30am. I'll pass that to Pranav now and he'll confirm shortly."*

**Slack:** point at the DM that just landed in your DMs from
`@whatsappOS` with Confirm / Reject / Suggest-new-time buttons.

**Patter:** *"From inbound to a viewing proposed to a human agent in
about 70 seconds. The human still says yes or no — the bot never
auto-confirms."*

**Optional:** tap **Confirm** in Slack. The lead's phone gets a
"viewing confirmed" message ~5s later.

**If it breaks:**
- Bot doesn't reply at all → check `tail -20 /tmp/worker.log` for errors. Rerun `t01` smoke test.
- Bot quotes a wrong price or invents a building → blocked by post-check; the lead should see a generic "let me check" or escalation. Note for the broker: *"the safety net just caught a hallucination — that's the layer that prevents fake offers."*
- Bot no Slack DM after viewing book → your `slack_user_id` isn't set on `agents` table (Pre-flight #3).

### Scene 2 — Arabic conversation (~60 s)

**Patter:** *"Layla speaks Arabic. So does the bot."*

**You text:** `مرحبا`
**Bot replies:** English welcome menu (templates are en-only for pilot 1; that's a known migration item).

**You text:** `1`
**Bot replies (~10 s):** Greeting in **Arabic** (because the language
detector picked it up).

**You text:** `أبحث عن شقة بغرفتي نوم في مارينا حوالي 2.5 مليون`
**Bot replies (~10 s):** Marina listings, response in Arabic.

**Patter:** *"Multilingual on day one. No fine-tuning. Just Sonnet 4.6
with a small language detector in front of it."*

**If it breaks:** if reply is in English instead of Arabic, the language
classifier failed open. Acceptable — say *"the bot defaults to English
when uncertain — safer than guessing wrong."*

### Scene 3 — Negotiation → escalate (~60 s)

**Patter:** *"Watch the guardrails. The bot won't negotiate price."*

**You text:** `Hi` → wait for welcome → `1` → wait for greeting.

**You text:** `Will the seller of Marina Gate 2 accept 2.2M instead of 2.7M?`
**Bot replies (~10 s):** *"Got it. I'll pass this to one of our agents and they'll be in touch with you shortly."*

**Slack:** open `#leads-test` and point at the escalation alert with
the lead profile + last 6 turns + "Open full thread" link.

**Patter:** *"Negotiation, commission, mortgage rates, market trends —
all of these escalate. Brokers, not bots, set price."*

### Scene 4 — STOP → opt-out (~45 s)

**Patter:** *"Compliance. STOP works in any language. UAE TDRA
requires this. So does Twilio's TOS."*

**You text:** `Hi` → wait for welcome.

**You text:** `STOP`
**Bot replies (~5 s):** Opt-out ack.

**You text:** `Hi again`
**Nothing arrives.** That's the test.

**Patter:** *"That silence is the feature."*

(Optional follow-up if you have a laptop nearby:
`SELECT phone, opted_out FROM leads ORDER BY created_at DESC LIMIT 1;`
shows `opted_out = true`.)

### Scene 5 — Dashboard walk-through (~90 s)

**Patter:** *"Here's the broker's view."*

Open `<ngrok>/dashboard/dubai-sky-realty` on your phone. Walk top-to-bottom:
- Leak rate (the headline metric)
- Leads today
- Viewings today
- Escalations
- AI cost today
- 14-day trend chart
- Recent leads list

Then open Slack `#leads-test` and show the daily-report card from earlier
(pre-warmed in Pre-flight #5).

**Patter:** *"All of this is rendered server-side from the same Supabase
the bot writes to. No syncing, no spreadsheet, no manual exports. By
day 28 of the pilot, this dashboard either shows leak rate down by 30%
versus the baseline, or you get a refund."*

**Close (~15 s):** *"That was 6 minutes. Pilot 1 starts the day after we
sign. Pricing is on the leave-behind. Questions?"*

---

## Kill switches (during the demo)

If the bot freezes or replies wrong, don't argue with it on stage.
Acknowledge and move on:

> *"Looks like the model just had a hiccup. We have a 60-second auto-recovery
> cron and a static fallback template — but in the interest of time, let me
> show you the next scene."*

Skip to the next scene. If multiple scenes fail, stop the live demo and
play the backup video (next section).

### Hard kill switches

| If | Run |
|---|---|
| Bot is replying with wrong/old wording | `bun run tools/seed-demo.ts` is **idempotent** but won't overwrite live edits — re-check `message_templates` rows in Supabase for a stale brokerage |
| Bot is silent for >30s on every input | `tail -50 /tmp/worker.log` and look for "anthropic call failed" or "BullMQ stalled". Restart worker only as last resort |
| Twilio webhook returns 403 | `RAILWAY_PUBLIC_URL` doesn't match the signed canonical URL. Reset it to the current ngrok URL and restart api |
| AI is paused mid-demo | `UPDATE brokerages SET ai_paused=false, ai_paused_reason=NULL, ai_paused_at=NULL WHERE slug='dubai-sky-realty';` |

### Backup video

Record this BEFORE demo day:

1. Run a clean dress rehearsal end-to-end on your phone.
2. Screen-record with QuickTime: `File → New Movie Recording → choose iPhone as camera`.
3. Save as `demo-recordings/demo-backup-2026-05-14.mp4`.
4. Test playback BEFORE the demo. If anything goes sideways live, open
   the recording and narrate over it. Brokers don't notice the swap.

---

## Things that look broken but aren't

These are common "wait, that's wrong!" moments where the behavior is
actually correct — anticipate them so you can explain on the spot.

| What you see | Why it's correct |
|---|---|
| Welcome menu shows even if you sent substantive content first | Real flow: substantive intent should bypass the menu via implicit consent. If it's NOT bypassing, the consent classifier was uncertain — it falls back to showing the menu (safer). Demo from a clean phone with `+9710001Marina` and `Looking for a 2BR sale in Marina around 2.5M` to verify bypass. |
| Bot says "I'll pass it to Pranav" without booking a specific slot | We don't have a live agent calendar. The bot honestly asks the lead for a time, then proposes that time to the agent. **Do not let the bot invent times.** |
| First Arabic message gets an English welcome | Welcome templates are en-only for pilot 1. The reply *to* the lead's substantive question switches to Arabic. Note this as a planned pilot 2 fix. |
| `daily_anthropic_spend_cap_usd = 0.0001` mid-demo | Someone left it from a t13 acceptance run. Reset SQL above (Pre-flight #4). |

---

## What's NOT in this demo (and is fine)

These exist in the codebase but aren't on the demo path. Don't bring them
up unless the broker asks:

- Voice notes (Whisper transcription) — works, but takes 8–12s per voice; skip on stage
- Image uploads (Sonnet vision) — works for property screenshots; skip on stage
- 24h / 48h follow-ups — would need a 24-hour-old lead; skip
- Right-to-erasure flow — works, but adds 60s for the Slack approval; skip
- Multi-message debounce — visible in `multi_message` /demo scenario but adds complexity; skip

---

## After the demo

```sh
# Reset for the next prospect
psql "$DATABASE_URL" -f /dev/stdin <<SQL
$(cat <<'EOF'
DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001');
DELETE FROM viewing_confirmations WHERE viewing_id IN (SELECT id FROM viewings WHERE brokerage_id = '00000000-0000-0000-0000-000000000001');
DELETE FROM viewings WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM conversations WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
DELETE FROM leads WHERE brokerage_id = '00000000-0000-0000-0000-000000000001';
EOF
)
SQL
```

Or just open `/dashboard/dubai-sky-realty` to see today's count, and let
state accumulate if you want to show "we did 3 demos today" later.

---

## Last updated

2026-05-07. Reflects bot behavior at commit `01f413b` plus the May 7
P0/P1 changes (welcome rewrite, spacing rule, disambiguation, HUMAN-first,
implicit-consent disclosure, no-invented-slots, expressive ack, prompt
caching).
