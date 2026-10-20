# SETUP.md — Engineer Onboarding (one-time, ~60 min)

You just cloned `whatsappOS`. Follow this once before you write any code. Everything in here is a one-time setup.

If anything is unclear, ask Sai in `#dev-general` Slack channel before improvising.

---

## Step 1: Make sure your machine has the prerequisites

You need:
- **Bun** ≥ 1.1 — `curl -fsSL https://bun.sh/install | bash`
- **Node** ≥ 20 (some MCP servers need it) — `brew install node` or use [fnm](https://github.com/Schniz/fnm)
- **Git** ≥ 2.40 (you have this)
- **Claude Code** — installed and logged in
- **gh CLI** — `brew install gh` then `gh auth login`
- **Twilio CLI** — `brew tap twilio/brew && brew install twilio`
- **direnv** (optional but recommended) — auto-loads `.env` when you `cd` into the repo

Verify:

```bash
bun --version    # should print 1.x
node --version   # should print v20+
gh auth status   # should show you logged in
```

---

## Step 2: Get access to all the team services

Ask Sai (in `#dev-general`) to add you to:

- [ ] GitHub `Autometa-AI` org with Write access to `whatsappOS`
- [ ] Slack workspace `autometa-pilot1` (he'll send an invite link)
- [ ] 1Password shared vault `Autometa pilot1` (read access to team secrets)
- [ ] Supabase project `autometa-pilot-demo` (member access)
- [ ] Railway project `whatsappOS` (Developer access)
- [ ] Sentry project `whatsappOS` (Member access)

You should not need to create any of these yourself.

---

## Step 3: Sign up for YOUR personal API accounts

Two services need a personal account, separate from team-shared:

- [ ] **Anthropic API** at https://console.anthropic.com — sign up with your own email, prepay $5 for testing. Generate API key. **Save in 1Password under your personal entry**, not the shared vault.
- [ ] **OpenAI API** at https://platform.openai.com — sign up, prepay $5. Generate API key. Save in 1Password.

Why personal: usage tracking is per-key. We can see who is burning tokens. Plus it stops one accidental loop from torching the team budget.

---

## Step 4: Populate `.env` from 1Password

```bash
cd ~/whatsappOS
cp .env.example .env
```

Now open `.env` in your editor. For each variable:

1. Read the comment block above it (tells you where to find the value).
2. Look up the value in 1Password (shared vault `Autometa pilot1`) OR your personal vault (for Anthropic + OpenAI).
3. Paste it in. Save.

When done, run:

```bash
bash tools/setup.sh
```

The script will validate every key by hitting each service's `/me` or `/account` endpoint. Any failures will be flagged.

**Never commit `.env`.** It's already in `.gitignore` but double-check: `git status` should not show `.env`.

---

## Step 5: Connect the MCP servers in Claude Code

The repo ships with `.mcp.json`. The first time you run Claude Code in this directory, it will prompt you to approve the project-level MCP servers.

```bash
cd ~/whatsappOS
claude    # opens Claude Code
```

You should see a prompt like:

> "This project uses MCP servers from .mcp.json. Allow the following?"
> - `supabase` (Supabase MCP)
>
> [Y] Yes  [N] No  [O] Open the file

Type `Y` to allow. Claude Code will install the Supabase MCP via `npx` (~30 seconds first time).

For the Supabase MCP to authenticate, your `.env` must have `SUPABASE_ACCESS_TOKEN` set (see Step 4). The MCP will auto-pick it up from your shell environment.

Test it: in Claude Code, ask:

> "List the tables in the connected Supabase project."

You should see a list of tables (`brokerages`, `agents`, `listings`, etc.) once the schema is migrated and the seed script has run.

---

## Step 6: (Optional but recommended) install Slack and Browser MCPs

Install these when you start touching the relevant area.

**Slack MCP** — install when you start working on the viewing-confirmation flow:

Follow https://api.slack.com/docs/mcp. Once installed, add to your **personal** `~/.claude.json` (NOT the project `.mcp.json` — Slack auth is per-engineer, not project-wide).

**Browser MCP (Claude in Chrome)** — install when dashboard work starts:

Follow https://www.anthropic.com/news/claude-for-chrome. Useful for taking screenshots of the dashboard during testing.

---

## Step 7: Run the onboarding prompt for Claude Code

Open Claude Code in this directory:

```bash
cd ~/whatsappOS
claude
```

Follow [`ONBOARDING.md`](ONBOARDING.md) — it points to a single Claude prompt in our handbook that walks you through the project section by section, pauses for your questions, and ends with a comprehension check.

**Do not write any code in this session.** The goal is full briefing.

---

## Step 8: Bring questions to standup

Daily standup is 7pm IST, Monday-Friday.

After your onboarding prompt, you should have 5-10 questions for Sai. Things like:
- Specific business decisions only he knows
- Broker preferences he's heard from his Netherlands client
- Dubai cultural nuances the docs don't cover
- Demo nuances
- Pricing sensitivity

Bring them. Don't suffer in silence.

---

## Step 9: Starting work

Once setup is green, open Claude Code in the repo root. `CLAUDE.md` auto-loads — you don't need to paste any project context.

If this is your first time on the project, follow [`ONBOARDING.md`](ONBOARDING.md) to walk through the codebase with Claude before writing any code.

For day-to-day work, just state your task. Sai assigns specific slices during standup.

---

## Common issues

### "Claude Code prompts me to allow MCP every time"

Add the project to your trust list. In Claude Code, run `/permissions` and approve the directory once.

### "Supabase MCP says invalid token"

Check `SUPABASE_ACCESS_TOKEN` in your `.env`. It must start with `sbp_`. Generate a new one at https://supabase.com/dashboard/account/tokens.

### "Twilio webhook signature fails on local dev"

Twilio signs webhooks against the public URL. If you're testing locally with ngrok, set `RAILWAY_PUBLIC_URL` in `.env` to your ngrok URL. Re-set it back when you push.

### "Bun says module not found for `@anthropic-ai/sdk`"

Run `bun install` from the project root. Bun uses workspaces; install once at root, not per-app.

### "I'm seeing a lot of Sentry errors during dev"

Set `SENTRY_DSN=` (empty) in your local `.env` to disable Sentry locally. Only production needs it.

---

## Security rules — read carefully

1. **Never commit `.env` or any file containing real credentials.** `.gitignore` blocks the obvious patterns; you are responsible for the rest.
2. **Never paste API keys in Slack or Linear.** If you need to share a key, use 1Password's "Send" feature.
3. **Never share your personal Anthropic/OpenAI keys with another engineer.** Each person uses their own.
4. **Never log full message bodies in production.** PII concerns. Redact phone numbers and lead names in Sentry breadcrumbs.
5. **Never disable Twilio signature verification, even temporarily.** Use ngrok properly instead.
6. **Never bypass the H1/H2 cost caps "for testing."** Use the `DEFAULT_*_USD` env vars to raise the cap if you really need to.

If you ever accidentally commit a secret:
1. Tell Sai immediately in `#dev-urgent`.
2. Rotate the leaked key (regenerate in the service's dashboard).
3. Update `.env` and 1Password vault.
4. Force-push only if Sai approves (rewriting history is dangerous).

---

## Glossary

- **MCP** = Model Context Protocol. The way Claude Code talks to external services like Supabase.
- **Drizzle** = our ORM. Use it for all DB access.
- **BullMQ** = our job queue.
- **Hono** = our HTTP server framework.
- **Bun** = our JavaScript runtime (faster than Node, has built-in test runner).

---

You're set up. Welcome to the team.

— Sai
