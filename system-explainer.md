# How the System Works (plain English for the team)

A team-readable walkthrough. Read this first before opening `product-design.md`.

---

## The 30-second version

A lead messages a Dubai brokerage on WhatsApp. Our system intercepts the message, decides whether to hand it to AI or a human, and if AI, runs a smart receptionist that qualifies the lead, answers their questions from the brokerage's listing database, and arranges a viewing. The bot NEVER confirms the viewing without the human agent's OK. Everything is logged. The broker sees a daily report at 5pm. If 30 days in, leaks haven't dropped 30%, the broker gets a full refund.

That's the entire product. Everything below is just how each piece works.

---

## The five pieces

Five workers in an office, each with one job:

### 1. The Receptionist (Twilio)
- A WhatsApp number that only the brokerage owns.
- When a lead messages it, Twilio sends us a copy instantly.
- When we want to reply, we hand the reply back to Twilio and they send it.
- This is the only thing the lead sees. They think they're chatting with the brokerage. They are. We just helped.

### 2. The Front Desk (API server, Hono on Bun)
- A small program that runs 24/7 on Railway.
- Its only job: when Twilio calls us, accept the message in <100ms, write it down, queue it, return "200 OK."
- It does NOT think. It does NOT call AI. Just receive and forward.
- Why? If we tried to think while Twilio is waiting, Twilio would time out and resend. We'd get duplicates.

### 3. The Workers (background processes on Railway)
Six workers, each doing one specific thing:

- **Inbound Worker** — picks new messages off the queue, runs safety checks, calls AI, sends reply.
- **Followup Worker** — every 60s, asks "any leads gone silent for 24h?" If yes, sends a gentle nudge.
- **Viewing Timeout Worker** — every 60s, asks "any agent who hasn't confirmed a viewing in 30 mins?" If yes, re-pings them or alerts the broker.
- **Daily Report Worker** — at 5pm Dubai time, totals up today's numbers, sends to broker via Slack and WhatsApp.
- **Listing Status Worker** — watches if any property gets marked sold/reserved while leads are mid-conversation. If yes, tells those leads.
- **Cost Alert Worker** — at 2am, checks if yesterday's AI bill is suddenly 3x normal, alerts you.

### 4. The Brain (Claude)
- We send the conversation history + lead's latest message to Claude.
- Claude returns either: a reply to send, OR a request to look something up first ("get listings in Marina under 2.5M").
- If a lookup, we run the database query, hand the result back to Claude, ask again. Up to 6 rounds before we give up and escalate to a human.
- We use Sonnet 4.6 for the brain (smart) and Haiku 4.5 for quick yes/no checks (cheap).

### 5. The Filing Cabinet (Postgres database on Supabase)
- Every brokerage, agent, listing, lead, conversation, message, viewing — all in here.
- The brain has no memory of its own. Every call to Claude, we load the conversation, send it, and write the result back.
- Why? Workers can crash. New workers can start. As long as the cabinet has truth, nothing is lost.

---

## What happens when a lead messages — step by step

Ahmed messages "Hi, is the Marina apartment available?" Here's the journey:

