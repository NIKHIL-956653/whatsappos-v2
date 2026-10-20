# Pitch Diagrams for Dubai Brokers

Output-focused visuals for the broker pitch and Loom recording. NO technical
process. Just the outcome, the math, and what your customers will actually see.

**How to use these:** Open https://mermaid.live, paste each block, screenshot
the rendered output, drop into your Loom slide deck or share-screen during the
recording. Each diagram is single-screen and readable on a phone.

**Speaker notes** below each diagram are the script for what Sai says while
the diagram is on screen.

---

## Diagram 1: A Real Conversation

The hook. Open the pitch with this. Show the broker exactly what their lead
will experience. No system, no jargon. Just a real WhatsApp conversation.

```mermaid
sequenceDiagram
    autonumber
    participant Ahmed as Ahmed<br/>lead from Bayut
    participant Bot as Your WhatsApp<br/>Autometa AI
    participant Layla as Layla<br/>your agent, in Slack

    Note over Ahmed,Layla: Friday 9:30 PM. New lead from Bayut. You are at dinner.

    Ahmed->>Bot: Hi, is the 2BR<br/>at Marina Gate<br/>still available?
    Bot->>Ahmed: Yes. AED 2.4M,<br/>sea view, 1,420 sqft,<br/>furnished. What's<br/>your budget?
    Ahmed->>Bot: 2 to 2.6M,<br/>buying in Marina<br/>or JBR
    Bot->>Ahmed: How many bedrooms,<br/>and when do you<br/>want to move?
    Ahmed->>Bot: 2 bed, within<br/>2 months, cash
    Bot->>Ahmed: I have 3 matches.<br/>Want to view<br/>Marina Gate<br/>Monday evening?
    Ahmed->>Bot: Yes, Monday<br/>6:30 PM
    Bot->>Layla: Ahmed wants to<br/>view Mon 6:30 PM.<br/>Confirm?
    Layla->>Bot: Confirmed
    Bot->>Ahmed: Confirmed. Layla<br/>meets you Monday<br/>6:30 PM at the lobby.

    Note over Ahmed,Layla: Total time: 4 minutes from first message to confirmed viewing.<br/>You did nothing. You were at dinner.
```

**Speaker notes for Sai:**

> "Before I show you anything technical, let me show you what your customer
> will actually experience.
>
> It's Friday at 9:30 PM. You are at dinner with your family. A new Bayut
> lead messages your WhatsApp. His name is Ahmed.
>
> Watch what happens.
>
> Ahmed asks if the Marina Gate 2 bedroom is still available. Within 12
> seconds, your WhatsApp replies. The price, the size, the view, the
> furnishings. All accurate. All from your real listing data. No invented
> details.
>
> Then it qualifies him. Budget. Area. Bedrooms. Timeline. Cash or mortgage.
> One question per message, like a polite human receptionist.
>
> Once it has the five answers, it offers him a viewing time. He picks
> Monday 6:30.
>
> Now this is the important part. The bot does NOT confirm the viewing
> itself. It pings Layla, your agent, in Slack. She taps Confirm. The bot
> closes the loop with Ahmed.
>
> Total time: 4 minutes. Lead qualified. Viewing booked. Layla added to her
> calendar.
>
> You did nothing. You were at dinner."

---

## Diagram 2: Where Your Leads Go Today

The problem. Now that they've seen the magic, contextualize why it matters.

```mermaid
flowchart LR
    A[Bayut<br/>50 leads/week] --> P[Your WhatsApp<br/>110 leads/week]
    B[Property Finder<br/>40 leads/week] --> P
    C[Instagram<br/>20 leads/week] --> P

    P --> L1[42 leaked.<br/>No reply in 30 min]
    P --> L2[15 leaked.<br/>Two agents,<br/>same lead]
    P --> L3[12 leaked.<br/>No follow up<br/>after first chat]
    P --> W[41 booked viewings.<br/>You won these]

    L1 --> LOST[69 leads lost.<br/>62% leak rate.]
    L2 --> LOST
    L3 --> LOST

    style L1 fill:#fcc,color:#000
    style L2 fill:#fcc,color:#000
    style L3 fill:#fcc,color:#000
    style LOST fill:#f88,color:#000
    style W fill:#cfc,color:#000
```

**Speaker notes for Sai:**

