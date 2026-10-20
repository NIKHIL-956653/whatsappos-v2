# System Mindmap & Flow — Autometa AI WhatsApp Lead OS

Companion to: `product-design.md`

**How to use these diagrams:**
- In Miro: install the "Mermaid" plugin, paste any code block, it renders.
- In a browser: paste any code block into https://mermaid.live to view.

This file has TWO versions of the same system:
- **Part A: Simplistic version (non-technical)** — for the founder, brokers, teammates, anyone explaining the product in plain English.
- **Part B: Technical version (engineers)** — full architecture detail. Below.

---

# PART A: Simplistic Version (Non-Technical)

Read this first if you're not an engineer. It uses a single analogy and walks through a real conversation. No jargon.

## A1. The whole product in one analogy

Imagine your brokerage hires the world's best receptionist. She sits at the front desk 24/7. Every WhatsApp message that arrives walks past her desk on the way to your phone. Before she replies to anyone, she runs through a checklist in her head. Before she sends a reply, she runs through a second checklist.

That's the whole system. Everything else is engineering detail.

## A2. The 5 gates every message passes through

Every WhatsApp message that arrives goes through 5 gates. If it fails any gate, the system handles it differently.

```mermaid
flowchart TD
    MSG([Lead messages your WhatsApp]) --> G1{Gate 1<br/>Should we even reply?}
    G1 -->|STOP, opted out, spam,<br/>or AI is paused| HALT([Stay silent.<br/>Alert broker if needed.])
    G1 -->|brand new lead| MENU([Send welcome menu:<br/>AI or Human?])
    G1 -->|safe to continue| G2[Gate 2<br/>Understand the message<br/>· voice notes → text<br/>· photos → description<br/>· detect language]

    MENU --> WAIT([Wait for lead's choice])

    G2 --> G3{Gate 3<br/>Within spending limits?}
    G3 -->|over daily<br/>or per-conv cap| HUMAN([Hand to a human agent.<br/>Pause AI on this conversation.])
    G3 -->|ok| G4[Gate 4<br/>Claude drafts a reply<br/>using your real listings,<br/>your real prices,<br/>your real availability]

    G4 --> G5{Gate 5<br/>Is the reply safe to send?}
    G5 -->|made-up price<br/>or generic fluff| REDO[Redo the reply once]
    REDO --> G4
    G5 -->|pass| SEND([Send via WhatsApp<br/>· log everything<br/>· schedule 24h follow up if quiet])

    style HALT fill:#fcc
    style HUMAN fill:#fef
    style MENU fill:#fef
    style SEND fill:#cfc
```

That's 5 gates for the founder vs the 50 boxes engineers have to think about. Both diagrams describe the same system.

## A3. What each gate is doing in plain English

### Gate 1: "Should I even talk to this person?"

The receptionist asks 7 quick questions in this order. The first one that says "stop" wins:

1. **Did they say STOP?** — terminal opt-out, never message them again.
2. **Have they opted out before?** — silent, just alert the broker.
3. **Has the broker paused the AI?** — stay quiet for now.
4. **Is this spam?** — crypto pumps, scams, prompt-injection. Mark as spam, never reply.
5. **Are they brand new?** — show the welcome menu (AI vs Human).
6. **Did they type HUMAN?** — escalate, AI goes silent for 6 hours.
7. **Is the AI even handling this conversation right now?** — if a human took over, AI doesn't interrupt.

**Why this matters:** every "trust" feature of the product lives in Gate 1. STOP works. Opt-out is permanent. The lead always has a way to reach a human. Every Dubai broker will ask "what if I want to take over?" — Gate 1 is the answer.

### Gate 2: "Let me understand what they actually said"

Three normalizations happen here:

- **8-second debounce.** Real humans send 3 messages in 5 seconds: *"hi"* / *"im looking for 2BR"* / *"in marina"*. The receptionist waits 8 seconds, bundles them as one, and replies once instead of three times.
- **Voice notes** get transcribed via OpenAI Whisper. A 30-second Arabic voice note becomes text the AI can read.
- **Photos** get described by Claude. If the lead sends a Bayut listing screenshot, the AI matches it against your inventory.
- **Language detection.** First inbound determines whether the AI replies in English, Arabic, or Hindi. Lead can switch mid-conversation, AI follows.

**Why this matters:** this is the "feels like a real conversation" gate. Without it, voice notes get ignored, photos confuse the bot, and a multi-message burst gets four robotic replies. Every one of those failures is a leaked lead.

### Gate 3: "Am I allowed to think about this right now?"

Two cost guardrails:

- **Daily cap.** Default $10/day on AI spending per brokerage. If hit, AI pauses, broker gets Slack alert.
- **Per-conversation hourly cap.** Default $1/conversation/hour. Stops a runaway lead (or a malicious one) from eating the budget on a single thread.

**Why this matters:** you're paying Anthropic for every API call. A bug or an adversarial lead could rack up $200 in 4 hours. These caps are the seatbelt. They never trigger in normal use, but if something goes wrong, your wallet is protected.

### Gate 4: "Claude drafts a reply, grounded in your real data"

The AI has 5 tools it can use to look things up:

