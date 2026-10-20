#!/usr/bin/env bash
# tools/setup.sh — Interactive credential validator for new engineers
# Usage: bash tools/setup.sh
#
# Reads .env. For each key, runs a quick validation call to the corresponding
# service. Prints PASS/FAIL/SKIP per key. Never prints the actual key.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="$REPO_ROOT/.env"

# Color helpers
GREEN=$'\033[0;32m'
RED=$'\033[0;31m'
YELLOW=$'\033[0;33m'
BLUE=$'\033[0;34m'
NC=$'\033[0m'

ok()    { echo -e "  ${GREEN}✓${NC} $1"; }
fail()  { echo -e "  ${RED}✗${NC} $1"; FAILURES=$((FAILURES + 1)); }
skip()  { echo -e "  ${YELLOW}~${NC} $1 (skipped — key not set)"; SKIPS=$((SKIPS + 1)); }
info()  { echo -e "${BLUE}→${NC} $1"; }

FAILURES=0
SKIPS=0

# ---------- 0. Verify .env exists ----------
echo
echo "============================================================"
echo "  Autometa AI WhatsApp Lead OS — Credential Validator"
echo "============================================================"
echo

if [ ! -f "$ENV_FILE" ]; then
  fail "No .env file found at $ENV_FILE"
  echo
  echo "  Run: cp .env.example .env"
  echo "  Then fill in values from 1Password vault 'Autometa pilot1'."
  exit 1
fi

# Load env vars without printing them
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

echo "Loaded .env from $ENV_FILE"
echo

# ---------- 1. Anthropic ----------
info "Anthropic API"
if [ -z "${ANTHROPIC_API_KEY:-}" ] || [[ "$ANTHROPIC_API_KEY" == "sk-ant-..." ]]; then
  skip "ANTHROPIC_API_KEY"
