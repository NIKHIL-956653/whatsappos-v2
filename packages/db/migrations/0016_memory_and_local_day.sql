-- Phase 5: conversation memory past the 20-message window (F6) and a
-- brokerage-local day for the cost caps (F13).

-- ---------------------------------------------------------------------------
-- F6. conversations.context_summary has existed since 0000 and was never
-- written. The worker now folds everything older than the most recent
-- messages into it; `through` is the sent_at of the last message the summary
-- covers, so the refresh rule is a count of newer rows.
-- ---------------------------------------------------------------------------
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS context_summary_through timestamptz,
  ADD COLUMN IF NOT EXISTS context_summary_updated_at timestamptz;

-- ---------------------------------------------------------------------------
-- F13. cost_tracking.date / hour were the UTC day and hour, so the H1 daily
-- cap reset at 04:00 Dubai time and the 17:00 Asia/Dubai daily report read
-- a misaligned window. A trigger derives both from the brokerage's own
-- timezone for every writer (worker, api, future), and the cap function
-- compares against the same local date.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cost_tracking_localize()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_tz text;
  v_local timestamp;
BEGIN
  SELECT timezone INTO v_tz FROM public.brokerages WHERE id = NEW.brokerage_id;
  v_local := COALESCE(NEW.recorded_at, now()) AT TIME ZONE COALESCE(v_tz, 'UTC');
  NEW.date := v_local::date;
  NEW.hour := EXTRACT(HOUR FROM v_local)::int;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS cost_tracking_localize ON public.cost_tracking;
CREATE TRIGGER cost_tracking_localize
  BEFORE INSERT ON public.cost_tracking
  FOR EACH ROW EXECUTE FUNCTION public.cost_tracking_localize();

-- One-time realignment of existing rows.
UPDATE public.cost_tracking c
   SET date = (c.recorded_at AT TIME ZONE COALESCE(b.timezone, 'UTC'))::date,
       hour = EXTRACT(HOUR FROM c.recorded_at AT TIME ZONE COALESCE(b.timezone, 'UTC'))::int
  FROM public.brokerages b
 WHERE b.id = c.brokerage_id
   AND c.recorded_at IS NOT NULL;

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
  v_tz text;
BEGIN
  SELECT daily_anthropic_spend_cap_usd, timezone INTO v_cap_usd, v_tz
    FROM public.brokerages
   WHERE id = p_brokerage_id;

  SELECT COALESCE(SUM(anthropic_estimated_usd), 0) INTO v_today_usd
    FROM public.cost_tracking
   WHERE brokerage_id = p_brokerage_id
     AND date = (now() AT TIME ZONE COALESCE(v_tz, 'UTC'))::date;

  RETURN jsonb_build_object(
    'exceeded', COALESCE(v_today_usd >= v_cap_usd, false),
    'today_usd', v_today_usd,
    'cap_usd', v_cap_usd
  );
END;
$$;
