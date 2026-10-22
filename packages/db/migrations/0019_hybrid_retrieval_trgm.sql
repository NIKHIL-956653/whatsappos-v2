-- Phase 4B: hybrid retrieval behind search_listings_semantic.
--
-- The vector leg uses the existing ivfflat index (0001). This migration adds
-- GIN trigram indexes for the trigram leg's word_similarity scans over the
-- listing text columns. pg_trgm itself is created in 0018.
--
-- At pilot scale (5 listings) these indexes are cosmetic; they exist so the
-- query plan survives a real brokerage's inventory (hundreds to thousands of
-- rows) without a rewrite.
CREATE INDEX IF NOT EXISTS "listings_title_trgm_idx"
  ON "listings" USING gin ("title" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "listings_description_trgm_idx"
  ON "listings" USING gin ("description" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "listings_area_trgm_idx"
  ON "listings" USING gin ("area" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "listings_building_trgm_idx"
  ON "listings" USING gin ("building" gin_trgm_ops);
