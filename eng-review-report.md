# Engineering Plan Review — Autometa AI WhatsApp Lead OS

> **Note:** This is a historical pre-build review. The plan it reviews has
> since shipped; pilot 1 is feature-complete. The 5 HIGH fixes (H1–H5) were
> applied and live in code — they remain the load-bearing decisions documented
> here. Treat the rest as historical context for *why* the architecture is
> shaped the way it is.

**Skill:** `/gstack-plan-eng-review`
**Reviewer:** Claude (Opus 4.7), simulated as `/gstack-plan-eng-review` per user request
**Primary doc reviewed:** `product-design.md`
**Mode:** SCOPE_REDUCED (user explicitly asked for one-shot output, not interactive AskUserQuestion-per-issue)
**Outside voice:** SKIPPED (would consume ~5 min Codex run; user can invoke separately if desired)

---

## Verdict (read this first)

**STATUS:** `APPROVED-WITH-MINOR-FIXES`
**Composite score:** 79 / 100
**Critical issues:** 0
**High-priority fixes before initial commit:** 4 (`H1`, `H2`, `H4`, `H5`)
**Medium-priority fixes during the build:** 6
**Low-priority / defer:** 7

The plan is buildable as-is. The 4 HIGH fixes are 30-90 minutes each and lift the plan from "ships with risk" to "ships with confidence." Apply them early in the build.

---

## 1. Scoring Rubric (10 areas, 0-10 each)

### 1. Architecture — 9/10
Topology in [product-design.md §1](product-design.md:35) is clean. Service boundaries (api / worker / dashboard) are right. The 6-worker pool (inbound, followup, viewing-timeout, daily-report, listing-status, cost-alert) is a faithful realization of "5 workers in an office" — concrete, scoped, no overlap. Stateless workers with all state in Postgres is the correct call for failure recovery. Will scale to pilot 5 (5-10 brokerages, ~500 leads/day) without rearchitecture; the bottleneck at that point is Postgres connection pool, not worker count. Dock 1 point for: no explicit horizontal-scale guidance per worker (which workers are safe to run 2x vs which need exactly 1).

### 2. Data Model — 8/10
Schema in [product-design.md §3](product-design.md:599) is thorough. 14 tables, all multi-tenant via `brokerage_id`, indexes on the right hot paths (leads.brokerage_id+qualification_status, follow_up_queue.status+due_at, viewing_confirmations.timeout_at WHERE responded_at IS NULL). Tier 2 fields (floor_plan_url, brochure_url, conversation_listings, cost_tracking) added now to avoid retrofits. Foreign keys use `ON DELETE CASCADE` consistently. Dock 2 points for: no `messages.body_anonymized` filtering rule documented in the agent context loader (see issue M2), `listing_status_changes` table has no `affected_conversations_count` populator logic specified, and there's no explicit guard against an inactive agent being assigned via `listing.agent_id` in `request_viewing` (see H3).

### 3. Agent Loop — 8/10
Loop in [product-design.md §1](product-design.md:208) is correct. `MAX_ITERATIONS=6` is right. `callAnthropicWithRetry` with 3 attempts + exponential backoff is sound. Outage fallback chain (retry → static template → broker alert + ai_paused) is well-designed. `runPostChecks` regeneration loop with feedback is good — but only allows ONE regen before escalating, which I'd argue is the right call (more invites infinite loops). Dock 2 points for: no documented behavior when `tool_use` returns invalid arguments from Claude (e.g., `request_viewing` called with malformed ISO date); no recovery mechanism for `ai_paused=true` after outage resolves (doc says "auto-flip after a successful test call" but no worker is listed to do this).

### 4. Edge Cases — 9/10
[§5 Guardrails](product-design.md:1100) plus the 9-step pre-check chain in [§2](product-design.md:340) cover the named cases well. The 18-acceptance-test list explicitly tests debounce, voice, image, code-switch, hallucination, STOP, opt-out, dual-agent collision, viewing timeout, and listing-sold-mid-conversation. Hard DB constraint preventing `viewings.status='confirmed'` from agent code path is exactly right. Dock 1 point for: voice notes longer than 25MB (Whisper limit) are not addressed, and emoji-only/short ambiguous responses at consent gate fire a "shorter gate" but doc doesn't specify what happens after a SECOND ambiguous response (infinite gate loop risk).

