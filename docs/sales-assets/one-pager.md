# One-pager (source for the printed PDF)

> Print this on one A4 page, single-sided. Hand it over at the end of a demo — never use it as the opener. The conversation is the pitch; the paper is the takeaway.
>
> Convert to PDF via Pages, Word, or `pandoc one-pager.md -o one-pager.pdf` (use the gstack-make-pdf skill in this repo).

---

```
╔══════════════════════════════════════════════════════════════╗
║                                                              ║
║              A U T O M E T A   A I                           ║
║                                                              ║
║       WhatsApp AI receptionist for Dubai brokerages          ║
║                                                              ║
╚══════════════════════════════════════════════════════════════╝
```

## The problem

A lead fills your Bayut form at 11 PM Friday. You see the email Saturday morning at 10. You call. Ahmed has already been messaged by 3 other brokerages overnight. He's cold. The deal is gone.

Industry data: a lead contacted in under 5 minutes converts roughly **9× better** than one contacted in over an hour. In Dubai, brokerages typically take 8-14 hours.

## What Autometa AI does

When Ahmed fills the Bayut form, our system WhatsApps him in under 30 seconds, in Arabic, Hindi, or English. The AI:

- Qualifies him on budget, area, bedrooms, timeline, financing
- Answers his questions about the listing from your verified inventory
- Proposes specific viewing times from your real Google Calendar
- Hands your human agent a 90%-complete profile, with one tap to confirm the viewing
- Captures EOI for off-plan with your RERA code attached, locking in your commission attribution

Your agents stop chasing leads in the WhatsApp graveyard. They take the warm ones to the door.

## What it's NOT

- Not a CRM. Pairs with PropSpace, MasterKey, MyCRM. The lead history is yours.
- Not a chatbot. Every reply is grounded in your actual listings. It refuses to make things up.
- Not your salesperson. Humans confirm every viewing. The bot never auto-books.

## Pricing

**AED 1,470 per month, flat, per brokerage.** Billed monthly. No setup fee. No per-lead charge. All variable costs (AI, Twilio, OpenAI) bundled in.

- 6-month upfront: AED 7,350 (saves AED 1,470 vs monthly)
- Month-to-month: AED 1,840

**First 1-3 Dubai brokerages get a free 30-day pilot** in exchange for: weekly feedback calls, case-study rights, and a 6-month commit at AED 1,470/mo if the pilot delivers.

## What it integrates with on day one

Bayut · Property Finder · Dubizzle (lead capture via email-bridge)
Twilio WhatsApp Business · Google Calendar · your existing brokerage Slack OR WhatsApp for agent notifications
Optional: your mortgage advisor partner (we route financed leads to them and you keep the referral fee)

## Compliance

- RERA Trakheesi permit numbers auto-included on every listing description the bot sends
- Single-tenant per Supabase project: your data stays in your database, not in a shared multi-tenant pool
- UAE PDPL right-to-erasure flow built in (lead asks to be deleted, you approve in one tap, all PII is anonymized)
- We never invent prices, addresses, or property details — the bot is hard-coded to refuse and escalate

## Founder

**Sai Abhinav Dunna**, founder, Autometa AI
WhatsApp: +91-XX-XXXX-XXXX (Dubai sim during pilot 1)
Email: abhi@autometa-ai.com
Web: autometa-ai.com

---

**Free pilot offer expires once we have 3 signed.** First in, first served.