else
  RESP=$(curl -sS -o /dev/null -w "%{http_code}" \
    -H "x-api-key: $ANTHROPIC_API_KEY" \
    -H "anthropic-version: 2023-06-01" \
    -H "content-type: application/json" \
    -d '{"model":"claude-haiku-4-5","max_tokens":1,"messages":[{"role":"user","content":"hi"}]}' \
    https://api.anthropic.com/v1/messages 2>&1)
  if [ "$RESP" = "200" ]; then
    ok "ANTHROPIC_API_KEY valid"
  else
    fail "ANTHROPIC_API_KEY invalid (HTTP $RESP)"
  fi
fi

# ---------- 2. OpenAI Whisper ----------
info "OpenAI"
if [ -z "${OPENAI_API_KEY:-}" ] || [[ "$OPENAI_API_KEY" == "sk-..." ]]; then
  skip "OPENAI_API_KEY"
else
  RESP=$(curl -sS -o /dev/null -w "%{http_code}" \
    -H "Authorization: Bearer $OPENAI_API_KEY" \
    https://api.openai.com/v1/models 2>&1)
  if [ "$RESP" = "200" ]; then
    ok "OPENAI_API_KEY valid"
  else
    fail "OPENAI_API_KEY invalid (HTTP $RESP)"
  fi
fi

# ---------- 3. Twilio ----------
info "Twilio"
if [ -z "${TWILIO_ACCOUNT_SID:-}" ] || [[ "$TWILIO_ACCOUNT_SID" == "AC..." ]]; then
  skip "TWILIO_ACCOUNT_SID"
elif [ -z "${TWILIO_AUTH_TOKEN:-}" ]; then
  skip "TWILIO_AUTH_TOKEN"
else
  RESP=$(curl -sS -o /dev/null -w "%{http_code}" \
    -u "$TWILIO_ACCOUNT_SID:$TWILIO_AUTH_TOKEN" \
    "https://api.twilio.com/2010-04-01/Accounts/$TWILIO_ACCOUNT_SID.json" 2>&1)
  if [ "$RESP" = "200" ]; then
    ok "TWILIO credentials valid"
  else
    fail "TWILIO credentials invalid (HTTP $RESP)"
  fi
fi

# ---------- 4. Supabase ----------
info "Supabase"
if [ -z "${SUPABASE_URL:-}" ] || [[ "$SUPABASE_URL" == "https://xyz.supabase.co" ]]; then
  skip "SUPABASE_URL"
elif [ -z "${SUPABASE_SERVICE_ROLE_KEY:-}" ] || [[ "$SUPABASE_SERVICE_ROLE_KEY" == "eyJhbGciOi..." ]]; then
  skip "SUPABASE_SERVICE_ROLE_KEY"
else
  RESP=$(curl -sS -o /dev/null -w "%{http_code}" \
    -H "apikey: $SUPABASE_SERVICE_ROLE_KEY" \
    -H "Authorization: Bearer $SUPABASE_SERVICE_ROLE_KEY" \
    "$SUPABASE_URL/rest/v1/" 2>&1)
  if [ "$RESP" = "200" ] || [ "$RESP" = "404" ]; then
    ok "SUPABASE_URL + SERVICE_ROLE_KEY valid"
  else
    fail "Supabase invalid (HTTP $RESP)"
  fi
fi

# ---------- 5. Supabase access token (for MCP) ----------
info "Supabase Access Token (for MCP)"
if [ -z "${SUPABASE_ACCESS_TOKEN:-}" ] || [[ "$SUPABASE_ACCESS_TOKEN" == "sbp_..." ]]; then
  skip "SUPABASE_ACCESS_TOKEN"
else
  RESP=$(curl -sS -o /dev/null -w "%{http_code}" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" \
    "https://api.supabase.com/v1/organizations" 2>&1)
  if [ "$RESP" = "200" ]; then
    ok "SUPABASE_ACCESS_TOKEN valid (MCP will work)"
  else
    fail "SUPABASE_ACCESS_TOKEN invalid (HTTP $RESP) — MCP will not connect"
  fi
fi

# ---------- 6. Upstash Redis ----------
info "Upstash Redis"
if [ -z "${REDIS_URL:-}" ] || [[ "$REDIS_URL" == rediss://default:...* ]]; then
  skip "REDIS_URL"
else
  if command -v redis-cli >/dev/null 2>&1; then
    if redis-cli -u "$REDIS_URL" --tls PING 2>&1 | grep -q PONG; then
      ok "REDIS_URL valid (PING/PONG ok)"
    else
      fail "REDIS_URL invalid or unreachable"
    fi
  else
    info "  redis-cli not installed; skipping live test. Install: brew install redis"
    ok "REDIS_URL set (not validated; install redis-cli for full check)"
  fi
fi

# ---------- 7. Slack ----------
info "Slack"
if [ -z "${SLACK_BOT_TOKEN:-}" ] || [[ "$SLACK_BOT_TOKEN" == "xoxb-..." ]]; then
  skip "SLACK_BOT_TOKEN"
else
  RESP=$(curl -sS \
    -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
    https://slack.com/api/auth.test 2>&1)
  if echo "$RESP" | grep -q '"ok":true'; then
    ok "SLACK_BOT_TOKEN valid"
  else
    fail "SLACK_BOT_TOKEN invalid"
  fi
fi

# ---------- 8. PostHog (optional, allows local dev to skip) ----------
info "PostHog (optional)"
if [ -z "${POSTHOG_API_KEY:-}" ] || [[ "$POSTHOG_API_KEY" == "phc_..." ]]; then
  skip "POSTHOG_API_KEY"
else
  ok "POSTHOG_API_KEY set (no validation call to avoid pollution)"
fi

# ---------- 9. Sentry DSN (optional) ----------
info "Sentry (optional)"
if [ -z "${SENTRY_DSN:-}" ] || [[ "$SENTRY_DSN" == https://...@sentry.io* ]]; then
  skip "SENTRY_DSN"
else
  ok "SENTRY_DSN set"
fi

# ---------- Summary ----------
echo
echo "============================================================"
TOTAL=$((FAILURES + SKIPS))
if [ "$FAILURES" -eq 0 ] && [ "$SKIPS" -eq 0 ]; then
  echo "  ${GREEN}All credentials valid. You're cleared to start coding.${NC}"
elif [ "$FAILURES" -eq 0 ]; then
  echo "  ${YELLOW}$SKIPS keys not yet set. Fill them in as you reach those days.${NC}"
  echo "  No invalid keys. You're cleared to start the early days of the build."
else
  echo "  ${RED}$FAILURES key(s) invalid. Fix before running any code.${NC}"
  echo "  ${YELLOW}$SKIPS key(s) skipped (not yet set).${NC}"
fi
echo "============================================================"
echo
echo "Next steps:"
echo "  1. cd ~/whatsappOS"
echo "  2. claude    # opens Claude Code"
echo "  3. When prompted, allow the project's MCP servers."
echo "  4. Open team-prompts.md and use the First-Time Onboarding Prompt."
echo

exit "$FAILURES"