> "Every Dubai brokerage looks like this. You pay Bayut and Property Finder
> for leads. They land in WhatsApp. Then most of them quietly disappear.
>
> No one replies in time. Two agents accidentally message the same lead.
> Nobody follows up after the first conversation.
>
> The numbers I'm showing here are the Dubai brokerage average. Your numbers
> may be better or worse, but every brokerage I have seen leaks somewhere
> between 35 and 60 percent.
>
> If you spend AED 8,000 a month on Bayut and Property Finder combined,
> roughly half of that goes into nothing. That is the problem we solve."

---

## Diagram 3: What Changes With Autometa AI

The simple flow. Same leads in, more viewings out. Lead-source-first view.

```mermaid
flowchart LR
    A[Bayut] --> AI[Autometa AI<br/>WhatsApp Receptionist]
    B[Property Finder] --> AI
    C[Instagram] --> AI

    AI --> R1[Replies in 12 seconds]
    AI --> R2[Qualifies budget,<br/>area, bedrooms,<br/>timeline, financing]
    AI --> R3[Matches your<br/>actual listings]
    AI --> R4[Asks your agent<br/>to confirm viewing]

    R4 --> AGENT[Your human agent<br/>taps Confirm in Slack]
    AGENT --> WIN[Confirmed viewing<br/>on agent's calendar]

    R2 --> FOLLOW[24 hour follow up<br/>if lead goes quiet]

    style AI fill:#cfc,color:#000
    style WIN fill:#cfc,color:#000
    style FOLLOW fill:#cfc,color:#000
    style AGENT fill:#fef,color:#000
```

**Speaker notes:**

> "Autometa AI sits inside your existing WhatsApp number. Your number does
> not change. Your agents do not change.
>
> When a Bayut lead messages, the AI responds in 12 seconds. It asks the
> qualifying questions you already wish your agents would ask. Budget. Area.
> Bedrooms. Timeline. Cash or mortgage.
>
> Then it matches the lead to YOUR listings, the ones you have on Bayut and
> Property Finder right now, and asks the lead if they want to view one.
>
> When the lead picks a time, the AI does NOT confirm. It asks your human
> agent in Slack. Your agent taps Confirm or suggests a different time. The
> agent stays in control.
>
> If the lead goes quiet, the AI sends one polite follow up at 24 hours.
> Then one more at 48. Then it stops. No spam.
>
> That is the entire product."

---

## Diagram 4: The AED Math

This is the slide that closes the deal. Make sure you have it on screen
when you say "AED 30,000 a month."

```mermaid
flowchart TD
    START[Today: 110 leads per week<br/>62% leak rate<br/>~41 viewings booked]
    AFTER[With Autometa: 110 leads per week<br/>22% leak rate<br/>~85 viewings booked]

    START --> MATH1[AED lost per week:<br/>69 leads x AED 75 lead cost<br/>= AED 5,175 wasted]
    AFTER --> MATH2[AED recovered per week:<br/>44 extra qualified leads<br/>x AED 75 lead cost<br/>= AED 3,300 saved]

    MATH1 --> MONTHLY1[AED 20,700 wasted<br/>per month]
    MATH2 --> MONTHLY2[AED 13,200 saved<br/>per month]

    MONTHLY2 --> ROI[Plus extra revenue from<br/>44 more weekly viewings.<br/>Even at 5% close rate<br/>and AED 50,000 commission,<br/>that is 2 extra deals/month]

    style START fill:#fcc,color:#000
    style MATH1 fill:#fcc,color:#000
    style MONTHLY1 fill:#f88,color:#000
    style AFTER fill:#cfc,color:#000
    style MATH2 fill:#cfc,color:#000
    style MONTHLY2 fill:#cfc,color:#000
    style ROI fill:#9f9,color:#000
```

**Speaker notes:**

> "Let me put a dirham number on this.
>
> If you pay Bayut and Property Finder roughly AED 75 per lead, and you lose
> 69 of every 110 leads to the leak, that is AED 5,175 wasted per week. Over
> AED 20,000 a month going into nothing.
>
> When the leak drops to 22 percent, which is what our system targets, you
> recover roughly 44 extra qualified leads per week. Even if your closing
> rate stays the same and only 5 percent of those become deals at AED 50,000
> commission per deal, that is two extra closings per month.
>
> The pilot pays for itself before week three of the first month."

