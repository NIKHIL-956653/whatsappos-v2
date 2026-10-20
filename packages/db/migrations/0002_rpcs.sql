-- Hand-written migration: 7 RPC functions per product-design.md §3 (lines 1094-1102).
--
-- These are the only functions any worker / API code is allowed to call for
-- the operations they cover. The H1, H2, H3, H5 fixes are enforced inside
-- these RPCs so business code cannot accidentally bypass them.
--
-- Naming: snake_case to match Postgres convention. Drizzle does not own these
-- — they live alongside the schema and are applied via Supabase MCP.

-- ============================================================================
-- 1. get_matching_listings
--    Returns up to 5 active listings matching the lead's qualification fields,
--    ranked by simple match score (area exact > bedrooms exact > price proximity).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_matching_listings(
  p_brokerage_id uuid,
  p_area text,
  p_budget_min numeric,
  p_budget_max numeric,
  p_bedrooms text,
  p_transaction text
)
RETURNS TABLE (
  id uuid,
  ref_no text,
  title text,
  area text,
  building text,
  bedrooms text,
  bathrooms numeric,
  sqft integer,
  price_aed numeric,
  transaction text,
  status text,
  description text,
  match_score numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  -- Area is a HARD filter when provided. We do not return cross-area
  -- "close" matches because the bot has historically misframed those as
  -- "close to <requested area>" — they aren't, and the lead asked for a
  -- specific neighborhood. Same for transaction (sale vs rent) and
  -- bedrooms when provided. Budget is the only soft filter (±10%) since
  -- "around X" is conversational. (Patched 2026-05-06; original spec
  -- treated area/bedrooms as scoring signals, which was wrong.)
  RETURN QUERY
  SELECT
    l.id,
    l.ref_no,
    l.title,
    l.area,
    l.building,
    l.bedrooms,
    l.bathrooms,
    l.sqft,
    l.price_aed,
    l.transaction,
    l.status,
    l.description,
    (
      (CASE WHEN p_budget_max IS NULL OR l.price_aed <= p_budget_max THEN 2 ELSE 0 END) +
      (CASE WHEN p_budget_min IS NULL OR l.price_aed >= p_budget_min THEN 1 ELSE 0 END)
    )::numeric AS match_score
  FROM public.listings l
  WHERE l.brokerage_id = p_brokerage_id
    AND l.status = 'active'
    AND (p_area IS NULL OR lower(l.area) = lower(p_area))
    AND (p_transaction IS NULL OR l.transaction = p_transaction)
    AND (p_bedrooms IS NULL OR l.bedrooms = p_bedrooms)
    AND (p_budget_min IS NULL OR l.price_aed >= p_budget_min * 0.9)
    AND (p_budget_max IS NULL OR l.price_aed <= p_budget_max * 1.1)
  ORDER BY match_score DESC, l.price_aed ASC
  LIMIT 5;
END;
$$;


-- ============================================================================
-- 2. compute_leak_rate
--    Returns the leak rate (0..1) over a window. When normalize_dow is true,
--    each event is weighted by the inverse frequency of its day-of-week so
--    seasonality (weekend vs weekday) does not skew the result.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.compute_leak_rate(
  p_brokerage_id uuid,
  p_start_date date,
  p_end_date date,
  p_normalize_dow boolean DEFAULT true
)
RETURNS TABLE (
  leak_rate numeric,
  leak_events_count bigint,
  leads_total bigint,
  baseline_leak_events_count bigint
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_total bigint;
  v_leaked bigint;
  v_baseline bigint;
BEGIN
  SELECT COUNT(DISTINCT l.id)
    INTO v_total
    FROM public.leads l
   WHERE l.brokerage_id = p_brokerage_id
     AND l.first_contact_at::date BETWEEN p_start_date AND p_end_date;

  IF p_normalize_dow THEN
    SELECT COALESCE(SUM(weighted), 0)::bigint INTO v_leaked
      FROM (
        SELECT
          1.0 / NULLIF(dow_count, 0) AS weighted
        FROM (
          SELECT
            EXTRACT(DOW FROM le.detected_at) AS dow,
            COUNT(*) OVER (PARTITION BY EXTRACT(DOW FROM le.detected_at)) AS dow_count
          FROM public.leak_events le
          WHERE le.brokerage_id = p_brokerage_id
            AND le.detected_at::date BETWEEN p_start_date AND p_end_date
            AND le.is_baseline = false
        ) sub
      ) weighted_events;
  ELSE
    SELECT COUNT(*) INTO v_leaked
      FROM public.leak_events le
     WHERE le.brokerage_id = p_brokerage_id
       AND le.detected_at::date BETWEEN p_start_date AND p_end_date
       AND le.is_baseline = false;
  END IF;

  SELECT COUNT(*) INTO v_baseline
    FROM public.leak_events le
   WHERE le.brokerage_id = p_brokerage_id
     AND le.detected_at::date BETWEEN p_start_date AND p_end_date
     AND le.is_baseline = true;

  leak_events_count := v_leaked;
  leads_total := v_total;
  baseline_leak_events_count := v_baseline;
  leak_rate := CASE
    WHEN v_total = 0 THEN 0
    ELSE round(v_leaked::numeric / v_total::numeric, 4)
  END;
  RETURN NEXT;
END;
$$;


-- ============================================================================
-- 3. get_conversation_context  (H5)
--    Returns last 20 messages + lead summary + active-listings snapshot in
--    one round-trip. CRITICAL: when messages.body_anonymized=true, the body
--    is replaced with a placeholder string so the agent never sees raw
--    deleted PII.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.get_conversation_context(
  p_conversation_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_lead_id uuid;
  v_brokerage_id uuid;
  v_messages jsonb;
  v_lead jsonb;
  v_listings jsonb;
  v_brokerage jsonb;
  v_conversation jsonb;
BEGIN
  SELECT c.lead_id, c.brokerage_id, jsonb_build_object(
    'id', c.id,
    'state', c.state,
    'current_step', c.current_step,
    'current_handler', c.current_handler,
    'consent_choice', c.consent_choice,
    'inbound_debounce_until', c.inbound_debounce_until,
    'ai_outage_started_at', c.ai_outage_started_at
  )
    INTO v_lead_id, v_brokerage_id, v_conversation
    FROM public.conversations c
   WHERE c.id = p_conversation_id;

  IF v_lead_id IS NULL THEN
    RAISE EXCEPTION 'Conversation % not found', p_conversation_id;
  END IF;

  -- H5: anonymized bodies returned as placeholder, never raw deleted content.
  SELECT jsonb_agg(msg ORDER BY sent_at_ts ASC) INTO v_messages
    FROM (
      SELECT
        m.sent_at AS sent_at_ts,
        jsonb_build_object(
          'id', m.id,
          'direction', m.direction,
          'body', CASE
            WHEN m.body_anonymized = true
              THEN '(message deleted at user request — content unavailable)'
            ELSE m.body
          END,
          'body_anonymized', COALESCE(m.body_anonymized, false),
          'language_detected', m.language_detected,
          'media_types', m.media_types,
          'voice_transcript', CASE
            WHEN m.body_anonymized = true THEN NULL
            ELSE m.voice_transcript
          END,
          'image_description', CASE
            WHEN m.body_anonymized = true THEN NULL
            ELSE m.image_description
          END,
          'sent_at', m.sent_at,
          'status', m.status
        ) AS msg
      FROM public.messages m
      WHERE m.conversation_id = p_conversation_id
      ORDER BY m.sent_at DESC
      LIMIT 20
    ) recent;

  SELECT jsonb_build_object(
    'id', l.id,
    'phone', CASE WHEN l.pii_deleted_at IS NOT NULL THEN '(redacted)' ELSE l.phone END,
    'name', CASE WHEN l.pii_deleted_at IS NOT NULL THEN NULL ELSE l.name END,
    'preferred_language', l.preferred_language,
    'budget_min', l.budget_min,
    'budget_max', l.budget_max,
    'area_preference', l.area_preference,
    'bedrooms', l.bedrooms,
    'timeline', l.timeline,
    'financing', l.financing,
    'qualification_status', l.qualification_status,
    'pii_deleted_at', l.pii_deleted_at,
    'opted_out', l.opted_out
  )
    INTO v_lead
    FROM public.leads l
   WHERE l.id = v_lead_id;

  SELECT jsonb_agg(jsonb_build_object(
    'id', l.id,
    'ref_no', l.ref_no,
    'title', l.title,
    'area', l.area,
    'bedrooms', l.bedrooms,
    'price_aed', l.price_aed,
    'transaction', l.transaction,
    'status', l.status
  ))
    INTO v_listings
    FROM public.listings l
   WHERE l.brokerage_id = v_brokerage_id
     AND l.status = 'active'
   LIMIT 50;

  SELECT jsonb_build_object(
    'id', b.id,
    'name', b.name,
    'rera_permit', b.rera_permit,
    'business_hours_start', b.business_hours_start,
    'business_hours_end', b.business_hours_end,
    'business_days', b.business_days,
    'timezone', b.timezone,
    'default_language', b.default_language,
    'consent_mode', b.consent_mode,
    'ai_paused', b.ai_paused,
    'rera_disclosure_required', b.rera_disclosure_required
  )
    INTO v_brokerage
    FROM public.brokerages b
   WHERE b.id = v_brokerage_id;

  RETURN jsonb_build_object(
    'conversation', v_conversation,
    'lead', v_lead,
    'brokerage', v_brokerage,
    'recent_messages', COALESCE(v_messages, '[]'::jsonb),
    'listings_snapshot', COALESCE(v_listings, '[]'::jsonb)
  );
END;
$$;


-- ============================================================================
-- 4. find_round_robin_agent  (H3)
--    Picks the next active agent for a brokerage. Inactive agents (active=false)
--    are skipped. Used by request_viewing as a fallback when listing.agent_id
--    is null OR points to an inactive agent.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.find_round_robin_agent(
  p_brokerage_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_agent_id uuid;
BEGIN
  -- Pick the active agent who has been assigned the fewest viewings recently.
  -- Tie-break: most-recently-created agent (deterministic for tests).
  SELECT a.id INTO v_agent_id
    FROM public.agents a
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS cnt
        FROM public.viewings v
       WHERE v.agent_id = a.id
         AND v.created_at > now() - interval '7 days'
    ) recent ON TRUE
   WHERE a.brokerage_id = p_brokerage_id
     AND a.active = true
   ORDER BY recent.cnt ASC NULLS FIRST, a.created_at DESC
   LIMIT 1;

  RETURN v_agent_id;
END;
$$;


-- ============================================================================
-- 5. delete_lead_pii  (H5)
--    Right-to-erasure: anonymizes phone+name on the lead, marks all messages
--    in that lead's conversations as body_anonymized, sets pii_deleted_at,
--    writes an audit_log entry with event_type='pii_deletion_executed'.
--    Aggregate analytics (counts, leak rates) are preserved.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.delete_lead_pii(
  p_lead_id uuid,
  p_actor text DEFAULT 'system'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_brokerage_id uuid;
  v_messages_anonymized integer;
  v_redaction_phone text;
BEGIN
  SELECT brokerage_id INTO v_brokerage_id
    FROM public.leads WHERE id = p_lead_id;

  IF v_brokerage_id IS NULL THEN
    RAISE EXCEPTION 'Lead % not found', p_lead_id;
  END IF;

  -- Unique redaction phone per lead so the (brokerage_id, phone) unique
  -- constraint holds across multiple PII deletions in the same brokerage.
  -- (Patched 2026-05-07; original spec used literal '(redacted)' which
  -- collided on the second deletion.)
  v_redaction_phone := '(redacted-' || p_lead_id::text || ')';

  UPDATE public.leads
     SET phone = v_redaction_phone,
         name = NULL,
         pii_deleted_at = COALESCE(pii_deleted_at, now())
   WHERE id = p_lead_id;

  WITH affected AS (
    UPDATE public.messages m
       SET body_anonymized = true,
           body = '(redacted)',
           voice_transcript = NULL,
           image_description = NULL,
           status = CASE WHEN m.status = 'pending' THEN 'pending' ELSE 'anonymized' END
      FROM public.conversations c
     WHERE m.conversation_id = c.id
       AND c.lead_id = p_lead_id
       AND COALESCE(m.body_anonymized, false) = false
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_messages_anonymized FROM affected;

  INSERT INTO public.audit_log (brokerage_id, event_type, actor, target_lead_id, metadata)
  VALUES (
    v_brokerage_id,
    'pii_deletion_executed',
    p_actor,
    p_lead_id,
    jsonb_build_object(
      'messages_anonymized', v_messages_anonymized,
      'redacted_phone', v_redaction_phone
    )
  );

  RETURN jsonb_build_object(
    'lead_id', p_lead_id,
    'messages_anonymized', v_messages_anonymized,
    'executed_at', now()
  );
END;
$$;


-- ============================================================================
-- 6. check_daily_anthropic_spend_cap  (H1)
--    Returns whether today's Anthropic spend for the brokerage has met or
--    exceeded brokerages.daily_anthropic_spend_cap_usd. Called BEFORE every
--    Anthropic call in the agent loop.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.check_daily_anthropic_spend_cap(
  p_brokerage_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_today_usd numeric;
  v_cap_usd numeric;
BEGIN
  SELECT COALESCE(SUM(anthropic_estimated_usd), 0) INTO v_today_usd
    FROM public.cost_tracking
   WHERE brokerage_id = p_brokerage_id
     AND date = current_date;

  SELECT daily_anthropic_spend_cap_usd INTO v_cap_usd
    FROM public.brokerages
   WHERE id = p_brokerage_id;

  RETURN jsonb_build_object(
    'exceeded', COALESCE(v_today_usd >= v_cap_usd, false),
    'today_usd', v_today_usd,
    'cap_usd', v_cap_usd
  );
END;
$$;


-- ============================================================================
-- 7. check_per_conversation_hourly_cost  (H2)
--    Returns whether the conversation's Anthropic spend in the last hour has
--    met or exceeded the cap. Called BEFORE every agent loop. The cap is
--    looked up from the brokerages table, but can also be passed explicitly.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.check_per_conversation_hourly_cost(
  p_conversation_id uuid,
  p_cap_usd numeric DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_last_hour_usd numeric;
  v_cap_usd numeric;
  v_brokerage_id uuid;
BEGIN
  SELECT brokerage_id INTO v_brokerage_id
    FROM public.conversations WHERE id = p_conversation_id;

  IF p_cap_usd IS NULL THEN
    SELECT per_conversation_hourly_cost_cap_usd INTO v_cap_usd
      FROM public.brokerages WHERE id = v_brokerage_id;
  ELSE
    v_cap_usd := p_cap_usd;
  END IF;

  SELECT COALESCE(SUM(anthropic_estimated_usd), 0) INTO v_last_hour_usd
    FROM public.cost_tracking
   WHERE conversation_id = p_conversation_id
     AND recorded_at > now() - interval '1 hour';

  RETURN jsonb_build_object(
    'exceeded', COALESCE(v_last_hour_usd >= v_cap_usd, false),
    'last_hour_usd', v_last_hour_usd,
    'cap_usd', v_cap_usd
  );
END;
$$;
