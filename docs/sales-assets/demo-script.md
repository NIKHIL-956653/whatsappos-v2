# Live demo script (6 minutes, 5 scenes) + 2-min backup video script

> **Companion to [`docs/demo-runbook.md`](../demo-runbook.md)** which has the technical pre-flight (env vars, sandbox phone numbers, kill switches). This file is the broker-facing performance — what you say, what you click, in what order. Rehearse out loud 5 times before flying.
>
> Hard rules:
> - **6 minutes total.** If a scene runs long, cut from the next one. Going over time = losing the room.
> - **No slides.** Live on your phone, screen-mirrored to the broker's laptop or projector via QuickTime → AirPlay or USB-C → HDMI dongle. Carry both.
> - **One device fail will happen.** Have the backup video on your phone in landscape, in a folder named "Autometa Demo Backup", ready to play in one tap.

---

## Pre-demo (in the lobby, 90 seconds)

```
"Before I show you the bot, one thing — this isn't a deck.
 We're going to send real messages to a real WhatsApp number,
 see real replies, and book a real (test) viewing in your
 Google Calendar. If anything looks broken, that's the demo.
 Cool to film this? Helps me improve the pitch."
```

If they say no to filming, don't film. (You will have already recorded a backup of the same demo flow before flying — that's what becomes the asset for next pitches.)

---

## Scene 1 — The portal lead arrives (60 seconds)

**Setup:** Your laptop is open to the demo brokerage dashboard (`/dashboard/dubai-demo/leads`). Your phone is showing WhatsApp open, scrolled to the chat with the demo brokerage's number.

**You say:**

```
"Pretend you posted a 2-bed Marina Promenade listing on Bayut
 last night. At 11 PM tonight, this happens."
```

**You do:** Switch to a second laptop tab where you have a pre-staged Bayut "Contact Agent" email already drafted, send-to: `leads-dubai-demo@in.autometa-ai.com`. Hit Send.

**Within 30 seconds:** Your phone vibrates. The WhatsApp from the demo brokerage. Show the broker:

```
> Hi Sai, I'm Lina from Dubai Demo Realty. I saw your inquiry
> on Bayut about Marina Promenade 2BR. Want me to send you
> photos and the floorplan now?
```

**You say:**

```
"30 seconds, in their language. The lead is already in your
 dashboard tagged with the source. Let's see them qualify."
```

---

## Scene 2 — Qualification (90 seconds)

**You do:** Tap "Chat with AI now" on your phone. Welcome menu → buy-ready → intent picker → live_in → bedrooms picker → 2 → budget picker → AED 2M-3M → financing picker → mortgage.

**You narrate as the taps happen:**

```
"Pickers, not free text. Every tap saves us 30 seconds of
 transcription, makes the data clean, drops the misclassification
 rate to near zero."

[at the intent picker]
"This question is new — it tells the bot whether to ask about
 schools and commute or about ROI and payback years."

[at the financing tap]
"This one matters. Financed leads now get auto-routed to your
 mortgage advisor partner — referral fee captured. We'll see
 that in a second."
```

**Show the dashboard:** The lead row now shows budget_max, area, bedrooms, timeline, financing, intent all populated. Highlight the "Mortgage handoff" audit log entry on the right.

---

## Scene 3 — Matching listings + viewing booking (90 seconds)

**You do:** Reply to the bot's "Ready to see some matches?" with "yes". Bot fires `get_matching_listings`, shows 2-3 listings from the demo inventory.

**You say:**

```
"These are pulled from your real listing inventory. Not a
 web search, not a guess. If it isn't in your DB, the bot
 refuses to talk about it."
```

**You do:** Reply "Marina Promenade Tower 1". Bot calls `confirm_viewing`. Reply tap: "Yes, book it". Bot calls `ask_viewing_date` showing 3 dates from your real Google Calendar (with a fake event blocking one slot so the broker sees the filter at work).

**You say:**

```
"Real Google Calendar. We block out times you're already
 booked — see, Saturday at 4 is missing because I put an
 event there 5 minutes ago. Lead picks Sunday 6 PM."
```

**You do:** Tap Sunday 6 PM. Bot calls `ask_viewing_time`, lead picks 18:00. Bot fires `request_viewing` → viewing is in proposed state.

---

## Scene 4 — Agent gets notified (60 seconds)

**You do:** Show your OTHER phone (or a second WhatsApp account on the same phone if Sai has the WA dual-account setup), which is the demo agent "Layla". She gets a Twilio template:

```
> New viewing request.
>
> Lead: Sai
> Property: Marina Promenade Tower 1, Dubai Marina
> When: Sun 18 May, 18:00 GST
> Sale: AED 2,350,000
>
> [Confirm]  [Suggest new time]  [Reject]
```

**You say:**

```
"Layla's personal WhatsApp. No new app. No new password.
 She taps Confirm here, the lead gets a confirmation message
 in 2 seconds, the calendar updates."
```