**If broker pushes back on the numbers:** "Those are our averages from public
benchmarks. Your numbers will be different. The first thing we do in the
pilot is measure YOUR actual leak rate from YOUR last 7 days of WhatsApp
chat. That number goes in the contract. We do not promise improvement
against averages. We promise improvement against your real number."

---

## Diagram 5: Your Day With Autometa

For brokers who care about how their day changes. Personal, not abstract.

```mermaid
flowchart LR
    M[Morning<br/>9 AM]
    A[Afternoon<br/>2 PM]
    E[Evening<br/>9 PM]
    N[Late Night<br/>11 PM]

    M --> M1[Open Slack.<br/>Confirm 3 viewings<br/>that came in overnight]
    A --> A1[3 Slack pings:<br/>Layla confirms 2 viewings,<br/>reassigns 1 to Pranav]
    E --> E1[Daily 5 PM report<br/>arrives:<br/>22 leads today,<br/>14 qualified,<br/>6 booked]
    N --> N1[You sleep.<br/>AI handles the<br/>weekend leads.<br/>Slack alerts you<br/>if anything urgent]

    style M1 fill:#cfc,color:#000
    style A1 fill:#cfc,color:#000
    style E1 fill:#cfc,color:#000
    style N1 fill:#cfc,color:#000
```

**Speaker notes:**

> "This is how your day actually changes.
>
> You wake up at 9, open Slack, and you see three viewings already lined up.
> They came in overnight. Your agents will go run them today.
>
> Through the day, you get a Slack ping every time the AI needs your agent
> to confirm a viewing. Your agent taps a button. That is the entire
> interaction. No new app to learn.
>
> At 5 PM, a one line summary lands in Slack and on your WhatsApp. Today's
> numbers, your leak rate, your wins.
>
> At 11 PM you sleep. The AI does not. Your weekend WhatsApp inbox does not
> die anymore. If anything truly urgent comes up, you get a Slack alert.
> Otherwise, you rest."

---

## Diagram 6: The Pilot Offer

The close. Show this and stop talking. Wait for them to ask.

```mermaid
flowchart TD
    DAY1[Day 1<br/>Audit your last<br/>7 days of WhatsApp.<br/>Measure your<br/>real leak rate.]
    DAY3[Day 3<br/>Baseline confirmed.<br/>Locked in writing.]
    DAY7[Day 7<br/>System goes live.<br/>AI starts answering<br/>your WhatsApp.]
    DAY14[Day 14<br/>You see the first<br/>week of real data<br/>vs your baseline.]
    DAY30[Day 30<br/>30 percent leak rate<br/>reduction or<br/>full refund.]

    DAY1 --> DAY3
    DAY3 --> DAY7
    DAY7 --> DAY14
    DAY14 --> DAY30

    PRICE[AED 12,000 to 18,000<br/>flat pilot fee.<br/>50% on signing.<br/>50% on day 14.]

    GUARANTEE[The Guarantee:<br/>If your leak rate<br/>does not drop 30%<br/>by day 30,<br/>full refund.<br/>Bank transfer<br/>within 5 business days.]

    DAY30 --> GUARANTEE

    style DAY1 fill:#fef,color:#000
    style DAY3 fill:#fef,color:#000
    style DAY7 fill:#cfc,color:#000
    style DAY14 fill:#cfc,color:#000
    style DAY30 fill:#9f9,color:#000
    style PRICE fill:#ffe,color:#000
    style GUARANTEE fill:#9f9,color:#000
```

**Speaker notes:**

> "Here is what the pilot looks like.
>
> Day 1 to 3: I sit with your team. We measure your actual leak rate from
> your last 7 days of WhatsApp. That number gets written into the contract.
> We are not measuring against averages. We are measuring against you.
>
> Day 4 to 6: We deploy the system on your WhatsApp number.
>
> Day 7: It goes live.
>
> Day 14: You see one full week of real data.
>
> Day 30: I come back, we look at the numbers together. If your leak rate
> has dropped by 30 percent or more, you keep the system. If it has not, I
> refund you in full. Bank transfer within 5 business days. No arguments.
>
> Pilot fee is between AED 12,000 and 18,000 flat, depending on the size of
> your operation. 50 percent on signing. 50 percent on day 14.
>
> Two slots open this June. If this resonates, let me know."

---

## Diagram 7: What Most Brokers Worry About

Pre-empt the three questions every broker asks. Show only if it comes up.