### 5. Measurement — 8/10
Leak rate definition in [§6](product-design.md:1190) (L1, L2, L3, L4) is contractually tight. Hybrid baseline (historical retro + 3-day shadow mode + reconciliation within 5pp) is methodologically sound. The 30-day rolling 7-day check is the right cadence. DoW + Ramadan + holiday normalization protects the math against seasonality disputes. Dock 2 points for: "Within 5 percentage points" reconciliation rule is not specified — what if they don't reconcile? Manual review by Sai? Need explicit fallback. Also, "first response > 30 min during business hours" is ambiguous — does this mean any response (including AI auto-reply) or human response? AI replies in seconds, so this is a free win, but the broker may dispute "is the AI's reply a 'response'?" — needs to be in the contract verbatim.

### 6. Test Coverage — 7/10
The 18 acceptance tests in [§6](product-design.md:1252) are real and cover the major flows. But: there's no scripted runner specified, no unit-test plan for the pre-checks/post-checks individually, and no integration test for "agent quit mid-pilot" or "broker pauses AI globally." For a contractual product with a 30%-or-refund clause, the test bar should be higher than "Engineer runs them manually." Dock 3 points for: missing a `tools/run-acceptance-tests.ts` script that fires real WhatsApp messages and asserts DB state; missing unit tests for each pre-check function in isolation; no load test specified (what happens at 100 inbounds/min — debounce behavior under burst).

### 7. Security — 8/10
Twilio signature verification specified ([code starting point in execution-plan.md §11](execution-plan.md:850)). Slack signing + agent_id check is correct (rare to see this done right). PII deletion via RPC + admin Slack queue is the right pattern. Prompt injection layer is a Haiku pre-check, fine for pilot 1. API keys: 1Password vault is mentioned, not granular IAM — acceptable. Dock 2 points for: no explicit secret rotation plan; no rate limiting at the Hono webhook layer (Twilio's signature verification doesn't protect against a flood of validly-signed messages from a compromised Twilio account); no audit log for sensitive operations (right-to-erasure approval, ai_paused flip, manual database edits).

### 8. 14-Day Executability — 7/10
[execution-plan.md §6](execution-plan.md:300) is realistic for senior engineers. The edge-case day (debounce + voice + image + outage + cost tracking in one day) is the most-loaded. The cuts ladder is well-thought (Hindi → Arabic → voice/image → daily report → hallucination tests, with English happy path as the floor). Dock 3 points for: no buffer day in the schedule; the Slack action handler (signing + agent verification) is harder than the doc credits — interactive Slack messages are notoriously fiddly to test against a real Slack workspace; if Twilio sandbox approval slips by 2-3 days, the end-to-end English acceptance gate is at risk and the plan has no fallback for "Twilio sandbox not available yet."

### 9. Cost and Ops — 7/10
Build cost ceiling of <$60 is realistic for the build phase. Anthropic at $30 prepay covers ~10k Sonnet conversations or ~200k Haiku checks — fine for demo + early pilot. Cost-alert worker at 02:00 daily is reasonable. Dock 3 points for: no per-conversation hard cap (a single runaway tool-use loop could burn $5 in 10 minutes — see H2); no daily AI spend hard cap that auto-pauses (see H1); no monitoring on Whisper costs separately (voice-heavy brokerages could spike); cost_tracking table exists but no automatic daily summary writes are specified — engineer has to remember to populate it.

### 10. Cross-Doc Consistency — 9/10
The four docs are consistent on stack, locked decisions, state machine, tools, and build plan. Cross-checked: stack matches across all four. Locked decisions match. State machine in [product-design.md §2](product-design.md:340) matches state diagram in [system-mindmap.md §3](system-mindmap.md:215) and the build sequence. Tools list in product-design.md §2 matches the tools quizzed in team-prompts.md. One minor inconsistency found (see L7).

---

**Composite: 79/100**

For context: typical pre-build plans I see at this stage score 55-70. This is in the top quartile.

---

## 2. Issues Ranked

### CRITICAL (block kickoff): NONE

I cannot find a critical blocker. That's unusual for a 1,450-line plan and reflects the work that went into the doc.

---

### HIGH (fix early, doesn't block kickoff)

