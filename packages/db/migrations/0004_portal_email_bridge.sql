-- Portal email-bridge ingestion (Phase 1 of broker-fit "portal lead ingestion"
-- gap). Brokers auto-forward Bayut / Property Finder / Dubizzle lead emails to
-- a per-brokerage inbound address (`leads-<slug>@<your-inbound-domain>`); our
-- /portal-inbound route ingests, parses, creates a lead, and fires the
-- WhatsApp auto-response. Phase 2 (post-Dubai) replaces the email-bridge with
-- direct portal API partnerships.
--
-- See ARCHITECTURE.md § Portal lead ingestion (email-bridge).

ALTER TABLE brokerages
  ADD COLUMN IF NOT EXISTS portal_inbound_slug text,
  ADD COLUMN IF NOT EXISTS portal_auto_message boolean DEFAULT true;

-- Unique inbound slug per brokerage (NULL = not yet provisioned).
-- Lowercase alphanumeric + hyphens only; first/last char must be alphanumeric.
CREATE UNIQUE INDEX IF NOT EXISTS brokerages_portal_inbound_slug_uniq
  ON brokerages(portal_inbound_slug)
  WHERE portal_inbound_slug IS NOT NULL;

ALTER TABLE brokerages
  DROP CONSTRAINT IF EXISTS brokerages_portal_inbound_slug_format_check;
ALTER TABLE brokerages
  ADD CONSTRAINT brokerages_portal_inbound_slug_format_check
  CHECK (
    portal_inbound_slug IS NULL
    OR portal_inbound_slug ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$'
  );

-- Audit trail of every inbound portal email we receive — parsed or not.
-- Used for:
--   1. Idempotency on the email provider's MessageID (Postmark replays).
--   2. Parse-failure debugging — we never silently drop an email.
--   3. Per-brokerage portal volume metrics.
--   4. Broker-side troubleshooting ("you said you forwarded one — did we get it?").
CREATE TABLE IF NOT EXISTS portal_lead_intakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid REFERENCES brokerages(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'postmark',
  -- Provider-assigned message id (Postmark MessageID). Idempotency key.
  provider_message_id text NOT NULL,
  -- Raw email envelope, kept for forensics. Carries PII; respect deletion.
  from_address text,
  to_address text,
  subject text,
  -- Detected source: bayut_portal | propertyfinder_portal | dubizzle_portal | portal_other
  detected_source text,
  -- Lifecycle: received → parsed → lead_created (or parse_failed / duplicate /
  -- rejected_unknown_brokerage / rejected_signature). Free-text on purpose so
  -- we can evolve the state machine without migrations.
  status text NOT NULL,
  parsed_data jsonb,
  lead_id uuid REFERENCES leads(id) ON DELETE SET NULL,
  failure_reason text,
  created_at timestamp with time zone DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS portal_lead_intakes_provider_msg_uniq
  ON portal_lead_intakes(provider, provider_message_id);

CREATE INDEX IF NOT EXISTS portal_lead_intakes_brokerage_recent_idx
  ON portal_lead_intakes(brokerage_id, created_at DESC);