1. **Search your listings** by area, budget, bedrooms.
2. **Get listing details** for a specific property (price, sqft, view, parking, amenities).
3. **Search by description** ("anything near the metro" → vector search finds matches).
4. **Get brokerage info** (your hours, your RERA permit, your contact).
5. **Get agent info** (Layla's name, phone, languages).

Claude can call these tools up to 6 times before drafting a reply. So when a lead asks "what's the parking situation at Marina Gate," the AI looks up the actual listing, sees `parking_spaces: 2`, and answers truthfully.

**Why this matters:** this is what makes the AI feel like a knowledgeable receptionist instead of a chatbot. Every fact in every reply comes from your actual database. No invention. The lead asks anything, the AI looks it up.

### Gate 5: "Is my reply safe to send?"

Three quality checks before any message goes out:

- **Anti-hallucination check (regex).** Scan the reply for prices and building names. If anything appears that wasn't pulled from a tool call this turn, the reply is rejected and Claude redrafts.
- **Anti-hallucination check (Haiku).** A second AI reads the draft and asks "does this contain any property detail not in our actual listings?" If yes, redraft.
- **Anti-generic check.** Catches "Dubai is a dynamic market" type fluff. Forces concrete answers.
- **Rate limit.** No more than 5 messages to the same lead per hour. No spamming.
- **After-hours stamp.** If outside business hours, append "I'll have your agent confirm in the morning."

**Why this matters:** this is your refund insurance. The 30%-leak-rate-or-money-back guarantee assumes the AI never embarrasses the broker. Gate 5 is what enforces that.

---

## A4. After the message is sent

Three things happen automatically once a reply goes out:

1. **Everything is logged.** The inbound message, the AI's draft, which listings it cited, which checks it passed, which checks it failed and triggered a redraft. Full audit trail.
2. **Conversation state moves forward.** *Greeting → Qualifying → Matched → Viewing Requested → Viewing Confirmed → Done*.
3. **Follow-up is scheduled if needed.** If the lead went silent mid-qualification, a "checking in" message is queued for 24 hours later. Then 48. Then silence forever.

---

## A5. The conversation arc, simplified

Forget the 13-state machine in the technical version. The happy path is 7 states:

```mermaid
stateDiagram-v2
    [*] --> NewLead: Lead messages
    NewLead --> AskedConsent: Show AI/Human menu
    AskedConsent --> Greeting: Lead picks AI
    Greeting --> Qualifying: AI asks 5 questions
    Qualifying --> Matched: AI has budget, area, beds, timeline, financing
    Matched --> ViewingRequested: Lead picks a listing + time
    ViewingRequested --> ViewingConfirmed: Your agent taps Confirm in Slack
    ViewingConfirmed --> Done: Lead shows up Monday 6:30 PM

    AskedConsent --> [*]: Lead picks Human or types STOP
    Qualifying --> [*]: Lead types HUMAN or asks for negotiation
    Matched --> [*]: Lead goes silent past 48h
```

Five "exit" paths off the happy path:

- Lead picks Human at the menu → human takes over.
- Lead types STOP at any point → opt-out, terminal.
- Lead types HUMAN mid-conversation → escalate.
- Lead asks something tricky (price negotiation, mortgage, market questions) → escalate.
- Lead goes silent past 48 hours → conversation goes dormant.

That's it. Every other state in the technical version is just a more granular version of these.

---

## A6. The Ahmed walk-through

Ahmed messages your WhatsApp at 9:30 PM Friday: *"Hi, is the Marina apartment available?"*

| Step | What happens (plain English) | Time |
|---|---|---|
| 1 | Twilio (the WhatsApp infrastructure) sees Ahmed's message and forwards it to our system. | 0.1 sec |
| 2 | The system writes the message to the database with a unique ID so we never process it twice. | 0.1 sec |
| 3 | **Gate 1.** Did Ahmed say STOP? No. Has he opted out? No. Is this spam? No. Is he brand new? Yes → send welcome menu. | 0.5 sec |
| 4 | Bot sends Ahmed: *"Hi! Reply 1 for AI, 2 for human, or just type your question."* | 1 sec |
| 5 | Ahmed replies: *"1"*. | (he takes 30 sec) |
| 6 | Bot activates AI mode for Ahmed. | 0.1 sec |
| 7 | **Gate 2.** No voice note, no photo, English language. Skip. | 0 sec |
| 8 | **Gate 3.** Are we within spending limits? Yes. | 0.05 sec |
| 9 | **Gate 4.** Claude reads Ahmed's question, looks up Marina listings, sees Marina Gate 2 BR is available at AED 2.4M, drafts a reply. | 2 sec |
| 10 | **Gate 5.** Reply mentions 2.4M — did it come from the lookup? Yes. Generic? No. Pass. | 0.5 sec |
| 11 | Bot sends Ahmed: *"Yes! Marina Gate 2 BR is available — AED 2.4M, sea view, 1,420 sqft. What's your budget?"* | 1 sec |
| 12 | Bot logs everything to the database. | 0.1 sec |
| 13 | Ahmed answers each qualifying question. Steps 7-12 repeat. | ~3 min total |
| 14 | Once 5 qualification fields are collected, the AI matches him to listings and asks if he wants a viewing. | 1 sec |
| 15 | Ahmed picks Monday 6:30 PM. | (he takes 10 sec) |
| 16 | The AI asks Layla in Slack: *"Confirm Monday 6:30 PM with Ahmed?"* | 0.5 sec |
| 17 | Layla taps Confirm. | (she takes 1 min) |
| 18 | The AI confirms the viewing with Ahmed. | 1 sec |

**Total wall-clock time:** ~5 minutes. **Your involvement:** zero. You were at dinner.

---

## A7. Where to look in the technical version (Part B below)

| To understand... | Read in Part B |
|---|---|
| Every possible code path the system can take | Section 2 — End-to-End Conversation Flow |
| Every state a conversation can be in | Section 3 — State Machine |
| What happens during a viewing booking | Section 4 — Viewing Confirmation Flow |
| All 18 conversation variations including edge cases | Section 5 |
| The 9-step pre-check chain at engineer level | Section 6 |
| All database tables and relationships | Section 7 |
| What gaps were caught and how they were fixed | Deep Gap Analysis |

You don't need to read Part B unless you're writing code. Part A gives you everything needed to explain the system to a broker, a teammate, or your future self in six months.

---

# PART B: Technical Version (Engineers)

Everything below is the original engineer-facing diagrams + gap analysis. Same system, every detail.

Each diagram has a short description block above it (in a `>` quote) explaining what the diagram shows, when to look at it, and how to read it. Read those first — they're the bridge from Part A to the technical detail.

## Quick navigation

| Diagram | What it answers |
|---|---|
| 1. Big Picture Mindmap | What are all the components and how do they group? |
| 2. End-to-End Flow | What happens to one inbound message, end-to-end, including every branch? |
| 3. State Machine | What states can a conversation be in, and what triggers transitions? |
| 4. Viewing Confirmation Flow | What happens between bot, lead, and human agent during a booking? |
| 5. All 18 Variations | What are every conversation outcome the bot can produce? |
| 6. Pre-Check Chain | What safety checks run on every inbound message, in what order? |
| 7. Data Lineage ER | What are the database tables and how do they relate? |
| Deep Gap Analysis | What edge cases were found and how were they fixed? |

---

## 1. The Big Picture (System Mindmap)

> **What this diagram is:** a hierarchical mindmap of every component, every concept, and every term in the system, grouped by category. Think of it as the table of contents for the codebase, expressed visually.
>
> **When to look at it:** during onboarding, when you need a single-page orientation poster. Or later when you're trying to remember "wait, where does the `cost-alert-worker` fit relative to the daily-report worker?"
>
> **How to read it:** central node = the product. Each spoke is a major concern (Inbound, API Layer, Workers, Pre-Checks, Agent Brain, Post-Checks, State Machine, Database, Outputs, Measurement, Guardrails). Sub-nodes are the specific pieces under each concern. There's no flow direction here — it's a taxonomy, not a process.

```mermaid
mindmap
  root((Autometa AI<br/>WhatsApp Lead OS))
    Inbound Surface
      Twilio WhatsApp Business
        Sandbox sai's phone
        Production per brokerage
      Manual lead forwarding
        Bayut leads
        Property Finder leads
        Instagram DMs
        Direct WhatsApp
      Future deferred
        Bayut webhook pilot 2+
        PF direct pilot 2+
        dubizzle pilot 3+
    API Layer
      Hono on Bun
        POST /webhook/twilio
        POST /webhook/slack
        GET /health
      Signature verification
      Enqueue to Redis BullMQ
      Returns 200 in under 100ms
    Worker Layer
      Inbound worker
        Pre-checks
        Agent loop
        Post-checks
        Outbound
      Followup worker
        Cron 60s
        24h/48h re-engagement
      Viewing timeout worker
        Cron 60s
        Agent confirmation timeouts
      Daily report worker
        Cron 17:00 Asia/Dubai
        Slack + WhatsApp summary
    Pre-Checks Order
      1. STOP scan
      2. opted_out flag
      3. Consent gate
      4. Handler routing
      5. HUMAN keyword
      6. Negotiation classifier
      7. Prompt injection
    Agent Brain
      Claude Sonnet 4.6
        System prompt
        Tool definitions
        Max 6 iterations
      Tools
        get_matching_listings
        get_listing_details
        search_listings_semantic
        get_brokerage_info
        get_agent_info
        request_viewing
        mark_qualified
        escalate_to_human
        schedule_followup
    Post-Checks
      Anti-hallucination layer 1 regex
      Anti-hallucination layer 2 Haiku
      Anti-generic Haiku
      Audit trail grounded_listing_ids
    State Machine
      NEW
      AWAITING_CONSENT
      GREETING
      QUALIFYING
      MATCHED
      VIEWING_REQUESTED
      VIEWING_CONFIRMED
      POST_BOOKING
      RE_ENGAGE_24H
      RE_ENGAGE_48H
      DORMANT
      Side states
        HUMAN_REQUESTED
        ESCALATED
        OPTED_OUT
    Database Postgres + pgvector
      brokerages
      agents
      listings + embeddings
      leads
      conversations
      messages
      viewings
      viewing_confirmations
      agent_availability
      follow_up_queue
      message_templates
      leak_events
      daily_reports
    Outputs
      Twilio outbound
      Slack DM to agent
      Slack channel broker alerts
      WhatsApp to agent fallback
      Dashboard real-time
      Daily 5pm report
    Measurement
      Leak rate L1+L2+L3+L4
      Baseline historical retro
      Baseline shadow mode 3 days
      30 percent guarantee math
      Acceptance test 10 steps
    Guardrails
      RERA disclosure first message
      Hallucination 4 layers
      Dual-agent collision
      Agent overcommitment hard DB
      After-hours behavior
      Opt-out terminal
      Rate limits
      Privacy + data residency
      Prompt injection defense
```

---

## 2. End-to-End Conversation Flow (with updated schema)

> **What this diagram is:** the full execution path of one inbound WhatsApp message, from Twilio webhook to outbound reply. Every conditional branch, every database write, every escalation path, every safety check — all on one page. This is the "every line of code we will write" diagram.
>
> **When to look at it:** when implementing or modifying the inbound worker. Or when debugging a lead that didn't get the response you expected — trace their message through this flowchart and find which gate they fell out of.
>
> **How to read it:**
> - Diamond shapes are decisions (e.g., "STOP keyword?", "Spam classifier?").
> - Rectangles are actions (e.g., "INSERT messages", "Send via Twilio").
> - Stadium shapes are terminal states (the message is done being processed).
> - Color legend: pink/red = hard stops (STOP, opted-out), lavender = consent gate, light yellow = sanity checks (hallucination, generic), green = sending the reply, light blue = the agent loop itself.
> - Read top-to-bottom, left-to-right. Pre-checks are at the top, agent loop in the middle, post-checks + send at the bottom.
> - **The simplistic version of this exact diagram is in Part A § A2** (5 gates instead of 50 boxes). Read that first if this feels overwhelming.

```mermaid
flowchart TD
    START([Lead sends WhatsApp]) --> TWILIO[Twilio receives]
    TWILIO --> WEBHOOK[Hono webhook<br/>verify signature]
    WEBHOOK --> ENQUEUE[Enqueue to Redis<br/>BullMQ inbound queue]
    ENQUEUE --> WORKER[Inbound worker picks up]

    WORKER --> LOG_IN[INSERT messages<br/>direction=inbound]
    LOG_IN --> PRE_1{STOP keyword<br/>scan}

    PRE_1 -->|match| OPT_OUT[UPDATE leads<br/>opted_out=true<br/>cancel followups]
    OPT_OUT --> ACK_OPT[Send opt-out ack<br/>once]
    ACK_OPT --> CLOSE[UPDATE conversations<br/>state=closed]
    CLOSE --> END_OPT([END])

    PRE_1 -->|no match| PRE_2{leads.opted_out<br/>=true?}
    PRE_2 -->|yes| ALERT_BROKER[Silent: alert broker<br/>do not reply]
    ALERT_BROKER --> END_SILENT([END])

    PRE_2 -->|no| PRE_3{First conv<br/>OR awaiting_consent?}

    PRE_3 -->|yes, first| CHECK_MODE{brokerages<br/>.consent_mode}
    CHECK_MODE -->|always| GATE[Send welcome template<br/>multi-language]
    CHECK_MODE -->|after_hours, in hours| SKIP_GATE[consent_choice = ai<br/>continue to GREETING]
    CHECK_MODE -->|after_hours, out| GATE
    CHECK_MODE -->|off| SKIP_GATE
    GATE --> AWAIT_RESP[UPDATE conversations<br/>current_step=awaiting_consent]
    AWAIT_RESP --> END_GATE([END turn])

    PRE_3 -->|awaiting_consent| CLASSIFY[Haiku classifier<br/>1/AI vs 2/HUMAN vs<br/>STOP vs substantive]
    CLASSIFY -->|1/AI| SET_AI[consent_choice=ai<br/>current_handler=ai<br/>step=greeting]
    CLASSIFY -->|2/HUMAN| SET_HUMAN[consent_choice=human<br/>current_handler=human<br/>Slack alert]
    CLASSIFY -->|substantive| SET_IMPLICIT[consent_choice=ai_implicit<br/>prepend disclosure]
    CLASSIFY -->|STOP| OPT_OUT

    SET_HUMAN --> ACK_HUMAN[Send human-handoff ack]
    ACK_HUMAN --> WAIT_HUMAN[BullMQ delayed:<br/>alert if 60min no response]
    WAIT_HUMAN --> END_HUMAN([END turn])

    SET_AI --> AGENT_LOOP
    SET_IMPLICIT --> AGENT_LOOP

    PRE_3 -->|existing AI conv| PRE_4{HUMAN keyword?}
    PRE_4 -->|yes| SET_HUMAN
    PRE_4 -->|no| PRE_5{Negotiation/<br/>out-of-scope?}
    PRE_5 -->|yes| ESCALATE_PRE[escalate_to_human<br/>reason=price_negotiation]
    ESCALATE_PRE --> SLACK_ESC[Slack alert in #leads]
    SLACK_ESC --> ACK_ESC[Send escalation ack to lead]
    ACK_ESC --> END_ESC([END turn])

    PRE_5 -->|no| PRE_6{Prompt<br/>injection?}
    PRE_6 -->|yes| REDIRECT[Polite redirect<br/>no agent loop]
    REDIRECT --> END_PI([END turn])

    PRE_6 -->|no| AGENT_LOOP

    AGENT_LOOP[Agent loop start<br/>load context<br/>build messages]
    AGENT_LOOP --> CALL_CLAUDE[Anthropic call<br/>Claude Sonnet 4.6<br/>+ tools]
    CALL_CLAUDE --> STOP_REASON{stop_reason?}

    STOP_REASON -->|tool_use| EXEC_TOOLS[Execute tools<br/>parallel where safe]
    EXEC_TOOLS --> APPEND[Append tool_result<br/>to messages]
    APPEND --> ITER_CHECK{iter < 6?}
    ITER_CHECK -->|yes| CALL_CLAUDE
    ITER_CHECK -->|no| ESC_LOOP[escalate<br/>reason=loop_exceeded]
    ESC_LOOP --> SLACK_ESC

    STOP_REASON -->|end_turn| EXTRACT[Extract reply text]
    EXTRACT --> POST_1{Anti-hallucination<br/>regex layer 1}
    POST_1 -->|fail| REGEN[Append feedback,<br/>regenerate once]
    REGEN --> CALL_CLAUDE
    POST_1 -->|pass| POST_2{Anti-hallucination<br/>Haiku layer 2}
    POST_2 -->|fail| REGEN
    POST_2 -->|pass| POST_3{Anti-generic<br/>Haiku layer 3}
    POST_3 -->|fail| REGEN
    POST_3 -->|pass| RATE_CHK{Rate limit<br/>5 outbound/hour OK?}
    RATE_CHK -->|no| HOLD[Defer: enqueue<br/>15min later]
    RATE_CHK -->|yes| AFTER_HRS{Outside<br/>business hours?}
    AFTER_HRS -->|yes| STAMP[Append after-hours stamp]
    AFTER_HRS -->|no| SEND
    STAMP --> SEND[Send via Twilio]

    SEND --> LOG_OUT[INSERT messages<br/>direction=outbound<br/>+ grounded_listing_ids<br/>+ agent_action_json]
    LOG_OUT --> UPDATE_STATE[UPDATE conversations<br/>current_step]
    UPDATE_STATE --> SCHEDULE_FU{Need 24h<br/>followup?}
    SCHEDULE_FU -->|yes| FU_QUEUE[INSERT follow_up_queue<br/>BullMQ delayed job]
    SCHEDULE_FU -->|no| EMIT
    FU_QUEUE --> EMIT[Emit PostHog event]
    EMIT --> END_AI([END turn])

    style PRE_1 fill:#fee
    style OPT_OUT fill:#fcc
    style GATE fill:#fef
    style SET_AI fill:#efe
    style SET_HUMAN fill:#fef
    style AGENT_LOOP fill:#eef
    style POST_1 fill:#ffe
    style POST_2 fill:#ffe
    style POST_3 fill:#ffe
    style SEND fill:#efe
```

---

## 3. State Machine (full transitions)

> **What this diagram is:** every state a `conversations.current_step` field can be in, and every legal transition between states. Together with `current_handler`, `consent_choice`, and `state`, this defines the complete lifecycle of a lead's interaction with the system.
>
> **When to look at it:** when writing the agent loop's state-transition logic. Or when adding a new feature that affects how conversations evolve (e.g., "what state should a conversation be in after the agent fails 6 iterations?"). Use this diagram to confirm that every state has a defined exit and no state is unreachable.
>
> **How to read it:**
> - Each rounded box = one state. The label IS the value of `conversations.current_step` (or `state` for the side states).
> - Arrows = legal transitions. The label on the arrow is the trigger event.
> - `[*]` = entry/exit (start of a new conversation, or terminal state).
> - 13 main states + 5 side states (HUMAN_REQUESTED, ESCALATED, AI_PENDING_RECOVERY, SPAM, OPTED_OUT). Side states are reachable from many places, which is why they're shown branching to/from multiple places.
> - **The simplistic version is in Part A § A5** (7 states instead of 18).

```mermaid
stateDiagram-v2
    [*] --> NEW: lead phone first seen
    NEW --> AWAITING_CONSENT: brokerage.consent_mode='always' OR after_hours
    NEW --> GREETING: consent_mode='off'
    AWAITING_CONSENT --> GREETING: lead picks 1/AI
    AWAITING_CONSENT --> GREETING: lead sends substantive msg<br/>(implicit consent + disclosure)
    AWAITING_CONSENT --> HUMAN_REQUESTED: lead picks 2/HUMAN
    AWAITING_CONSENT --> OPTED_OUT: STOP

    GREETING --> QUALIFYING: agent asks first qual q
    QUALIFYING --> QUALIFYING: each field collected
    QUALIFYING --> MATCHED: mark_qualified called
    QUALIFYING --> ESCALATED: out-of-scope question
    QUALIFYING --> HUMAN_REQUESTED: HUMAN keyword

    MATCHED --> VIEWING_REQUESTED: lead picks listing<br/>+ proposes time
    MATCHED --> ESCALATED: negotiation
    MATCHED --> HUMAN_REQUESTED: HUMAN keyword
    MATCHED --> RE_ENGAGE_24H: silent 24h

    VIEWING_REQUESTED --> VIEWING_CONFIRMED: agent confirms in Slack
    VIEWING_REQUESTED --> VIEWING_REQUESTED: agent suggests new time
    VIEWING_REQUESTED --> ESCALATED: agent rejects, no alt
    VIEWING_REQUESTED --> ESCALATED: confirmation timeout 2h

    VIEWING_CONFIRMED --> POST_BOOKING: lead notified
    POST_BOOKING --> POST_BOOKING: lead asks more questions
    POST_BOOKING --> VIEWING_REQUESTED: lead books another property
    POST_BOOKING --> RE_ENGAGE_24H: silent 24h after booking
    POST_BOOKING --> HUMAN_REQUESTED: HUMAN keyword

    RE_ENGAGE_24H --> ACTIVE: lead replies
    RE_ENGAGE_24H --> RE_ENGAGE_48H: still silent 48h total
    RE_ENGAGE_48H --> ACTIVE: lead replies
    RE_ENGAGE_48H --> DORMANT: still silent

    ACTIVE --> QUALIFYING: resume mid-qual
    ACTIVE --> MATCHED: resume post-qual
    ACTIVE --> POST_BOOKING: resume post-booking

    DORMANT --> AWAITING_CONSENT: lead sends new message<br/>(consent re-fires)

    HUMAN_REQUESTED --> ACTIVE: human takes over,<br/>then explicit handback
    HUMAN_REQUESTED --> DORMANT: 6h timeout no AI

    ESCALATED --> POST_BOOKING: human resolves, AI resumes
    ESCALATED --> DORMANT: 6h timeout

    OPTED_OUT --> [*]: terminal until lead<br/>initiates new message
```

---

## 4. Viewing Confirmation Flow (Option 3)

> **What this diagram is:** the time-ordered exchange between the lead, the bot, the database, the Slack DM, the human agent, and the broker — for the moment a lead requests a viewing. Shows all 7 possible outcomes: agent confirms, agent suggests new time, agent reassigns, agent rejects with no alternative, lead cancels, listing sold mid-flow, agent silent (with the 30/60/120-minute escalation cascade).
>
> **When to look at it:** when implementing `request_viewing`, `cancel_viewing`, the Slack action handler, or the viewing-timeout worker. Especially important for the `viewing_confirmations.timeout_at` cron logic — this is the diagram that defines when each escalation fires.
>
> **How to read it:**
> - Sequence diagram: each vertical line is one actor (Lead, Bot, DB, Slack, Agent, Broker). Time flows top-to-bottom.
> - Solid arrows = direct messages between actors. Notes (yellow boxes) = passive context like "Layla taps Confirm."
> - The `alt` block at the bottom enumerates every alternative outcome — read each branch separately, they're mutually exclusive paths.
> - Each branch ends with what the LEAD sees and what the AGENT sees. That's the test: did both sides get the right experience?
> - This diagram is the basis for acceptance test #15 (lead cancels) and the failure-modes table in product-design.md §2.

```mermaid
sequenceDiagram
    participant L as Lead (WhatsApp)
    participant B as Bot
    participant DB as Postgres
    participant S as Slack (Agent DM)
    participant A as Human Agent
    participant BR as Broker

    L->>B: "I want to view Marina Gate Mon 6:30pm"
    B->>DB: INSERT viewings status='proposed'<br/>scheduled_at=mon_18:30
    B->>DB: INSERT viewing_confirmations<br/>timeout_at=now+30min
    B->>S: Slack DM to Layla:<br/>"Confirm Mon 6:30pm w/ Ahmed?"
    B->>L: "Sent the request to Layla.<br/>She'll confirm within 30 mins."

    alt Agent confirms within 30 min
        A->>S: Click ✅ Confirm
        S->>B: webhook /webhook/slack
        B->>DB: UPDATE viewings status='confirmed'<br/>UPDATE viewing_confirmations response='confirmed'
        B->>L: "Confirmed ✅ Layla will meet you<br/>at Marina Gate 2 lobby Mon 6:30pm"
        B->>DB: INSERT follow_up_queue (post-booking 24h check)
    else Agent suggests different time
        A->>S: "monday 7pm instead"
        S->>B: webhook (parsed by Haiku)
        B->>DB: UPDATE viewings status='rescheduled'<br/>suggested_alternate_at=mon_19:00
        B->>L: "Layla can do Mon 7pm instead. Works?"
        L->>B: "yes"
        B->>DB: UPDATE viewings status='confirmed'<br/>scheduled_at=mon_19:00
        B->>L: "Confirmed ✅ ..."
    else Agent rejects with reassign
        A->>S: "give to layla"
        S->>B: webhook
        B->>DB: UPDATE viewings agent_id=layla<br/>INSERT new viewing_confirmations
        B->>S: New Slack DM to Layla
    else Agent silent 30 min (business hrs)
        Note over B: BullMQ timeout fires
        B->>S: Re-ping agent
        B->>L: "Still confirming..."
    else Agent silent 60 min total
        B->>S: Alert in #leads channel
        B->>BR: Slack DM to broker
    else Agent silent 2 hrs total
        B->>L: "Apologies for delay,<br/>brokerage owner notified"
        B->>BR: URGENT Slack alert
        B->>DB: INSERT leak_events<br/>type='viewing_confirmation_timeout'
    end
```

---

## 5. All 18 Variations (was 11, now expanded with edge cases)

> **What this diagram is:** a categorized catalog of every conversation path the bot can take. Not a flowchart — a taxonomy. Five groups (consent paths, mid-conversation paths, booking paths, re-engagement, edge cases) with a one-line summary per variation. The variations grew from 11 to 18 after the gap analysis added voice notes, images, code-switching, listing-sold-mid-flow, AI outage, and Slack action verification.
>
> **When to look at it:** when writing acceptance tests (each variation should map to at least one test case). Or when a new edge case comes up in production — check whether it's already cataloged here. Or when onboarding a new engineer — this is the "everything the bot does" cheat sheet.
>
> **How to read it:**
> - Five `subgraph` boxes = the five categories of conversation outcomes.
> - Each item inside is one variation, lettered A-AF. The letter is the variation ID, used in tests and bug reports ("Variation L is broken" = "the agent-confirms-within-30-min path is broken").
> - There are no arrows. This is intentional — it's a catalog, not a flow. To see HOW any one variation plays out, look at the technical diagrams 2, 3, or 4.
> - Mapping back to the code: every letter here corresponds to an entry in `messages.agent_action_json` once the conversation finishes. You can grep production logs by variation ID to find every instance.

```mermaid
flowchart LR
    subgraph "Consent gate paths"
        V1[A Happy: 1/AI → qualify → match → request → confirm → booked]
        V2[B Lead picks 2/HUMAN → silent → broker takes over]
        V3[C Lead sends substantive msg → ai_implicit + disclosure]
        V4[D Lead sends emoji-only 👍 → bot interprets as 'AI please']
        V5[E STOP at consent gate → opted_out terminal]
    end

    subgraph "Mid-conversation paths"
        V6[F Lead asks property Q → RAG answers from DB]
        V7[G Lead asks for unknown detail → escalate not invent]
        V8[H Lead types HUMAN mid-flow → escalate immediate]
        V9[I Lead asks about competitor's property → escalate]
        V10[J Lead asks market trends → escalate]
        V11[K Lead asks comparison Marina vs JLT → factual only]
    end

    subgraph "Booking paths"
        V12[L Agent confirms within 30min → happy path]
        V13[M Agent suggests new time → renegotiate with lead]
        V14[N Agent reassigns to colleague → restart flow]
        V15[O Agent silent → escalate broker after 60min]
        V16[P Lead requests after-hours viewing → propose next-business-window]
        V17[Q Lead cancels confirmed viewing → free slot, ask for alternate]
        V18[R Lead requests viewing for 3 properties → 3 parallel confirmations]
    end

    subgraph "Re-engagement paths"
        V19[S Silent 24h → light nudge]
        V20[T Silent 48h → final nudge with human option]
        V21[U Silent past 48h → DORMANT, never proactive]
        V22[V Lead returns DORMANT → consent gate re-fires]
    end

    subgraph "Edge cases"
        V23[W Multiple inbound in 5sec → debounce + batch]
        V24[X Voice note inbound → transcribe + handle]
        V25[Y Photo of property → describe attempt + escalate]
        V26[Z Code-switched message AR+EN → respond matching dominant language]
        V27[AA Prompt injection attempt → polite redirect]
        V28[AB Lead negotiates price → escalate immediate]
        V29[AC Property sold mid-conversation → notify lead, suggest alts]
        V30[AD STOP after multiple outbounds → flag annoyance leak event]
    end
```

---

## 6. Inbound Pre-Check Order (critical for safety)

> **What this diagram is:** a zoomed-in view of just the 9-step pre-check chain that runs at the start of every inbound message. This is the safety pipeline: STOP scan → opted-out check → ai-paused → spam classifier → consent gate → HUMAN keyword → handler routing → negotiation classifier → prompt-injection classifier. The first check that returns "stop" wins; subsequent checks are skipped.
>
> **When to look at it:** when implementing `runPreChecks` in `apps/worker/src/agent/pre-checks.ts`. Or when adding a new pre-check (e.g., a future "blocked phone numbers" check) — use this diagram to decide where in the order it goes. Or when debugging "why did the AI reply to a lead who said STOP?" — trace through this in order.
>
> **How to read it:**
> - Top-down. Each numbered diamond is one of the 9 checks.
> - Pink diamonds (1-4) are the *terminal* checks — if any of them match, the message is killed before any agent thinking happens. These exist to protect trust (STOP) and money (spam, ai_paused).
> - Lavender diamonds (5-9) are *routing* checks — they decide which path the agent takes, but the message is still being processed.
> - Green box at the bottom = the only path to running the actual AI agent. Everything else short-circuits.
> - **Order matters.** Adding a step 10 means deciding where to insert it. Putting spam check after consent gate, for example, would waste a Haiku call on a welcome template for a bot. The current order is intentional — see code comments for the invariants.

```mermaid
flowchart TD
    IN[Inbound message arrives in worker] --> C1{1. STOP keyword?<br/>EN/AR/HI regex}
    C1 -->|YES| OUT_OPT[Opt-out flow:<br/>cancel followups<br/>final ack<br/>conversation closed]
    C1 -->|NO| C2{2. leads.opted_out<br/>=true?}
    C2 -->|YES| OUT_SILENT[Silent: alert broker<br/>no AI reply]
    C2 -->|NO| C3{3. brokerages.ai_paused<br/>=true?}
    C3 -->|YES| OUT_PAUSED[Brokerage-wide pause:<br/>silent forward]
    C3 -->|NO| C4{4. Conv state =<br/>awaiting_consent?}
    C4 -->|YES| CONSENT[Consent classifier]
    C4 -->|NO| C5{5. HUMAN keyword?}
    C5 -->|YES| HANDOFF[Escalate to human]
    C5 -->|NO| C6{6. current_handler<br/>= ai?}
    C6 -->|NO| OUT_HUMAN[Human is handling,<br/>silent]
    C6 -->|YES| C7{7. Negotiation/<br/>out-of-scope?}
    C7 -->|YES| HANDOFF
    C7 -->|NO| C8{8. Prompt injection?}
    C8 -->|YES| REDIRECT_PI[Polite redirect]
    C8 -->|NO| C9{9. Rate limit:<br/>5 outbound/hr ok?}
    C9 -->|NO| DEFER[Defer 15min]
    C9 -->|YES| AGENT[Run agent loop]

    style C1 fill:#fcc
    style C2 fill:#fcc
    style C3 fill:#fcc
    style C4 fill:#fef
    style C5 fill:#fef
    style C6 fill:#fef
    style C7 fill:#fef
    style C8 fill:#fef
    style C9 fill:#ffe
    style AGENT fill:#cfc
```

---

## 7. Data Lineage (one lead's journey through the schema)

> **What this diagram is:** an entity-relationship (ER) diagram of every Postgres table and how they connect. Shows foreign keys, multiplicities (one-to-many vs one-to-one), and the most important columns on each table. This is the canonical map of how data flows through the database.
>
> **When to look at it:** when writing or modifying the Drizzle schema. When writing a query that joins multiple tables. When designing a migration. When debugging why a row didn't get inserted. Anytime you're asking "what's the source of truth for X?"
>
> **How to read it:**
> - Each box = one table. The box title is the table name; the rows below are the columns being highlighted (not all columns — just the ones that matter for understanding relationships).
> - `||--o{` = one-to-many (e.g., one brokerage has many leads).
> - `||--||` = one-to-one (rare; e.g., a viewing has at most one in-flight `viewing_confirmation`).
> - `PK` = primary key. `FK` = foreign key. `UK` = unique constraint (e.g., `messages.twilio_sid` has UK for idempotency).
> - **Reading order:** start at `brokerages` (top-left tenant root). Everything is scoped under it via `brokerage_id`. Then trace down to `leads` → `conversations` → `messages` for the conversation flow, or `listings` → `viewings` → `viewing_confirmations` for the booking flow.
> - For the full schema with every column and constraint, read `product-design.md` §3. This diagram only shows relationships and the columns needed to understand them.

```mermaid
erDiagram
    brokerages ||--o{ agents : has
    brokerages ||--o{ listings : owns
    brokerages ||--o{ leads : tracks
    brokerages ||--o{ message_templates : configures
    brokerages ||--o{ daily_reports : aggregates
    leads ||--|| conversations : has
    conversations ||--o{ messages : contains
    leads ||--o{ viewings : requests
    listings ||--o{ viewings : booked_for
    agents ||--o{ viewings : assigned_to
    viewings ||--o{ viewing_confirmations : awaits
    agents ||--o{ viewing_confirmations : responds_to
    conversations ||--o{ follow_up_queue : schedules
    leads ||--o{ leak_events : triggers
    listings {
        uuid id PK
        string area
        string bedrooms
        numeric price_aed
        vector embedding
        uuid agent_id FK
    }
    leads {
        uuid id PK
        string phone
        string preferred_language
        string qualification_status
        bool opted_out
    }
    conversations {
        uuid id PK
        string current_step
        string current_handler
        string consent_choice
    }
    messages {
        uuid id PK
        string direction
        text body
        jsonb agent_action_json
        uuid[] grounded_listing_ids
    }
    viewings {
        uuid id PK
        timestamptz scheduled_at
        string status
        timestamptz status_proposed_at
    }
    viewing_confirmations {
        uuid id PK
        timestamptz timeout_at
        string response
    }
```

---

# Deep Gap Analysis

> **What this section is:** the "what could go wrong" inventory. Before writing any code, the architecture was stress-tested against 30+ realistic pilot 1 scenarios — multi-message bursts, voice notes, mid-conversation property sales, Anthropic outages, runaway costs, agent vacations, etc. Each scenario that the original design didn't cover became a "gap" with a fix proposed. Tier 1 gaps were applied to product-design.md before kickoff. Tier 2 are deferred to pilot 2+. Tier 3 are documented but not planned.
>
> **When to read this:** before kicking off the build, to understand WHY the schema and agent loop look the way they do. Each gap with a `G` ID maps to a specific design decision in product-design.md (e.g., G1 = multi-message debounce, G31 = listing-sold-mid-conversation). When something feels over-engineered, check this section — it's probably solving a real failure mode.
>
> **How to use it:** the gap IDs (G1, G2, ...) are referenced inline in product-design.md and the build code. If you see "(G4)" in a code comment or schema column, look it up here for the rationale.

I read the doc against the 30 most likely real-world scenarios in pilot 1. Found 30+ gaps. Sorted into Tier 1 (block pilot 1 reliability), Tier 2 (block pilot 2 scale), Tier 3 (defer).

## Tier 1: must close before pilot 1 go-live

### G1. Multi-message debounce
**Gap:** Real users send 3 WhatsApp messages in 5 seconds: "hi" / "im looking for 2BR" / "in marina". The worker fires the agent loop 3 times. Cost waste, latency, fragmented replies.
**Fix:** Per-conversation debounce. When a new inbound arrives within 8s of the previous one, don't fire the agent immediately; reset a 8s timer. When the timer expires, batch all unprocessed messages into one agent call.
**Schema add:**
```sql
ALTER TABLE conversations ADD COLUMN inbound_debounce_until timestamptz;
```
**Worker logic:** before firing agent, check `inbound_debounce_until`. If still in future, requeue with delay.

### G2. Voice note inbound
**Gap:** Lead sends a 30-second voice note in Arabic. Twilio delivers as `media_url`. Bot has no path.
**Fix:** Detect `media_urls` with audio MIME. Transcribe via OpenAI Whisper API or AssemblyAI. Feed transcript to agent loop with note "user sent voice note: <transcript>". If transcription fails, escalate.
**Cost:** ~$0.006/minute via Whisper, negligible at pilot 1 volumes.

### G3. Photo / image inbound
**Gap:** Lead sends a screenshot of a property they saw on Instagram. Bot ignores.
**Fix:** Detect image MIME in `media_urls`. Use Claude's vision in Sonnet 4.6 to describe the image. If it's a property listing screenshot, attempt to match against `listings` table. If no match, escalate with summary "lead sent image of property we don't have, asking about it."

### G4. Listing.agent_id is NULL
**Gap:** Some listings won't have an assigned agent (newly imported, owner-listed). `request_viewing` defaults to `listings.agent_id` and crashes on null.
**Fix:** Fallback chain in `request_viewing` tool handler: `listing.agent_id` → round-robin among brokerage's `agents WHERE active=true` → if none, escalate to broker.
**Schema:** no change. Logic only.

### G5. Lead requests after-hours viewing
**Gap:** Lead says "can we view at 10pm tonight?" `request_viewing` would propose it; we said tool rejects, but the agent doesn't know what to say to the lead.
**Fix:** System prompt rule: "If lead requests a time outside business hours, gently propose the nearest business-hours alternative. Never propose outside-hours slots."
**Logic:** `request_viewing` tool, if `preferred_at_iso` is outside business hours, returns error "outside_business_hours, propose alternatives: [list of next 3 business slots]". Agent uses this in its reply.

### G6. Lead cancels confirmed viewing
**Gap:** Viewing was confirmed. Day before, lead messages "sorry I have to cancel." No flow.
**Fix:** Add intent classifier path: "cancellation request." Agent calls a new tool `cancel_viewing(viewing_id)`. UPDATEs `viewings.status='cancelled'`. Sends Slack DM to agent. Asks lead "want to reschedule for a different day?"
**Schema:** no change.
**Tool add:**
```typescript
{
  name: 'cancel_viewing',
  description: 'Cancel a confirmed or proposed viewing at lead request.',
  input_schema: { type: 'object', properties: { viewing_id: {type:'string'}, reason: {type:'string'} }, required: ['viewing_id'] }
}
```

### G7. Twilio outage / webhook delivery failure
**Gap:** Twilio's webhooks are at-least-once but not strictly guaranteed during outages. Doc has no retry/backfill.
**Fix:** Twilio supports a "fallback URL" that fires on primary URL failure. Configure both URLs to point to the same Hono endpoint with idempotency key (Twilio's `MessageSid`). Worker uses `MessageSid` as a UNIQUE constraint on `messages.twilio_sid`. If we see the same SID twice, ignore.
**Schema:** add `UNIQUE(twilio_sid)` constraint to messages where `twilio_sid IS NOT NULL`.

### G8. Anthropic outage / rate limit
**Gap:** API down for 30 min. Worker retries forever.
**Fix:** Three-tier fallback in agent loop:
1. Retry with exponential backoff up to 3x.
2. If still failing, send a static template: "Just a moment, I'm catching up — I'll be right with you." Mark conversation `current_step='ai_pending_recovery'`.
3. After 5 min still down, alert broker via Slack: "AI temporarily unavailable. Inbox switched to manual."
**Schema:** add `ai_outage_fallback_template` to message_templates; add value `ai_pending_recovery` to current_step enum.

### G9. Worker crash mid-conversation (idempotency)
**Gap:** Worker crashes after writing message INSERT but before sending Twilio outbound. Restart fires the agent again, double-replies.
**Fix:** Single transaction wrapping (a) inbound INSERT (b) agent call (c) outbound INSERT (d) Twilio send. Use BullMQ's `lockDuration` + idempotency: `messages.twilio_sid` must be present before commit. If the Twilio send returns error, transaction rolls back, retry happens cleanly.
**Schema:** no change. Implementation discipline.

### G10. Cost spike alert
**Gap:** Anthropic bill suddenly 10x. Pilot 1 has no alerting.
**Fix:** Daily cron at 02:00 reads PostHog aggregated `claude_api_call` events, computes daily cost. If today > 3x last 7-day average, Slack alert to Sai.
**Schema:** no change. Cron.

### G11. Right-to-erasure (data deletion request)
**Gap:** Lead emails or messages "delete my data per GDPR." No process.
**Fix:** Detect deletion request in inbound classifier (keyword + intent). Don't auto-delete (high-stakes). Send to `#admin` Slack with Sai's review queue. Sai approves; engineer runs RPC `delete_lead_pii(lead_id)` which keeps anonymized message bodies for analytics but removes phone, name.
**Schema:**
```sql
ALTER TABLE leads ADD COLUMN pii_deleted_at timestamptz;
ALTER TABLE messages ADD COLUMN body_anonymized boolean DEFAULT false;
```

### G12. Spam / scam / commercial inbound
**Gap:** Bot interacts with crypto-pump messages, romance scams, prompt injection.
**Fix:** Add to pre-check chain (after STOP, before consent gate): Haiku spam classifier. If `is_spam=true`, do nothing. Mark conversation `state='spam'`, never reply, never count toward leak metrics.
**Schema:** add `spam` to conversations.state enum.

### G13. Code-switched messages (AR+EN, HI+EN)
**Gap:** Dubai residents mix languages: "Hi شكرا is the marina apartment available?" Language classifier picks dominant; bot replies in single language; lead confused.
**Fix:** System prompt instruction: "If lead message contains multiple languages, respond in the language of the primary intent (the verb/question), but acknowledge the other language(s) naturally." Sonnet 4.6 handles this fine if prompted.
**Schema:** no change.

### G14. Twilio sandbox vs production cutover
**Gap:** Demo runs on Twilio sandbox (a shared number). Production gets the brokerage's own number. Switch is non-trivial.
**Fix:** Document the cutover playbook in pilot 1 kickoff (week 7). Pre-conditions: Meta Business verification (broker's responsibility), Twilio production approval, DNS/webhook URL pointing same place. The schema-level `brokerages.twilio_phone_number` and `twilio_subaccount_sid` already support this — no code change, just an ops checklist.

### G15. Confirmation message safety (Slack action verification)
**Gap:** Slack interactive message webhook arrives. How do we know it's really from the assigned agent and not someone else in the workspace clicking?
**Fix:** Verify Slack signing secret on every webhook. Verify `payload.user.id` matches `agents.slack_user_id` for the viewing's `agent_id`. Reject mismatches with Slack ephemeral message: "This isn't your viewing to confirm."
**Schema:** no change. Code discipline.

## Tier 2: close before pilot 2

### G16. Lead bounces between properties mid-conversation
**Gap:** Qualifying flow assumes single property focus. If lead asks about Marina, then JLT, then back, state machine handles poorly.
**Fix:** Allow conversation to track multiple "interest_listings" rather than single. Add table:
```sql
CREATE TABLE conversation_listings (
  conversation_id uuid REFERENCES conversations(id),
  listing_id uuid REFERENCES listings(id),
  interest_score numeric DEFAULT 1.0,
  last_mentioned_at timestamptz DEFAULT now(),
  PRIMARY KEY (conversation_id, listing_id)
);
```
Tools updated to track which listing is "active" focus.

### G17. Multiple leads from same phone over time
**Gap:** Same phone, 6-month gap, new inquiry. Should it be a new lead or continuation?
**Fix:** New conversation, same lead. `conversations` has many to one `leads`. Phone is unique on lead. New inbound after 30+ days on a `dormant` conversation creates a new `conversations` row referencing same lead, and consent gate re-fires.
**Schema:** unchanged (already designed this way).
**Logic add:** worker checks if last message on existing conversation > 30 days ago AND state=dormant → new conversation row.

### G18. Agent goes on vacation / quits
**Gap:** `agents.active=false` exists but their pending viewings, leads, follow-ups are orphaned.
**Fix:** Cron daily checks: any `viewings WHERE status='proposed' AND agent_id IN (SELECT id FROM agents WHERE active=false)`. Reassign. Same for `leads.assigned_agent_id`.

### G19. Lead asks about market trends / generic real-estate questions
**Gap:** "Are prices going up?" Bot might be tempted to opine.
**Fix:** System prompt explicit: "Never answer questions about market trends, price predictions, neighborhood comparisons, school quality, mortgage rates, visa requirements, or anything not in tool results. Always escalate."
**Implementation:** add Haiku pre-classifier for "market_trend_question" routing direct to escalate.

### G20. Floor plans / brochures / videos
**Gap:** Lead asks "do you have a floor plan?" `listings.image_urls` exists but not floor_plan_url, brochure_url, video_url.
**Fix:**
```sql
ALTER TABLE listings ADD COLUMN floor_plan_url text;
ALTER TABLE listings ADD COLUMN brochure_url text;
ALTER TABLE listings ADD COLUMN video_url text;
ALTER TABLE listings ADD COLUMN virtual_tour_url text;
```
Tools updated to return these. Bot can send media URLs back to lead via Twilio.

### G21. Seasonality / Ramadan handling
**Gap:** Pilot 1 baseline measured during Ramadan would be artificially low (slower business). Compared against post-Ramadan it'd look fake.
**Fix:** `daily_reports.raw_metrics` JSON includes `is_ramadan`, `is_summer`, `day_of_week`, `is_holiday`. Dashboard normalizes by day-of-week. Contract clause: "Baseline measured over 14 days minimum, normalized for day-of-week."

### G22. Quality vs quantity (junk leads marked qualified)
**Gap:** Bot might mark spam-leads as "qualified." Inflates metrics.
**Fix:** `mark_qualified` requires all 5 fields populated AND budget > AED 200k AND timeline != 'just looking'. Below thresholds, mark as `qualification_status='qualifying'`, never `qualified`.
**Schema:** no change. Tool handler logic.

### G23. Attribution: bot recovers lead vs broker recovers lead
**Gap:** Bot's 24h follow-up triggers; broker also pings same lead manually 26h in. Both think they recovered.
**Fix:** `leak_events.resolved_at` and `resolved_by` (text: 'ai_followup' | 'human_intervention' | 'lead_returned'). The first to resolve wins attribution. Dashboard shows attribution split.
**Schema:**
```sql
ALTER TABLE leak_events ADD COLUMN resolved_by text CHECK (resolved_by IN ('ai_followup','human_intervention','lead_returned'));
```

### G24. Pilot pricing decision tree (12 vs 18)
**Gap:** Pricing is "AED 12-18k" but no decision rule.
**Fix:** Pricing matrix in operator runbook (not in tech doc, but flagged here):
- < 5 agents OR no historical data: AED 12k
- 5-15 agents: AED 15k
- 15+ agents OR willing to do case study: AED 18k
- Case study commitment in writing: -AED 3k discount

### G25. Refund mechanism if 30% target missed
**Gap:** Contract says refund, but no operational process.
**Fix:** Day 28 of pilot, automated check: if `compute_leak_rate(brokerage_id, last_7_days) > baseline * 0.7`, alert Sai with detailed report. Sai reviews, decides whether to refund or extend pilot 7 days. If refund: bank transfer initiated within 5 business days.

## Tier 3: defer to pilot 3+

### G26. WhatsApp group messages
**Gap:** Brokerage number in a group. Twilio Business API treats group inbound differently.
**Fix:** Detect group context flag in Twilio webhook payload. If group, ignore.

### G27. WhatsApp voice calls
**Gap:** Lead tries to call brokerage Twilio number.
**Fix:** Twilio voice config: auto-decline with WhatsApp message "Voice not available. Please type your question and I'll respond instantly."

### G28. Forwarded URLs from Bayut/PF
**Gap:** Lead forwards a Bayut listing URL. Bot doesn't recognize.
**Fix:** Inbound classifier detects URL. Try to fetch and parse Bayut listing. Match against `listings` table. If match, treat as inquiry on that listing. If no match, escalate.

### G29. Tagalog, Russian, Urdu support
**Gap:** Pilot 1 supports EN/AR/HI only. Real Dubai has 5+ languages.
**Fix:** Add Tagalog, Russian, Urdu in pilot 3 once we have demand evidence and per-brokerage volume justifies the prompt-tuning cost.

### G30. Brokerage-wide pause / vacation mode
**Gap:** Broker wants to turn off AI for a week (vacation, training, debugging).
**Fix:** `brokerages.ai_paused = true` already in schema (added it). Need a Slack admin command `/autometa pause` that flips it. When paused, all inbound forwarded silently to broker.
**Schema:** already supports.

---

## What changes in product-design.md

I'll patch in the Tier 1 fixes (all 15) since they block pilot 1 reliability. Specifically:

1. **§2 Agent job spec — pre-checks:** add multi-message debounce (G1), spam classifier (G12), market-trend pre-classifier (G19), AI outage fallback (G8).
2. **§2 Agent job spec — tools:** add `cancel_viewing` (G6) and update `request_viewing` to handle null agent_id (G4) and after-hours rejection with alternatives (G5).
3. **§2 Agent job spec — input handling:** add voice note transcription path (G2), image vision path (G3), code-switching guidance (G13).
4. **§3 Data model:** add fields for inbound debounce (G1), pii_deleted_at (G11), spam state (G12), `messages.twilio_sid` UNIQUE (G7), Tier 2 schema for floor plans (G20), conversation_listings (G16), leak attribution (G23). Adding the Tier 2 fields now (cheap during initial migration).
5. **§5 Guardrails:** add idempotency discipline (G9), cost spike alert (G10), Slack action verification (G15), Twilio outage handling (G7).
6. **§6 Measurement:** add seasonality normalization (G21), quality threshold for qualification (G22), attribution rule (G23).
7. **§7 build scope:** include an "Edge case scenarios" task (debounce, voice note, image, cancel, AI outage fallback).

## What I won't add

Tier 3 gaps (G26-G30) get a one-line mention in "Open Questions" but not implementation. They're real but they don't block pilot 1 go-live. Tier 2 schema changes go in now (cheap), Tier 2 logic deferred per fix-by-fix call.

---

## Final coverage check

Walked the doc against these 7 real-world scenarios after applying Tier 1 fixes:

| Scenario | Coverage |
|---|---|
| Lead sends 4 messages in 3 seconds asking about pricing | ✅ debounce batches them, RAG retrieval handles pricing, anti-hallucination guard |
| Lead sends Arabic voice note about Marina viewing | ✅ Whisper transcribes, language detector flags AR, viewing flow proceeds |
| Lead picks AI, books viewing, then types STOP | ✅ STOP first check, viewing cancelled in cleanup, opted_out=true |
| Agent confirms viewing in Slack from wrong account | ✅ Slack signing + agent_id verification rejects |
| Anthropic API down for 10 minutes | ✅ retries → static template → broker alerted → recovery on resume |
| Lead asks about a property we don't have | ✅ tool returns empty, anti-hallucination prevents invention, escalate |
| Property sells while lead is mid-conversation | ⚠️ Tier 2 (G29 not yet covered) — add a `listings.status` watcher that fires a notification to active conversations. Adding to Tier 1 list as G31. |

**G31 (just discovered):** Property status changes mid-conversation (sold/reserved). Bot should notify lead and offer alternatives. Tier 1 add.

---

## Recommended next step

Want me to patch all Tier 1 fixes (G1-G15 + G31) into product-design.md now? That's about 250 lines of additions across §2, §3, §5, §6, §7. After that, the doc covers ~95% of realistic pilot 1 scenarios.

End of mindmap + gap analysis.