**You do:** Tap Confirm on Layla's phone. Watch the lead's phone (Sai's) for the confirmation message:

```
> Confirmed — Layla will see you for Marina Promenade Tower 1
> on Sun 18 May, 18:00 GST.
```

**You say:**

```
"That whole flow took 3 minutes. Without this, you'd be calling
 the lead Saturday morning hoping they're still warm. By the
 time you call, three other brokerages already have."
```

---

## Scene 5 — Off-plan EOI (60 seconds)

**You do:** Switch to a fresh WhatsApp chat (or reset by tapping STOP then re-entering with a new test number if you have time). Tap "Buy a ready property" → bot picker → tap "Off-plan project". Bot asks for area → reply "Dubai Marina". Bot fires `ask_budget_range` → tap "AED 3M-5M". Bot asks completion window → reply "1-3 years". Bot fires `get_matching_off_plan` + `send_brochures` → 2 PDFs arrive on your phone as attachments.

**You say:**

```
"Off-plan is 60% of Dubai residential. The bot just sent the
 real brochures from your inventory — these are PDFs you
 uploaded to the dashboard. Now watch this."
```

**You do:** Bot fires `ask_eoi_interest` → 3 buttons appear. Tap "Yes, register".

```
> What's the best email to register you with?
> [you reply: sai@example.com]
>
> And your nationality?
> [you reply: India]
>
> Which unit type are you registering for?
> [you reply: 2BR]
>
> Floor preference — low, mid, high, or any?
> [you reply: high]
```

Bot fires `capture_eoi` then `escalate_to_human(reason='off_plan_eoi')`.

**You say:**

```
"That's an Expression of Interest. Your RERA code is now
 attached to this lead at the developer level. Without this,
 the lead walks into the developer's launch event and the
 in-house team takes the sale. With this, you keep the
 commission. Let me show you the EOI in the dashboard."
```

**You do:** Open `/dashboard/dubai-demo/eois`. Show the new EOI row with status=collected. Click Edit → flip to "Submitted" → show the CSV export with the broker's RERA code in the right column.

**You say:**

```
"You export that CSV, hand it to the developer's launch team,
 and your commission is locked. This is the single most
 important off-plan feature we built."
```

---

## Close (60 seconds, NO laptop, eye contact)

**You say:**

```
"Five things just happened on your phone. Lead came in from Bayut,
 bot qualified them in 3 languages, booked a real viewing on a real
 calendar, alerted your agent on their personal WhatsApp, and
 captured an EOI for off-plan with your commission code attached.

 Pricing is AED 1,470 a month, flat. The first 1-3 brokerages get
 30 days free in exchange for a weekly feedback call and a 6-month
 commit if it works. We're recruiting those slots this week.

 What would I need to show you to lock in the slot?"
```

**Then SHUT UP.** Let them respond. Don't fill silence. The silence does the closing.

---

## Common live-demo failure modes + fixes

| What breaks | Why | Fix on the spot |
|---|---|---|
| WhatsApp doesn't arrive within 30s | Twilio sandbox flaky, OR Postmark didn't parse | Apologize. Switch to backup video on your phone. "This is what it looks like when the network's better." Don't argue with the broker. |
| Bot replies in English to Arabic test message | Haiku language-detect misfire on short messages | Don't pause. Say "Let me reset" — kill the conversation, send a longer Arabic test message. Works second time. |
| Calendar slots empty | OAuth token expired | Skip Scene 3's calendar moment. Jump to "Lead picks a time directly" via free-text. Demo still works. |
| Picker buttons don't show on your phone | Twilio Content template SID not propagated to env | Don't pause. Continue with text fallback. Say: "On a real broker's account these are buttons." |
| Dashboard is slow | Railway cold start | Don't apologize for it (you'll draw attention to the lag). Use the lag to talk: "Notice how the lead is already in here." |

---

## 2-minute backup video script

Record this with QuickTime screen recording + phone-mirroring BEFORE flying to Dubai. Voice-over in English. Two purposes: (a) show when live demo fails, (b) attach to LinkedIn DMs as proof you're not vapor.

```
[0:00-0:15] Black screen, white text:
  "Dubai brokerages. Bayut and Property Finder generate 80% of your
   leads. By the time you call back Saturday morning, three other
   brokerages already messaged."

[0:15-0:30] Bayut lead form fill (screen recording):
  Voiceover: "Here's what happens with Autometa AI."

[0:30-0:45] WhatsApp arrival in 30 seconds:
  Voiceover: "30 seconds. Arabic, Hindi, or English, auto-detected."

[0:45-1:15] Picker flow + qualification:
  Voiceover: "Qualifies budget, area, bedrooms, financing in 4 taps."

[1:15-1:30] Viewing book on calendar:
  Voiceover: "Real Google Calendar. Real free slots. Lead picks."

[1:30-1:45] Agent confirm on personal WA:
  Voiceover: "Your agent gets the request on their personal WhatsApp.
              One tap to confirm."

[1:45-2:00] Dashboard showing lead row + EOI:
  Voiceover: "Everything lands in your dashboard. AED 1,470 per month.
              First three Dubai brokerages: 30 days free.
              Sai, Autometa AI."

[2:00] End frame with: WhatsApp number + autometa-ai.com
```

Export at 1080p, MP4, under 30MB so it sends cleanly on WhatsApp Business. Carry it on phone + in a Drive folder + on the laptop. Three copies.