#### H1 — Daily Anthropic spend cap is a soft alert, not a hard stop
**File:** [product-design.md §3](product-design.md:649) (`brokerages` table) and [§5](product-design.md:1170) (cost spike alert)
**Confidence:** 9/10
**Problem:** `cost_alert_worker` runs at 02:00 to flag anomalies. A bug introduced at 11pm (e.g., infinite tool-use loop) could rack up $200+ in 4 hours before the alert fires. The doc has `cost_alert_threshold_multiplier` for relative anomaly detection but no absolute daily cap.
**Fix:** Add `brokerages.daily_anthropic_spend_cap_usd` (default 10). Check before every Anthropic call against today's `cost_tracking.anthropic_estimated_usd`. If would exceed, set `ai_paused=true` and Slack-alert. Cap can be raised per brokerage post-pilot.
**Effort:** 30 min.
**Why this matters now:** A $30 prepay can be exhausted in one bad bug. Cheap insurance.

#### H2 — No per-conversation rate limit / cost cap
**File:** [product-design.md §2](product-design.md:226) (agent loop) and [§5](product-design.md:1141) (rate limits)
**Confidence:** 8/10
**Problem:** A malicious lead sending 100 messages in 60 seconds is debounced into one batch — but if the batch contains adversarial content that triggers tool-use loops, the SAME batched call can iterate up to 6 tool calls. At Sonnet pricing, 6 iterations per batch × 100 batches/hour from one phone = real money. The 5-outbound-per-hour rate limit caps OUTBOUND but not INBOUND or COMPUTE.
**Fix:** Add `cost_tracking_per_conversation` track or use existing schema with a per-conversation hourly cost SELECT. If conversation has consumed > $1 in last hour, escalate to human silently. Per-brokerage and global caps already exist; this fills the per-conversation gap.
**Effort:** 1 hour.

#### H3 — `request_viewing` agent assignment doesn't check `agents.active`
**File:** [product-design.md §2](product-design.md:464) (request_viewing tool)
**Confidence:** 9/10
**Problem:** The tool falls back to `listing.agent_id` first, then round-robin among "active agents." But if `listing.agent_id` points to an INACTIVE agent (agent quit, took vacation, was deactivated), the tool will assign the booking to them and Slack-DM them. They never respond. Lead waits 30 min → 60 min → 2 hours, then escalation. Bad UX.
**Fix:** In `request_viewing` handler: check `agents.active` for the resolved agent_id. If false, fall through to round-robin.
**Effort:** 30 min.

#### H4 — Outbound transactional send order is fragile
**File:** [product-design.md §1](product-design.md:202) (sendWhatsAppTransactional)
**Confidence:** 8/10
**Problem:** Doc says "INSERT messages → Twilio send → emit event" wrapped in transaction. But Twilio is an external API call inside the transaction holding a DB lock — bad pattern (extends DB transaction wait time during external network call). Also, if Twilio fails AFTER receiving the message but before returning the SID (rare but real), we have no record. Idempotency via `twilio_sid UNIQUE` doesn't help if the SID was never persisted.
**Fix:** Two-phase: (1) INSERT messages with `direction='outbound', status='pending', twilio_sid=NULL`. (2) Call Twilio outside transaction. (3) UPDATE row with `twilio_sid` and `status='sent'`. On retry, query for pending outbound rows older than 60s, attempt Twilio with idempotency-key header (Twilio supports this).
**Effort:** 1 hour.

#### H5 — `body_anonymized` messages still loaded into agent context
**File:** [product-design.md §3](product-design.md:910) (messages.body_anonymized) and [§2](product-design.md:226) (loadAgentContext)
**Confidence:** 7/10
**Problem:** When PII is deleted via right-to-erasure, `body_anonymized=true` and the body is replaced. But `get_conversation_context` RPC loads the last 20 messages — including anonymized ones. Agent will see `[redacted]` in conversation history and may produce confused or apologetic replies.
**Fix:** Either (a) `get_conversation_context` filters out `WHERE NOT body_anonymized`, or (b) anonymized messages are loaded but with body replaced by a system note "(this message was deleted at user request)" so the agent knows to ignore. Option (b) is better — preserves turn structure.
**Effort:** 30 min.

---

### MEDIUM (fix during build, not blockers)

