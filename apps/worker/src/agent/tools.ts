import type Anthropic from "@anthropic-ai/sdk";

/**
 * Tool definitions passed to Claude Sonnet 4.6 in `tools` parameter.
 * Per product-design.md §2: get_matching_listings, get_listing_details,
 * search_listings_semantic, get_brokerage_info, get_agent_info,
 * mark_qualified, escalate_to_human, schedule_followup.
 *
 * request_viewing and cancel_viewing are added in Stage 3 (booking flow).
 *
 * The tool inputs match the RPC argument shapes in product-design.md §3.
 * Output schemas are documented in tool-handlers.ts.
 */
export const TOOLS: Anthropic.Messages.Tool[] = [
  {
    name: "get_matching_listings",
    description:
      "Search the brokerage's active listings for ones matching the lead's qualification fields. Returns up to 5 ranked listings (best match first). Use this once you have at least area+bedrooms+budget. Do NOT invent listings; only use what this returns.",
    input_schema: {
      type: "object",
      properties: {
        area: {
          type: "string",
          description:
            "The area or community exactly as the lead said it, in their language — 'JBR', 'مارينا', 'मरीना', 'Downtown' are all fine. The system resolves aliases, Arabic/Hindi names and light typos to the canonical area; the result includes area_searched showing what was resolved. Do not translate or expand it yourself.",
        },
        budget_min: {
          type: "number",
          description: "Lead's minimum budget in AED. Pass null if not stated.",
        },
        budget_max: {
          type: "number",
          description: "Lead's maximum budget in AED. Pass null if not stated.",
        },
        bedrooms: {
          type: "string",
          description:
            "Bedrooms count as a string ('1','2','3','4','studio'). Match the lead's preference.",
        },
        transaction: {
          type: "string",
          enum: ["sale", "rent"],
          description: "Whether the lead wants to buy or rent.",
        },
      },
      required: ["transaction"],
    },
  },
  {
    name: "get_listing_details",
    description:
      "Fetch full details for one listing (description, sqft, amenities, parking, photos, floor plan). Use this when the lead asks a question about a specific listing returned by get_matching_listings.",
    input_schema: {
      type: "object",
      properties: {
        listing_id: {
          type: "string",
          description:
            "The listing's UUID, copied EXACTLY from the `id` field of a prior get_matching_listings or search_listings_semantic result in THIS conversation — never from this description, never remembered, never invented. Format example only (not a real id): '123e4567-e89b-12d3-a456-426614174000'. A slug like 'marina-gate-1' is rejected.",
        },
      },
      required: ["listing_id"],
    },
  },
  {
    name: "search_listings_semantic",
    description:
      "Free-text fuzzy search over listings using vector embeddings. Use when the lead's request is qualitative (e.g., 'something near the metro with a sea view') and structured filters won't capture it. Returns up to 5 listings.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural language description of what the lead wants.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_brokerage_info",
    description:
      "Fetch the brokerage's office hours, RERA permit, languages, and contact info. Use when the lead asks about who you are or how to verify the brokerage.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_agent_info",
    description:
      "Fetch one agent's name, languages, and specialty area. Use to identify the agent who will confirm a viewing.",
    input_schema: {
      type: "object",
      properties: { agent_id: { type: "string", description: "Agent UUID." } },
      required: ["agent_id"],
    },
  },
  {
    name: "mark_qualified",
    description:
      'Mark the lead as qualified. ONLY call this once you have ALL FIVE fields: budget (with budget_max >= 200000 AED), area, bedrooms, timeline (not \'just looking\'), and financing. budget_min is OPTIONAL — if the lead didn\'t give a minimum, OMIT the field entirely. NEVER pass the string "null" or "undefined" — just leave it out.',
    input_schema: {
      type: "object",
      properties: {
        budget_min: {
          type: "number",
          description:
            "Lead's minimum budget in AED. OMIT this field entirely if not stated; do NOT pass null or 'null'.",
        },
        budget_max: { type: "number", description: "Lead's maximum budget in AED. Required." },
        area: { type: "string" },
        bedrooms: { type: "string" },
        timeline: { type: "string" },
        financing: { type: "string" },
        intent: {
          type: "string",
          enum: ["invest", "live_in", "flip", "unspecified"],
          description:
            "Optional. The lead's purchase intent if they answered the ask_intent picker earlier in this conversation. live_in = end-user, invest = yield-focused, flip = short-hold flipper. Omit if not asked (rent or off-plan flow).",
        },
      },
      required: ["budget_max", "area", "bedrooms", "timeline", "financing"],
    },
  },
  {
    name: "get_matching_off_plan",
    description:
      "Search the brokerage's off-plan / pre-launch projects matching the lead's criteria. Returns up to 3 projects (cheapest first within budget). Use this ONLY in the off-plan flow (after ask_transaction_type returned 'off_plan' and you've gathered budget + ideally area + completion_window). Do NOT invent projects — only use what this returns. Follow up with send_brochures, passing every returned project's id in one items array.",
    input_schema: {
      type: "object",
      properties: {
        area: {
          type: "string",
          description:
            "Dubai area the lead is interested in (e.g. 'Dubai Marina', 'Downtown Dubai', 'Palm Jumeirah'). Match the spelling the lead used. Omit or pass null if the lead said 'Anywhere' / 'No preference'.",
        },
        budget_max: {
          type: "number",
          description:
            "Maximum starting price the lead will consider, in AED. From ask_budget_range mapping: under_1m→1000000, 1_2m→2000000, 2_3m→3000000, 3_5m→5000000, 5_10m→10000000, 10m_plus→pass null (no ceiling).",
        },
        completion_window: {
          type: "string",
          enum: ["any", "ready_within_year", "1_to_3_years", "3_plus_years"],
          description:
            "When the lead wants the project to hand over. 'any' = no filter. 'ready_within_year' = expected_completion within 12 months. '1_to_3_years' = between 12 and 36 months. '3_plus_years' = more than 36 months out.",
        },
      },
      required: ["budget_max"],
    },
  },
  {
    name: "send_brochures",
    description:
      "Send the PDF brochures for ALL matching off-plan projects to the lead in ONE tool call. Pass an array of {project_id, caption} pairs — typically 1-3 items from a prior get_matching_off_plan result. Each item becomes its own WhatsApp media message; the lead receives them as a sequence of attachments. Call this ONCE per off-plan flow (not once per project). The turn continues after it returns: ALWAYS follow with ask_eoi_interest for the project the lead is most interested in (or the cheapest match) — never escalate instead.",
    input_schema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description:
            "1-3 brochures to send, in order. Each item is one outbound WhatsApp media message.",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              project_id: {
                type: "string",
                description:
                  "UUID of the off-plan project. Use the EXACT `id` from a prior get_matching_off_plan result. NEVER invent.",
              },
              caption: {
                type: "string",
                description:
                  "Short text (max ~200 chars) shown above this PDF in WhatsApp, e.g. 'Marina Shores by Emaar — 1BR/2BR/3BR from AED 1.7M, 80/20 payment plan, handover 2027.'",
              },
            },
            required: ["project_id", "caption"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Hand off to a human agent. Call this when (a) the lead asks for a human, (b) the lead is negotiating price, asking about market trends, mortgage, legal, or commission, (c) the lead is frustrated, (d) you don't have the data to answer accurately and would otherwise need to invent. NEVER answer questions you'd have to invent — escalate instead.",
    input_schema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          enum: [
            "lead_requested",
            "price_negotiation",
            "out_of_scope",
            "frustrated",
            "agent_loop_exceeded",
            "unknown_property",
            "unknown_detail",
            "market_trends",
            "transcription_failed",
            "off_plan_inquiry",
            "off_plan_eoi",
          ],
        },
        summary: {
          type: "string",
          description: "One-sentence summary of the situation for the human picking this up.",
        },
      },
      required: ["reason", "summary"],
    },
  },
  {
    name: "escalate_to_mortgage_advisor",
    description:
      "BUY-READY FLOW with financing='mortgage' or 'both'. Hand the lead off to the brokerage's mortgage advisor partner for pre-approval guidance + rate shopping. The brokerage earns a referral fee that they currently lose when leads go shop mortgages on their own.\n\nWhen to call:\n  - The lead has been qualified (mark_qualified called) AND financing is 'mortgage' or 'both'\n  - The lead asks about mortgages, rates, pre-approval, eligibility, EMI, salary multiples, or any specific mortgage question (do NOT try to answer these from your own knowledge — escalate)\n  - Call AT MOST ONCE per conversation. If you've already called this and the lead asks another mortgage question, just say 'I've passed your details to <name> — they'll be in touch shortly.'\n\nWhen NOT to call:\n  - The brokerage hasn't configured a mortgage partner (the tool returns { error: 'no_mortgage_partner' } in that case — fall back to escalate_to_human with reason='out_of_scope')\n  - The lead chose financing='cash' (no mortgage needed)\n\nThe tool: writes a mortgage_handoff audit log entry, fires a Slack/WA notification to the broker (so they can intro the lead to their mortgage partner), and returns the partner's name + phone so you can include them in your follow-up message to the lead.",
    input_schema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "One-sentence summary for the broker: lead's mortgage scenario (e.g., 'Lead pre-qualified for AED 3M Marina Promenade purchase, wants mortgage pre-approval discussion').",
        },
      },
      required: ["summary"],
    },
  },
  {
    name: "schedule_followup",
    description:
      "Schedule a re-engagement message for later. Use when the lead has gone quiet but said something that suggests they'll be back (e.g., 'let me check with my partner'). Never schedule more than one follow-up per 24 hours.",
    input_schema: {
      type: "object",
      properties: {
        delay_hours: {
          type: "number",
          enum: [24, 48],
          description: "Hours from now to send the follow-up.",
        },
      },
      required: ["delay_hours"],
    },
  },
  {
    name: "propose_viewing_slots",
    description:
      "Get the next available viewing slots from the brokerage's connected Google Calendar. Returns 3 free 60-min slots within business hours that don't overlap with anything already booked. Call this AFTER the lead has chosen a single listing and BEFORE you propose times. NEVER invent times yourself; always call this tool first. If the brokerage hasn't connected a calendar yet (returns connected:false), fall back to asking the lead directly for a preferred time.",
    input_schema: {
      type: "object",
      properties: {
        days_ahead: {
          type: "number",
          description: "How many calendar days to scan ahead (default 7).",
        },
      },
    },
  },
  {
    name: "request_viewing",
    description:
      "Propose a viewing time to the listing's agent. The bot NEVER auto-confirms — the human agent confirms via Slack. Pass the listing_id from a prior get_matching_listings result and the lead's preferred time as ISO 8601 with the brokerage's timezone. The tool returns either {viewing_id, agent_name} on success (so you can tell the lead 'I've asked <agent_name> to confirm'), or {error: 'outside_business_hours', next_slots: [...]} if the time is outside business hours. NEVER call this with a time outside business hours.",
    input_schema: {
      type: "object",
      properties: {
        listing_id: {
          type: "string",
          description:
            "The listing's UUID, copied EXACTLY from the `id` field of a prior get_matching_listings result in THIS conversation — never from this description, never remembered. Format example only (not a real id): '123e4567-e89b-12d3-a456-426614174000'. A slug is rejected.",
        },
        preferred_at_iso: {
          type: "string",
          description:
            "ISO 8601 timestamp of the lead's preferred viewing time, e.g. '2026-05-12T18:30:00+04:00'.",
        },
      },
      required: ["listing_id", "preferred_at_iso"],
    },
  },
  {
    name: "cancel_viewing",
    description:
      "Cancel a previously-proposed or confirmed viewing. Use when the lead explicitly asks to cancel. The system marks the viewing cancelled and notifies the assigned agent via Slack.",
    input_schema: {
      type: "object",
      properties: {
        viewing_id: { type: "string", description: "Viewing UUID from a prior tool result." },
        reason: {
          type: "string",
          description: "One-sentence reason for cancellation (lead's words, paraphrased).",
        },
      },
      required: ["viewing_id", "reason"],
    },
  },
  // ──────────────────────────────────────────────────────────────────────
  // Phase 5 picker tools: each one SENDS an interactive Twilio Content
  // template directly to the lead (quick-reply buttons or list picker).
  // After calling one of these, the lead's reply will arrive as a normal
  // inbound with the button title as the body text — your existing
  // qualification logic still works. Do NOT add a text reply after
  // calling these; the picker IS the message.
  // ──────────────────────────────────────────────────────────────────────
  {
    name: "ask_transaction_type",
    description:
      "Show the lead a transaction-type picker (3 quick-reply buttons: 'Buy a ready property' / 'Rent a place' / 'Off-plan project'). USE THIS as the FIRST qualification question — instead of typing 'are you looking to buy or rent?' as free text. When the lead taps, their reply arrives with body text like 'Off-plan project' and a marker '(selection_id: off_plan)'. Possible selection_ids: 'buy_ready' (ready-property sale), 'rent', 'off_plan' (pre-launch / under-construction project). For off_plan: run the off-plan flow — gather area + budget (use ask_budget_range) + completion_window, then call get_matching_off_plan, then send_brochure for each match (up to 3), then escalate_to_human with reason='off_plan_inquiry'. Do NOT ask off-plan leads about bedrooms / timeline-to-move / financing — those questions are wrong for projects that hand over months or years out. For buy_ready and rent: continue normal qualification (area, budget, bedrooms, timeline, financing).",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_intent",
    description:
      "BUY-READY FLOW ONLY (skip for rent and off-plan). Show the lead a 3-button picker asking what they're buying for: 'Live in it' / 'Investment / rental yield' / 'Flip / short hold'. USE THIS as the SECOND qualification step (after ask_transaction_type returned 'buy_ready', BEFORE bedrooms / area / budget). Selection_ids: 'live_in', 'invest', 'flip'.\n\nWhy: investors and end-users want very different signals. Asking the same generic 'how many bedrooms?' to a yield-focused investor immediately reads as a generic chatbot. With this branch, the bot can ask end-users about lifestyle (commute, schools, gym, school district) and ask investors about ROI %, expected yield, target payback years, exit horizon. End your turn after calling.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_bedrooms",
    description:
      "Show the lead a bedrooms picker (list message with Studio / 1BR / 2BR / 3BR / 4BR / 5+ items they can tap). USE THIS instead of typing a free-form 'how many bedrooms?' question. After this tool succeeds, end your turn — the lead's tap will arrive as a normal inbound on their next message and you continue from there. Do not generate any text reply after calling this tool.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_financing",
    description:
      "Show the lead a financing picker (3 quick-reply buttons: Cash / Mortgage / Both). USE THIS instead of typing 'cash or mortgage?' as text. End your turn after calling.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_budget_range",
    description:
      "Show the lead a budget range picker (list message with 6 ranges: Under AED 1M / 1M-2M / 2M-3M / 3M-5M / 5M-10M / 10M+). USE THIS instead of typing 'what's your budget?' as text. Works for BOTH ready-property and off-plan flows. When the lead taps, their reply arrives with body text like 'AED 1M-2M' and a marker '(selection_id: 1_2m)'. The selection_id maps to a ceiling in AED: under_1m=1M, 1_2m=2M, 2_3m=3M, 3_5m=5M, 5_10m=10M, 10m_plus=open-ended (treat as no ceiling for matching). End your turn after calling.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_timeline",
    description:
      "Show the lead a timeline picker (3 quick-reply buttons: Within a month / 1-3 months / Just exploring). USE THIS instead of typing 'when are you looking to move?' as text. End your turn after calling.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "confirm_viewing",
    description:
      "Show the lead a confirm viewing picker (3 quick-reply buttons: Yes book it / Show me others / Talk to an agent) for a SPECIFIC listing they've expressed interest in. USE THIS instead of typing 'want to set up a viewing?' as text. Pass the listing's display name. The buttons show only that name — never the price or size. So the text of this same reply MUST state the listing's price and size from the tool result (and answer anything the lead asked); that text is sent before the buttons. Never call this with no text straight after a search. Don't type the buttons' question yourself. End your turn after calling.",
    input_schema: {
      type: "object",
      properties: {
        listing_name: {
          type: "string",
          description:
            "The exact display name of the listing the lead is choosing about, e.g. 'Marina Gate 1'. This shows in the picker body text.",
        },
      },
      required: ["listing_name"],
    },
  },
  {
    name: "ask_eoi_interest",
    description:
      "OFF-PLAN FLOW ONLY. After send_brochures returns, show the lead a 3-button picker asking if they want to register an Expression of Interest (EOI) with the developer for a SPECIFIC project. EOI is the form (often with a small refundable deposit) that locks the broker's RERA code to the eventual sale → that's where the broker's commission is attributed. Without EOI, if the lead walks into the developer's sales center on launch day the in-house team takes the sale and the broker gets nothing. Buttons: 'Yes register' / 'Tell me more' / 'Not now'. Selection_ids: 'eoi_yes', 'eoi_more', 'eoi_no'. End your turn after calling.\n\nFlow after the lead's tap:\n  - eoi_yes  → ask the 4 EOI fields one at a time as text (email, nationality, preferred unit type, preferred floor pref), then call capture_eoi with all 4 + project_id, then escalate_to_human(reason='off_plan_eoi', summary='EOI #<id> ready: ...') so the human agent picks up + collects Emirates ID/passport/deposit at the viewing.\n  - eoi_more → reply with a 2-line plain-text explanation: '*Quick context*: an EOI registers your name with the developer when this project launches. It usually involves a small refundable deposit. Most importantly, it locks your purchase to *{{brokerage_name}}* so we can keep helping you through the deal.', then re-call ask_eoi_interest with the same project name.\n  - eoi_no   → call escalate_to_human(reason='off_plan_inquiry', summary='Sent N brochures; lead declined EOI for now.') as before.",
    input_schema: {
      type: "object",
      properties: {
        project_name: {
          type: "string",
          description:
            "Display name of the off-plan project the lead is choosing to EOI for, e.g. 'Marina Shores'. Shows in the picker body text. Use the project_name from the matching get_matching_off_plan result.",
        },
      },
      required: ["project_name"],
    },
  },
  {
    name: "capture_eoi",
    description:
      "OFF-PLAN FLOW ONLY. Persist a captured EOI for a specific off-plan project once the lead has confirmed Yes-register and you've collected the 4 fields (email, nationality, preferred unit type, preferred floor preference). Pre-fills full_name + phone + budget_max from the lead record automatically — do NOT pass those. After this returns, the next step is ALWAYS escalate_to_human with reason='off_plan_eoi' and a summary that includes the EOI id from this tool's return value. The human agent will see the EOI in the dashboard and complete the developer-facing form (Emirates ID, deposit, payment plan).",
    input_schema: {
      type: "object",
      properties: {
        project_id: {
          type: "string",
          description:
            "UUID of the off-plan project (from get_matching_off_plan result). NEVER invent.",
        },
        email: { type: "string", description: "Lead's email address as captured." },
        nationality: {
          type: "string",
          description:
            "Lead's nationality as a country name, e.g. 'United Arab Emirates', 'India', 'United Kingdom'.",
        },
        preferred_unit_type: {
          type: "string",
          enum: ["studio", "1BR", "2BR", "3BR", "4BR", "any"],
          description:
            "The unit type the lead wants to register interest for. Use 'any' if they're flexible.",
        },
        preferred_floor_pref: {
          type: "string",
          enum: ["low", "mid", "high", "any"],
          description: "Floor preference. Use 'any' if they didn't express one.",
        },
      },
      required: [
        "project_id",
        "email",
        "nationality",
        "preferred_unit_type",
        "preferred_floor_pref",
      ],
    },
  },
  {
    name: "ask_viewing_date",
    description:
      "STEP 1 of the two-step viewing slot picker. Sends the lead a tappable list of up to 7 dates that have free slots in our agent's Google Calendar. Use this AFTER the lead has chosen a specific listing, INSTEAD OF typing out time proposals as text or calling propose_viewing_slots. End your turn after calling. When the lead taps a date, their reply will arrive with body text like 'Sat 13 May' AND a marker '(selection_id: 2026-05-13)' that you use as the date_iso for ask_viewing_time. If the calendar is not connected (returns connected:false), fall back to asking the lead for a preferred time as text.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_viewing_time",
    description:
      "STEP 2 of the two-step viewing slot picker. After the lead has tapped a date in ask_viewing_date, call this with that date to show a tappable list of available times on that day. The lead's tap will arrive with body text like '10:00 AM' AND a marker '(selection_id: 2026-05-13T10:00:00+04:00)' which you then pass as preferred_at_iso to request_viewing. End your turn after calling.",
    input_schema: {
      type: "object",
      properties: {
        date_iso: {
          type: "string",
          description:
            "ISO date YYYY-MM-DD (e.g. '2026-05-13') — the date the lead picked from ask_viewing_date. Extract it from the '(selection_id: ...)' marker in their reply.",
        },
      },
      required: ["date_iso"],
    },
  },
];