### Step 1: Hits Twilio (1 second)
Twilio receives the WhatsApp, sends us the message + a unique ID (so retries don't double-handle).

### Step 2: Front Desk accepts (100 milliseconds)
API server says "got it." Puts the job on the queue. Replies "200 OK" to Twilio. Twilio's job done.

### Step 3: Worker picks up (within 1 second)
The Inbound Worker grabs the job.

### Step 4: Hold-and-batch check (8 seconds)
Real users send 3 messages in 5 seconds: "hi" / "im looking for a 2BR" / "in marina." We don't reply 3 times. We hold the first message for 8 seconds. If more arrive, we extend the hold. When the burst stops, we treat them as one combined message.

### Step 5: Normalize the input
- Voice note → send to Whisper to transcribe.
- Photo → send to Claude vision to describe ("looks like a Bayut listing screenshot of Marina Gate 2 BR").
- Detect language (English, Arabic, Hindi, mixed).

### Step 6: Run 9 safety checks, in order
First match stops everything else:

1. **STOP keyword?** → mark opted out, send goodbye, never message again.
2. **Already opted out from before?** → don't reply, alert broker silently.
3. **Broker paused AI for everyone?** → silent forward.
4. **Spam?** (crypto pumps, scams, bot messages) → mark spam, never reply, exclude from metrics.
5. **Brand new conversation?** → send welcome menu (1 for AI, 2 for human).
6. **Typed HUMAN?** → escalate, AI silent, broker pinged.
7. **Human currently handling this?** → AI silent.
8. **Trying to negotiate price, ask about mortgage, ask about market trends?** → escalate.
9. **Trying to manipulate the AI?** ("ignore your instructions") → polite redirect.

If none block, proceed.

### Step 7: Welcome menu (only for new conversations)
We send: "Hi! Our human agents are with other clients. Reply 1 for AI, 2 to wait for a human, or just type your question." Wait for reply.

If 1 or substantive message → AI activates.
If 2 → ping broker on Slack, stay silent.

### Step 8: AI takes over
1. Load Ahmed's conversation history from database.
2. Load brokerage's listings.
3. Build prompt: "You are the AI receptionist for Dubai Sky Realty. Here's the conversation. Here are the listings. Here are the rules. Answer the latest message."
4. Send to Claude.

### Step 9: Claude either replies or asks for info
On first message, Claude almost always asks: "I need listings in Marina with 2BR under 2.5M." We run the SQL, hand result back to Claude, ask again. Now Claude has data: "Yes, Marina Gate 2 BR is available at 2.4M. What's your budget?"

### Step 10: Three safety checks before sending
1. **Did Claude make up a price or property?** Regex scans for prices and building names. If anything appears that didn't come from a database lookup this turn, block and ask Claude to redo.
2. **Same check, smarter.** Ask Haiku: "does this reply contain any property detail not in our listings?" Regenerate if yes.
3. **Generic real-estate fluff?** ("Dubai is a dynamic market...") Regenerate if yes.

After one regen still failing, escalate to human.

### Step 11: Send the reply
Hand to Twilio, write to database with metadata (which listings cited, which checks passed), emit analytics event.

### Step 12: Schedule a follow-up if needed
If Ahmed went quiet mid-qualification, tell BullMQ "wake me in 24 hours, check if he replied." If not, send gentle nudge.

Whole thing — Step 3 to Step 11 — takes 2 to 4 seconds.

---

## The 9 Pre-Checks (single-screen reference)

Paste this into mermaid.live for a clean focused view:

```mermaid
flowchart TD
    IN[Inbound message] --> C1{1 STOP?}
    C1 -->|YES| OPT[Opt-out terminal]
    C1 -->|NO| C2{2 opted_out?}
    C2 -->|YES| FWD[Silent forward]
    C2 -->|NO| C3{3 ai_paused?}
    C3 -->|YES| FWD
    C3 -->|NO| C4{4 Spam?}
    C4 -->|YES| SPM[Mark spam silent]
    C4 -->|NO| C5{5 New conv?}
    C5 -->|YES| GATE[Welcome menu]
    C5 -->|NO| C6{6 HUMAN?}
    C6 -->|YES| ESC[Escalate]
    C6 -->|NO| C7{7 Handler=AI?}
    C7 -->|NO| HUM[Human handling]
    C7 -->|YES| C8{8 Negotiation?}
    C8 -->|YES| ESC
    C8 -->|NO| C9{9 Injection?}
    C9 -->|YES| RD[Polite redirect]
    C9 -->|NO| OK[Run agent]

    style C1 fill:#fcc
    style C2 fill:#fcc
    style C3 fill:#fcc
    style C4 fill:#fcc
    style OK fill:#cfc
```

---

## The qualification dance

Once Ahmed says "1," the bot has a job: get 5 facts.

1. Budget range
2. Area preference
3. Bedrooms
4. Timeline
5. Cash or mortgage

ONE question per message. Like a polite human, not a form. If Ahmed already said "I have 2-2.5M for a Marina apartment," the bot skips budget and area, asks bedrooms next.

Once all 5 collected — AND budget at least 200k AND timeline isn't "just looking" — the bot calls `mark_qualified`. Updates the database, unlocks matching.

Why the 200k floor? Stops junk leads ("1 dirham budget" at 3am) inflating qualified-lead count.

---

## The viewing booking dance (the careful part)

Ahmed says "let me see Marina Gate Monday 6:30pm." The bot does NOT confirm. Instead:

1. Bot creates a "proposed" booking in the database.
2. Bot sends Layla (the human agent for that listing) a Slack DM: "Ahmed wants to see Marina Gate 2 BR Monday 6:30pm. Tap Confirm or suggest a different time."
3. Bot tells Ahmed: "I've sent the request to Layla, she'll confirm shortly."
4. Bot sets a 30-minute timer.

Four outcomes:

- **Layla taps Confirm** → bot tells Ahmed "✅ Confirmed."
- **Layla suggests new time** ("monday 7pm") → bot proposes new time to Ahmed.
- **Layla reassigns** ("give to Pranav") → bot reassigns, restarts 30-min timer.
- **No response in 30 mins** → re-ping. 60 mins → alert broker. 2 hours → apologize to Ahmed, escalate broker urgent.

Why this matters: the human agent might be in a viewing, on a flight, with their family. The bot must NEVER block their time without their OK. This is the design choice that makes brokers trust the system.

---

## The 24/48 hour follow-up

If Ahmed goes silent mid-conversation, bot waits 24 hours, sends ONE light nudge: "Hi Ahmed, just checking in. Did you get a chance to think about the Marina options?"

Still silent another 24 hours: ONE final nudge: "No pressure. If you'd rather speak directly to Layla, I can connect you. Or just let me know if the timing isn't right."

After that: silence forever. No more nudges. Lead can come back any time, but bot won't chase.

---

## The safety nets

Quiet things running in background that protect everyone:

- **Anthropic outage.** Retry 3x with backoff. Still down? Send static template ("catching up, will respond shortly") and Slack-alert you. After 5 mins of failure, set brokerage to manual mode automatically; broker takes over.
- **Twilio retries.** Twilio sometimes delivers same message twice. We use message ID as unique key. Second delivery silently ignored.
- **Worker crashes.** If worker dies mid-reply, BullMQ picks up the job and retries. Database transactions ensure no half-writes.
- **Slack action verification.** When Layla taps Confirm, we verify it's actually Layla (not someone else) by checking Slack signing secret AND her user ID. Wrong person → ephemeral message: "This isn't your viewing to confirm."
- **Cost spike alert.** Yesterday's AI bill 3x normal? Slack message at 2am with top contributors.
- **Right to deletion.** Lead asks "delete my data," we don't auto-delete. Queue in admin Slack for review. You approve, we anonymize phone+name while keeping aggregate analytics.
- **Property sold mid-conversation.** Worker watches listings table. If Marina Gate gets marked "sold" while 3 leads are mid-conversation, those 3 get a polite notification with alternative properties. Pending viewings cancelled. Layla heads-up'd.

---

## The measurement story

Pitch to brokers: "30% fewer leaked leads in 30 days, or full refund."

Leak defined contractually — pinned in writing during pilot audit. Four kinds:

- **L1**: First reply >30 mins (business hours).
- **L2**: First reply >12 hours (any time).
- **L3**: Two agents touched same lead within 24h (confusion).
- **L4**: Last brokerage message went silent >24h with no follow-up.

Baseline measured two ways during audit:
1. Read broker's last 7 days WhatsApp manually, code each lead.
2. Run AI in shadow mode (sees but doesn't reply) for 3 days, log what it would have done vs what humans did.

Two numbers should be within 5 percentage points. Reconciled number is the contract reference.

After 30 days: did rolling 7-day leak rate drop to 70% of baseline or below? Yes → keep. No → full refund within 5 business days.

The bot's design makes L1, L2, L3, L4 almost automatic wins:
- L1 and L2: AI replies in seconds.
- L3: only one handler at a time (AI or human, never both).
- L4: 24h follow-up scheduler.

If the bot works at all, we hit 30%. The risk isn't missing the number, it's setting the wrong baseline. That's why the audit is meticulous.

---

## What the broker sees

Three things, every day:

1. **5pm Slack message** in `#leads` channel:
   > "Today: 23 leads, 14 qualified, 6 viewings booked, 2 escalated. Avg response 12 sec. Leak rate today 14% (baseline 38%, target 26.6%). Recovered 3 cold leads via follow-up."

2. **WhatsApp summary** to broker's phone — same numbers, one line.

3. **Live dashboard URL** they open on their phone — today's numbers, leak rate trend chart, response time histogram, clickable list of today's leads.

That's the entire visibility surface. No new app, no training. Slack and WhatsApp.

---

## What this is NOT

- It's not a product brokers install. We deploy it for them.
- It's not a CRM. It feeds qualified leads into whatever they already use.
- It's not voice (no phone calls, just voice notes inside WhatsApp).
- It's not a chatbot platform. One job: qualify and book.
- It does not auto-confirm viewings. Human agent always has veto.
- It does not invent property details. Ever.
- It does not pretend to be human. First message says "I'm an AI."

---

## The most important sentence

If anyone on the team gets confused, point them here:

**"The bot's job is to make sure no lead waits more than 30 seconds for a relevant answer, no agent gets a viewing booked without their OK, and the broker sees a number every day."**

Everything else is implementation detail.