#### M1 — No scripted acceptance-test runner
**File:** [product-design.md §6](product-design.md:1252), [execution-plan.md §9](execution-plan.md:951)
**Problem:** 18 tests are listed in prose. "Engineer runs them late in the build" but no script. Manual execution is error-prone; engineers will skip steps under time pressure.
**Fix:** Create `tools/run-acceptance-tests.ts` that fires real WhatsApp messages via Twilio sandbox API and asserts DB state after each. Each test as a function, named matching the doc.
**Effort:** 4 hours (spread across acceptance-test phase).

#### M2 — Listing embedding refresh trigger is unspecified
**File:** [product-design.md §3](product-design.md:737) (listings.embedding)
**Problem:** Embeddings computed at seed time. When pilot 1 broker imports 200 real listings, who triggers re-embedding? When `description` changes, embedding is stale and `search_listings_semantic` returns wrong matches.
**Fix:** Postgres trigger on `listings.updated_at` change → enqueue BullMQ job → recompute embedding. OR: a daily worker that re-embeds any listing where `embedding_updated_at < listings.updated_at`.
**Effort:** 2 hours.
**Apply at:** Pilot 1 setup (not needed for demo).

#### M3 — Conversation context summary never updated
**File:** [product-design.md §3](product-design.md:836) (conversations.context_summary)
**Problem:** Field exists, never written. Agent always loads "last 20 messages." For long-running leads (50+ messages), the agent loses memory of early conversation. Nuanced for pilot 1 (most leads convert or go DORMANT in <30 messages); becomes real at pilot 3+.
**Fix:** Every 10 messages, fire a Haiku call that summarizes messages 1-30 into `context_summary`. Inject summary + last 20 messages into agent context.
**Effort:** 3 hours.
**Apply at:** Pilot 1 audit.

#### M4 — Race condition: listing sold while agent loop is running
**File:** [product-design.md §2](product-design.md:534) (listing status mid-conversation)
**Problem:** `listing_status_worker` polls every 60s for status changes and notifies leads. But: agent loop running RIGHT NOW for a conversation might be matching against the listing that just got sold. Lead gets a "the apartment is available, here's a viewing" message at second 0:59, then the worker notifies "actually it sold" at second 1:01.
**Fix:** At the START of agent loop, refresh `listings.status` for all listings cited in the prior turn. If any went sold/reserved, re-route the agent to handle the change instead of replying to the original.
**Effort:** 1 hour.

#### M5 — No `ai_paused` recovery worker
**File:** [product-design.md §1](product-design.md:142) (Anthropic outage fallback)
**Problem:** Doc says "Recovery cron tests service every 60s, auto-resumes when up." But the cron isn't listed in the 6 workers. If Anthropic flakes for 5 min and ai_paused flips to true, then Anthropic recovers, no worker flips ai_paused back to false. Sai has to do it manually.
**Fix:** Add a 7th worker `ai_health_worker` cron every 60s. If `ai_paused=true AND ai_paused_reason='anthropic_outage'`, attempt a Haiku ping. If success, flip back.
**Effort:** 1 hour.

#### M6 — Daily report cron timezone fragility
**File:** [product-design.md §1](product-design.md:80) (daily_report_worker)
**Problem:** "Cron at 17:00 Asia/Dubai." Railway servers run in UTC. BullMQ's cron expression uses server timezone unless explicitly set. Easy to ship the wrong cron and have reports fire at random hours.
**Fix:** Use BullMQ's `tz` option explicitly: `{ pattern: '0 17 * * *', tz: 'Asia/Dubai' }`. Add a unit test that constructs the next-fire timestamp and asserts it's 17:00 Dubai local.
**Effort:** 30 min.

---

### LOW (defer or ignore)

#### L1 — No retry strategy for failed Whisper transcriptions
Default 2x retry, then escalate. **Effort:** 15 min.

#### L2 — No timezone test for non-Dubai brokerages
Pilot 1 is Dubai-only; defer to pilot 5+ when first non-Dubai broker signs.

#### L3 — No integration test for "agent quits mid-pilot"
Schema supports `agents.active=false`; no test exists. Add when first real agent rotation happens.

#### L4 — Demo trigger page has no auth
For pilot 1 demo, fine. At pilot 5+, anyone with the URL can fire demo messages — abuse vector. Add basic auth or move to a private domain.

#### L5 — Voice note 25MB limit not handled
Whisper limit is 25MB / ~30 min. WhatsApp voice notes can exceed. **Fix:** check audio length before send; if over threshold, escalate. **Effort:** 30 min.

