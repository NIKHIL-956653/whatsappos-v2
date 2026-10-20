-- Per-listing RERA Trakheesi permit. Dubai DLD requires every property
-- advertisement (including WhatsApp marketing comms) to show the Trakheesi
-- number. We already have brokerages.rera_permit (the brokerage's RERA
-- license), but each LISTING also has its own permit number — that's
-- Trakheesi.
--
-- Nullable on purpose: existing seeded listings don't have one, and we
-- want to gracefully degrade (bot still describes the listing) rather
-- than blocking the inventory. Admin sees a warning in the listings grid
-- when missing.
--
-- See ARCHITECTURE.md § RERA Trakheesi compliance.

ALTER TABLE listings
  ADD COLUMN IF NOT EXISTS trakheesi_permit text;
