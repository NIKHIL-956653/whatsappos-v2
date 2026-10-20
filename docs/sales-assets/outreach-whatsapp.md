# WhatsApp outreach templates — 3 variants

> Stage 1 of the Dubai motion. Target: 50 personalized messages per day for 5 days, May 27 – Jun 1. Goal: 10-15% reply rate, leading to 15-20 in-person demos in Stage 2.
>
> **Channel rule:** WhatsApp first, not email. Dubai brokers live in WhatsApp; using WhatsApp to pitch a WhatsApp product is on-brand and harder to ignore than a cold email.

## Sender setup

- Send from Sai's personal Dubai number, NOT the Autometa Twilio number. WhatsApp deprioritizes business-number outreach.
- Save each broker's name + brokerage in your contacts BEFORE messaging — broker sees "Sai Dunna" not a random number.
- 50 messages a day, spread across 8-12 hours, NOT in bursts. Bursts trigger WhatsApp's anti-spam.

## Personalization slots

Every template has these variables. Fill them in BEFORE sending — never leave a `{{...}}` placeholder visible.

- `{{broker_first_name}}` — broker's first name (Ahmed, Layla, Hisham, etc.)
- `{{brokerage_name}}` — exact brokerage name as they list it on Bayut
- `{{specific_listing_or_area}}` — one specific listing they posted recently, OR the area they specialize in. Drawn from 60 seconds of Bayut research before sending.

---

## Template A — "I built a thing" (most direct)

```
Hi {{broker_first_name}}, this is Sai from Autometa AI. I built a WhatsApp AI receptionist specifically for Dubai brokerages. It qualifies leads from Bayut and PF before they go cold, in Arabic, Hindi or English, 24/7.

Saw {{brokerage_name}} is active in {{specific_listing_or_area}}. Worth a 15-minute coffee next week? I'll show you live on my phone, not a deck.
```

**Why this works:** opens with self-introduction (Dubai expects directness), names the actual product, names the specific pain (leads going cold), name-checks the broker's actual market. Calls for a 15-min meeting, not a 1-hour demo.

**Edit before sending:** sub in their brokerage name and one specific listing. If they recently posted a hot listing in Marina, mention Marina. Takes 60s of Bayut browsing per broker.

---

## Template B — "Speed-to-lead" (problem-led)

```
Hi {{broker_first_name}}, quick question for {{brokerage_name}}.

When a lead fills your Bayut form at 11pm Friday, what's your typical time to respond? Most Dubai brokers I talk to say 8-14 hours. By the time they call, 3 other brokerages have already messaged.

I built a WhatsApp AI that responds in 30 seconds, in Arabic, Hindi or English, and only escalates to your agents once the lead is qualified. 1-3 brokerages get a free 30-day pilot. Want the slot?

Sai, Autometa AI
```

**Why this works:** asks a question instead of pitching. The question reframes the problem in their language. Free pilot creates urgency without sounding desperate.

**Use this template for:** brokers who post a lot but seem to engage slowly with their own listings (i.e., they themselves are the bottleneck).

---

## Template C — "Specific listing" (high-touch, low-volume)

```
Hi {{broker_first_name}}, I'm Sai from Autometa AI.

Saw your listing for {{specific_listing_or_area}} on Bayut. Beautiful unit.

I built a WhatsApp AI receptionist that catches leads on listings like this the moment they fill the contact form, qualifies them in Arabic/Hindi/English, and hands you a 90%-complete profile when they're ready for the viewing. Speed-to-lead drops from hours to under a minute.

Free 30-day pilot for the first few Dubai brokerages. 15-min meeting next week?

Sai
```

**Why this works:** name-checks a real listing (compliment, not flattery). Frames the AI as catching the lead, not replacing the agent. "90%-complete profile" is concrete.

**Use this template for:** specialty brokers (off-plan only, luxury only, one specific area). Higher touch, expect to send 5-10 of these a day, not 50.

---

## Reply playbooks

### "How much does it cost?"

```
AED 1,470/month flat per brokerage. No setup fee, no per-lead charge. All variable costs (Anthropic, Twilio, OpenAI) bundled in.

But the first 1-3 brokerages who sign with us get the first 30 days free in exchange for: weekly feedback calls + case-study rights + 6-month commit at AED 1,470/mo if it works.

Want the slot?
```

### "Does it really speak Arabic?"

```
Yes, MSA suitable for Khaleeji and Levantine speakers. Auto-detects from the lead's first message. Hindi too. Native validator review before we go live with each broker so the tone is right for your customer base.
```

### "We have a CRM already"

```
Different layer. CRM stores leads after they come in; we catch them in the 60 seconds before they go cold. Most brokers run both. We can also push to PropSpace / MasterKey if you want.
```

### "I want to think about it"

```
Of course. I'm in Dubai through end of June if you want to see it live. Free pilot offer is open until we have 3 signed; after that we charge from day 1. No pressure either way.
```

Don't chase. If they don't reply after a soft "see it live" close, archive them and move on. The market is big enough.

---

## What NOT to write

Things that mark you as a cold-outreach hustler and tank your reply rate:

- "Hope you're doing well!" — empty filler
- "I came across your profile" — they know you didn't, you're cold-messaging
- Multiple paragraphs before the ask — Dubai brokers skim
- Pasting a one-pager image as the first message — looks like spam
- Promising specific revenue numbers ("you'll close 5x more deals!") — broker math is not your math
- Following up more than once if they don't reply — be respected, not desperate