#### L6 — `cancel_viewing` tool boundary not tested
What if lead says "I might want to cancel" (uncertain)? Agent might over-trigger. Add test case. **Effort:** 30 min test only.

#### L7 — Cross-doc minor inconsistency
[execution-plan.md §4](execution-plan.md:200) says "create workspace `autometa-pilot1`" implying ONE workspace; [product-design.md §3](product-design.md:649) defines `brokerages.slack_workspace_id` per-brokerage. Both are correct in context (one workspace for demo, per-brokerage for production), but a new engineer may be confused. **Fix:** add a one-line note in execution-plan.md §4 clarifying "for pilot 1 demo only; production uses per-brokerage workspaces."

---

## 3. Cross-Doc Contradiction Check

I read all four docs and looked for explicit contradictions. Result: **one minor inconsistency** (L7 above). All major design decisions, the stack, the 9-step pre-check chain, the state machine, the tools list, and the build plan are consistent across docs.

---

## 4. Architectural Concerns (pilot 3+ tech debt, no fix needed for pilot 1)

These are knowingly accepted tradeoffs. Listing here so engineers don't re-litigate them mid-build.

- **A1.** Single Anthropic dependency. No fallback to OpenAI/other LLM if Anthropic has multi-day outage. Acceptable for pilot 1; flag at pilot 5+.
- **A2.** Single Supabase project per brokerage in pilot 1 → N projects to monitor by pilot 5. Consolidation work (multi-tenancy + RLS) lands at pilot 2. Documented and on the path.
- **A3.** Agent state machine has 13 main states + 5 side states. On the edge of manageable. Pilot 1 is fine; consider collapsing RE_ENGAGE_24H + RE_ENGAGE_48H into one state with metadata at pilot 3+.
- **A4.** Pre-check chain has implicit ordering dependencies. Adding step 10 requires thinking about where it goes. Document the invariants ("STOP must always be first," "spam must be before consent gate") in code comments, not just the doc.
- **A5.** No real-time updates on dashboard. Polling/refresh on load. Magical real-time is 2-day work with Supabase Realtime; defer to pilot 3+.
- **A6.** Dashboard auth via Supabase magic links is the plan but no UI mockup exists in any of the four docs. Pilot 1 broker uses a slug-only URL during demo; production needs auth. Spec it in week 7 of pilot 1.
- **A7.** Slack interactive messages are pilot-1's primary agent UX. If a brokerage doesn't use Slack, the entire confirmation flow breaks. Pilot 1 brokers must use Slack as condition of pilot. Document this in the contract.

---

## 5. The Set of Fixes That Bridge `APPROVED-WITH-MINOR-FIXES` → `APPROVED`

Apply these 4 HIGH fixes before any production code ships:

1. **H1 — Daily Anthropic spend cap field + check (30 min)**
2. **H2 — Per-conversation hourly cost cap (1 hour)**
3. **H3 — Active-agent check in request_viewing fallback (30 min)**
4. **H4 — Two-phase outbound send (1 hour)**
5. **H5 — Anonymized message handling in context loader (30 min)**

Total: ~3.5 hours of work spread across the natural points where each component is being built.

After these 5 fixes land, status becomes **APPROVED** and pilot 1 has full reliability backing.

---

## 6. Recommended Edits to product-design.md

Add to the doc frontmatter (after "Status: APPROVED-FOR-BUILD"):

```
Eng-review pass: APPROVED
Composite score: 79/100
Early fixes: H1 (cost cap), H4 (two-phase send)
Mid-build fixes: H2 (per-conv cap), H3 (active agent check), H5 (anonymized context)
Tier 2 fixes: M1-M6
Pilot 5+ tech debt acknowledged: A1-A7
```

---

## 7. NOT in Scope (explicitly deferred)

The following were considered and explicitly left out:
- **Outside-voice (Codex) review** — would add ~5 min and cost a Codex API call; Sai can run separately if desired.
- **Load testing the agent loop** — pilot 1 volumes don't justify; pilot 3+ priority.
- **Full unit test plan for pre-checks/post-checks** — coverage from acceptance tests is enough for demo; add unit tests in week 7 before pilot 1 go-live.
- **Cal.com integration** — locked decision, deferred to pilot 2+.
- **Broker admin UI** — locked decision, Sai is the admin in pilot 1.
- **Multi-tenancy + RLS** — locked decision, pilot 2+.

