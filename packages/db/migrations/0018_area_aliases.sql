-- Phase 4: canonical area vocabulary with bilingual aliases (F4/F5).
--
-- get_matching_listings filters lower(area) = lower(p_area). Listings store
-- the canonical English name ("Jumeirah Beach Residence"), so "JBR",
-- "Marina", "دبي مارينا" or "मरीना" matched NOTHING and the bot told a real
-- lead there was no inventory. The resolver maps any alias — English
-- abbreviation, Arabic, Hindi, light typos — to the canonical name before
-- the RPC runs; the RPC itself is untouched. Unresolved inputs are logged
-- to area_alias_misses for weekly coverage review (the plan's own warning:
-- alias coverage is never complete — instrument it).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Normalises any place string for matching: casefold, strip Arabic
-- diacritics/tatweel, unify alef/ya/ta-marbuta variants, drop punctuation,
-- collapse whitespace. IMMUTABLE so it can back an index.
CREATE OR REPLACE FUNCTION public.normalize_place(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT trim(
    regexp_replace(
      regexp_replace(
        translate(
          regexp_replace(lower(coalesce(p, '')), '[ً-ْـ]', '', 'g'),
          'أإآىة', 'ااايه'
        ),
        '[^[:alnum:]\s؀-ۿऀ-ॿ]', ' ', 'g'
      ),
      '\s+', ' ', 'g'
    )
  );
$$;

CREATE TABLE IF NOT EXISTS area_aliases (
  alias_norm text PRIMARY KEY,
  canonical text NOT NULL
);
CREATE INDEX IF NOT EXISTS area_aliases_trgm_idx
  ON area_aliases USING gin (alias_norm gin_trgm_ops);

-- Misses feed the weekly alias review; tiny table, no FK so inserts never fail.
CREATE TABLE IF NOT EXISTS area_alias_misses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid,
  raw text NOT NULL,
  normalized text NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now()
);

-- Exact alias first; else the closest alias by trigram similarity above
-- 0.45 (catches "marnia", "jumeira beach"); else no row.
CREATE OR REPLACE FUNCTION public.resolve_area(p text)
RETURNS TABLE (canonical text, method text)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_norm text := public.normalize_place(p);
BEGIN
  IF v_norm = '' THEN RETURN; END IF;
  RETURN QUERY SELECT a.canonical, 'exact'::text FROM area_aliases a WHERE a.alias_norm = v_norm LIMIT 1;
  IF FOUND THEN RETURN; END IF;
  RETURN QUERY
    SELECT a.canonical, 'fuzzy'::text
    FROM area_aliases a
    WHERE similarity(a.alias_norm, v_norm) > 0.45
    ORDER BY similarity(a.alias_norm, v_norm) DESC
    LIMIT 1;
END;
$$;

-- Seed: market-wide Dubai vocabulary (not per-brokerage). Canonical names
-- must match listings.area spellings exactly.
-- Normalisation can collapse two spellings to one key, so dedupe first.
INSERT INTO area_aliases (alias_norm, canonical)
SELECT DISTINCT ON (public.normalize_place(v.alias)) public.normalize_place(v.alias), v.canonical
FROM (VALUES
  (('Dubai Marina'), 'Dubai Marina'),
  (('Marina'), 'Dubai Marina'),
  (('Marina Dubai'), 'Dubai Marina'),
  (('دبي مارينا'), 'Dubai Marina'),
  (('مارينا'), 'Dubai Marina'),
  (('المارينا'), 'Dubai Marina'),
  (('مارينا دبي'), 'Dubai Marina'),
  (('दुबई मरीना'), 'Dubai Marina'),
  (('मरीना'), 'Dubai Marina'),
  (('Jumeirah Beach Residence'), 'Jumeirah Beach Residence'),
  (('JBR'), 'Jumeirah Beach Residence'),
  (('Jumeirah Beach'), 'Jumeirah Beach Residence'),
  (('جي بي ار'), 'Jumeirah Beach Residence'),
  (('جي بي آر'), 'Jumeirah Beach Residence'),
  (('جميرا بيتش'), 'Jumeirah Beach Residence'),
  (('شاطئ جميرا ريزيدنس'), 'Jumeirah Beach Residence'),
  (('जेबीआर'), 'Jumeirah Beach Residence'),
  (('जुमेराह बीच'), 'Jumeirah Beach Residence'),
  (('Downtown Dubai'), 'Downtown Dubai'),
  (('Downtown'), 'Downtown Dubai'),
  (('داون تاون'), 'Downtown Dubai'),
  (('داون تاون دبي'), 'Downtown Dubai'),
  (('وسط مدينة دبي'), 'Downtown Dubai'),
  (('डाउनटाउन'), 'Downtown Dubai'),
  (('डाउनटाउन दुबई'), 'Downtown Dubai'),
  (('Business Bay'), 'Business Bay'),
  (('بزنس باي'), 'Business Bay'),
  (('الخليج التجاري'), 'Business Bay'),
  (('बिज़नेस बे'), 'Business Bay'),
  (('Dubai Creek Harbour'), 'Dubai Creek Harbour'),
  (('Creek Harbour'), 'Dubai Creek Harbour'),
  (('Creek'), 'Dubai Creek Harbour'),
  (('خور دبي'), 'Dubai Creek Harbour'),
  (('مرسى خور دبي'), 'Dubai Creek Harbour'),
  (('क्रीक हार्बर'), 'Dubai Creek Harbour'),
  (('Palm Jumeirah'), 'Palm Jumeirah'),
  (('The Palm'), 'Palm Jumeirah'),
  (('Palm'), 'Palm Jumeirah'),
  (('نخلة جميرا'), 'Palm Jumeirah'),
  (('النخلة'), 'Palm Jumeirah'),
  (('पाम जुमेराह'), 'Palm Jumeirah'),
  (('Dubai Hills Estate'), 'Dubai Hills Estate'),
  (('Dubai Hills'), 'Dubai Hills Estate'),
  (('دبي هيلز'), 'Dubai Hills Estate'),
  (('दुबई हिल्स'), 'Dubai Hills Estate')
) AS v(alias, canonical)
ON CONFLICT (alias_norm) DO UPDATE SET canonical = EXCLUDED.canonical;
