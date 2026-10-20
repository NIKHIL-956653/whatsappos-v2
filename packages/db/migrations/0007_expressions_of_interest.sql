-- Expressions of Interest (EOI) for off-plan projects.
--
-- In Dubai off-plan real estate, the EOI is the form a buyer fills (often
-- with a refundable deposit ~AED 20K-50K) to register their intent to buy
-- a unit on launch day. Critically, it carries the broker's RERA permit
-- code → that code locks the eventual sale (and the broker's 2-4%
-- commission) to that brokerage.
--
-- Without this capture flow: lead walks into the developer's sales
-- center on launch day → developer's in-house team takes the sale →
-- broker gets nothing.
--
-- This table captures EOIs collected by the WA bot. The bot collects 4
-- fields (email, nationality, preferred unit type, preferred floor); the
-- human agent collects Emirates ID / passport / deposit at the viewing.
-- See ARCHITECTURE.md § EOI capture.

-- off_plan_projects is referenced below but the pilot created it with
-- `drizzle-kit push` and never wrote a migration for it, so applying this
-- chain to a fresh database failed here. Created first (idempotent; a no-op
-- on databases that already have it). Definition matches schema.ts.
CREATE TABLE IF NOT EXISTS off_plan_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid NOT NULL REFERENCES brokerages(id) ON DELETE CASCADE,
  project_name text NOT NULL,
  developer text NOT NULL,
  area text NOT NULL,
  community text,
  starting_price_aed numeric,
  bedroom_options text,
  expected_completion date,
  payment_plan_summary text,
  brochure_url text,
  brochure_filename text,
  status text NOT NULL DEFAULT 'active',
  notes text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT off_plan_projects_status_check
    CHECK (status IN ('active', 'launching_soon', 'sold_out', 'paused'))
);
CREATE INDEX IF NOT EXISTS off_plan_projects_brokerage_idx ON off_plan_projects(brokerage_id);
CREATE INDEX IF NOT EXISTS off_plan_projects_area_idx ON off_plan_projects(brokerage_id, area, status);
CREATE INDEX IF NOT EXISTS off_plan_projects_budget_idx ON off_plan_projects(brokerage_id, starting_price_aed, status);

CREATE TABLE IF NOT EXISTS expressions_of_interest (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid NOT NULL REFERENCES brokerages(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  off_plan_project_id uuid NOT NULL REFERENCES off_plan_projects(id) ON DELETE RESTRICT,
  agent_id uuid REFERENCES agents(id) ON DELETE SET NULL,
  -- Lifecycle: collected (bot wrote it) → submitted (agent submitted to
  -- developer) → confirmed (developer accepted, lead has a unit reserved)
  -- → rejected (developer declined; rare) | withdrawn (lead pulled out).
  status text NOT NULL DEFAULT 'collected',
  -- Captured fields (some via WA bot, others later by human agent)
  full_name text,                  -- pre-filled from leads.name; agent can override
  phone text,                      -- pre-filled from leads.phone
  email text,                      -- captured by bot
  nationality text,                -- captured by bot
  preferred_unit_type text,        -- captured by bot — "1BR", "2BR", "3BR", "Studio", "Any"
  preferred_floor_pref text,       -- captured by bot — "low", "mid", "high", "any"
  budget_max numeric,              -- pre-filled from leads.budget_max
  emirates_id_collected boolean DEFAULT false,
  passport_collected boolean DEFAULT false,
  notes text,                       -- free-text, agent-edited
  created_at timestamp with time zone DEFAULT now(),
  submitted_at timestamp with time zone,
  developer_response_at timestamp with time zone,
  CONSTRAINT expressions_of_interest_status_check
    CHECK (status IN ('collected', 'submitted', 'confirmed', 'rejected', 'withdrawn'))
);

-- Admin EOI list page filters by (brokerage, status) ordered by created_at.
CREATE INDEX IF NOT EXISTS expressions_of_interest_brokerage_status_idx
  ON expressions_of_interest(brokerage_id, status, created_at DESC);

-- Lead detail page joins to find a lead's EOIs (a lead may EOI multiple projects).
CREATE INDEX IF NOT EXISTS expressions_of_interest_lead_idx
  ON expressions_of_interest(lead_id);

-- Project-side reporting: how many EOIs has this project gathered?
CREATE INDEX IF NOT EXISTS expressions_of_interest_project_idx
  ON expressions_of_interest(off_plan_project_id, status);