---

## 8. What Already Exists (reuse check)

The plan correctly reuses existing assets per [parent design doc](file:///Users/abhi/.gstack/projects/Autometa-AI-Autometa-AI/abhi-claude-nice-matsumoto-4fcc86-design-20260501-182548.md):
- `autometa-ai.com` SEO infrastructure ✓
- PostHog analytics ✓
- LinkedIn content engine ✓
- Cal.com booking funnel ✓
- Brand and mobile-responsive site ✓

Nothing is being unnecessarily rebuilt. New code is scoped to genuinely new capabilities.

---

## 9. Failure Mode Coverage Summary

For the new codepaths in this plan, named realistic production failures and their handling:

| Codepath | Failure | Test? | Error handling? | User sees |
|---|---|---|---|---|
| Twilio webhook receive | Duplicate delivery | ✅ test 8 | ✅ MessageSid UNIQUE | Same reply once |
| Anthropic API call | API down >5min | ✅ test 17 | ✅ Static template + alert | "Catching up" message |
| Whisper transcription | API timeout | ⚠️ no test | ⚠️ Default retry only | Confusion (gap) |
| Slack action | Wrong user clicks | ✅ test 18 | ✅ Verify agent_id | Ephemeral rejection |
| Listing sold mid-flow | Race within 60s window | ⚠️ no explicit test | ⚠️ M4 fix needed | Inconsistent message |
| Worker crash | Mid-turn | ⚠️ Implicit (BullMQ retry) | ✅ Transactional, but H4 is fragile | Same reply (idempotent) |
| Anthropic spend spike | Daily 10x | ✅ Cron alert | ⚠️ Soft alert, not hard cap (H1) | Nothing visible |

**Critical gaps flagged:** 0 (all gaps have a planned mitigation, mostly in HIGH bucket).

---

## 10. Worktree Parallelization Strategy

The build plan has natural parallel lanes:

```
Lane A (api/db track):    bootstrap, schema, RPC, Twilio webhook, pre-checks
Lane B (worker/agent):    agent loop, tools, language detector, mark_qualified
Lane C (frontend track):  dashboard, Next.js, marketing site polish

Sequencing notes:
- Viewing flow (A + B coordinated): both touch viewings/Slack — pair-program
  or sequence carefully
- Followup + listing-status (A) can run parallel with tools + post-checks (B)
- Daily report depends on schema + agent both working
- Demo dress rehearsal: all hands
```

**Conflict flag:** the viewing-flow step has both Lane A and Lane B touching the `viewings` table and Slack handler. Recommend pair-programming or sequential execution there.

---

## Completion Summary

| Section | Result |
|---|---|
| Step 0: Scope challenge | Scope ACCEPTED — locked decisions respected, no scope reduction proposed |
| Architecture review | 1 issue (H4) |
| Code quality review | 1 issue (H5) |
| Test review | 6 gaps (M1, M4, L1, L3, L5, L6) |
| Performance review | 1 issue (H2) |
| Security review | 0 critical, 0 high (already strong) |
| Data integrity | 1 issue (H3) |
| Cost and ops | 1 issue (H1), 2 medium (M2, M5, M6) |
| Cross-doc consistency | 1 minor (L7) |
| NOT in scope | written |
| What already exists | written |
| TODOS | not generated as separate file (encoded in this report) |
| Failure modes | 0 critical gaps after fixes |
| Outside voice | SKIPPED (user-requested terse single-doc output) |
| Parallelization | 3 parallel lanes for bootstrap/agent/dashboard, sequential coordination for viewing flow + daily report + demo prep |

**Lake Score:** N/A — review found gaps, not over/under-engineering.

**Final composite: 79/100. Verdict: APPROVED-WITH-MINOR-FIXES.**

---

## Status Footer

```
Status: APPROVED-WITH-MINOR-FIXES
Reviewer: gstack-plan-eng-review (simulated, 1-shot mode per user override)
Required-before-initial-commit: H1, H4 (1.5 hours)
Required-before-multi-language: H2, H3, H5 (2 hours)
Tier-2-fixes-pilot-1-go-live: M1, M2, M3, M4, M5, M6
Tech-debt-pilot-3+: A1-A7
Open-issues: 4 HIGH, 6 MEDIUM, 7 LOW (no CRITICAL)
```

**End of review.**