```mermaid
flowchart TD
    Q1[Worry 1:<br/>What if it gets<br/>something wrong?]
    Q2[Worry 2:<br/>Will it sound robotic<br/>and embarrass us?]
    Q3[Worry 3:<br/>Will my agents lose<br/>control of their work?]

    Q1 --> A1[The AI never quotes<br/>a price not in your inventory.<br/>It never promises a viewing<br/>without your agent's OK.<br/>Every reply is grounded<br/>in your actual listings.]

    Q2 --> A2[The first message tells<br/>the lead this is an AI.<br/>It speaks in your language,<br/>your tone, your brand.<br/>The lead can switch to a<br/>human anytime by typing<br/>HUMAN.]

    Q3 --> A3[Your agents confirm<br/>every single viewing.<br/>The AI requests, the human<br/>approves. You can pause<br/>the AI from Slack with<br/>one command, anytime.]

    style Q1 fill:#fcc,color:#000
    style Q2 fill:#fcc,color:#000
    style Q3 fill:#fcc,color:#000
    style A1 fill:#cfc,color:#000
    style A2 fill:#cfc,color:#000
    style A3 fill:#cfc,color:#000
```

**Speaker notes (use these answers verbatim):**

> "Three questions every broker has, and the honest answers.
>
> First, what if it gets something wrong. The AI cannot quote a price that
> is not in your listings. It cannot promise a viewing without your agent
> tapping Confirm. Every fact in every reply is grounded in your real
> inventory. If it does not know, it says it will check with your agent.
>
> Second, will it sound robotic. The first message clearly tells the lead
> they are talking to an AI assistant. After that, it speaks like a friendly
> receptionist who knows your inventory. The lead can switch to a human
> anytime by typing HUMAN. Most do not.
>
> Third, will your agents lose control. They confirm every viewing in Slack
> with one tap. They reassign with one reply. You can pause the AI for the
> whole brokerage from Slack with one command, anytime. The AI works for
> them, not over them."

---

## Order to use these in the Loom

The narrative arc: hook them with the magic, show them the pain, explain
the simple flow, drop the AED math, humanize the change, close with the
guarantee.

| Order | Diagram | Purpose | Loom airtime |
|---|---|---|---|
| 1 | Diagram 1 — A Real Conversation | The hook. Show what their customer will see. | 75 sec |
| 2 | Diagram 2 — Where Your Leads Go Today | The pain. Why this matters now. | 60 sec |
| 3 | Diagram 3 — What Changes With Autometa AI | The simple system flow. | 60 sec |
| 4 | Diagram 4 — The AED Math | The closer. Dirham numbers. | 60 sec |
| 5 | Diagram 5 — Your Day With Autometa | The personal change. Humanize it. | 45 sec |
| 6 | Diagram 6 — The Pilot Offer | The close. 14 days, refund guarantee. | 60 sec |
| 7 | Diagram 7 — Worries | Only if asked, or as final FAQ. | optional |

**Total Loom length target: 5 to 6 minutes.** Anything longer loses brokers.

---

## Why this order works

**Diagram 1 leads.** A broker has seen 100 sales decks open with "the
problem." Yours opens with "watch this conversation happen on your
WhatsApp at 9:30 PM Friday." It's concrete. It's their reality. It is
the magic moment.

**Diagram 2 follows.** Now that they've seen what's possible, the leak is
visceral. They feel the contrast.

**Diagram 3 explains.** Same leads in. AI in the middle. More viewings out.
Three boxes. They get it.

**Diagram 4 is the AED moment.** This is when their wallet starts paying
attention.

**Diagram 5 is personal.** It is no longer about systems. It is about
their dinner, their sleep, their weekend.

**Diagram 6 closes.** No more selling. The offer is on screen. You stop
talking. They speak first.

**Diagram 7 is on standby.** If they raise objections, you answer with
this. If they don't, you don't show it.

---

## Tips for the Loom recording

- Talk slow. Dubai brokers come from many language backgrounds. Slow English wins.
- Numbers > adjectives. "62 percent leak rate" beats "very high leak rate."
- Pause on Diagram 1 after the closing note. Let "you were at dinner" hang.
- Pause on Diagram 4. Let the AED math sink in for 5 seconds before continuing.
- Pause on Diagram 6. Do NOT explain the guarantee twice. Say it once, then silence.
- Personal close: end with "If you want to be one of the two June slots, message me on +971-X. Otherwise, no pressure, the offer stands."

---

End of pitch deck.
