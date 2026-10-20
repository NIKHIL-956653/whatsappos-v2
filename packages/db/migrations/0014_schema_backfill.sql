-- Schema backfill: objects present in packages/db/src/schema.ts that the
-- pilot created with `drizzle-kit push` and never wrote a migration for.
-- Found by applying 0000–0013 to a fresh Supabase project and diffing the
-- result column-by-column against `drizzle-kit generate` (2026-10-20).
-- Everything here is idempotent — a no-op on the pilot database.

-- Supabase Auth user ↔ brokerage membership (dashboard login).
CREATE TABLE IF NOT EXISTS brokerage_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid NOT NULL REFERENCES brokerages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'agent',
  created_at timestamp with time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS brokerage_members_user_brokerage_uniq
  ON brokerage_members(user_id, brokerage_id);
CREATE INDEX IF NOT EXISTS brokerage_members_user_id_idx ON brokerage_members(user_id);
CREATE INDEX IF NOT EXISTS brokerage_members_brokerage_id_idx ON brokerage_members(brokerage_id);

-- Supabase Auth user linked to an agent row.
ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS user_id uuid;

-- Google Calendar OAuth (refresh token stored AES-256-GCM encrypted by the app).
ALTER TABLE brokerages
  ADD COLUMN IF NOT EXISTS google_calendar_id text,
  ADD COLUMN IF NOT EXISTS google_oauth_refresh_token text,
  ADD COLUMN IF NOT EXISTS google_oauth_connected_at timestamp with time zone;

-- Interactive (button / list) payload snapshot on outbound messages.
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS interactive_actions jsonb;
