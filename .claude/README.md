# `.claude/` — Claude Code project configuration

This folder configures how Claude Code behaves when run inside this repo.

## Files

### `settings.json` (committed to repo)

Project-level Claude Code settings shared across the team:

- **`permissions.allow`** — pre-approved tool calls so Claude doesn't prompt every time. Bun, git basics, drizzle, biome, twilio CLI, supabase CLI, file reads/writes, web search to project-relevant docs.
- **`permissions.deny`** — hard blocks. `.env` and key/cred files cannot be read by Claude. Force-push and `rm -rf` are blocked.
- **`hooks.PreToolUse`** — secret leak prevention. Before any `Edit` or `Write`, scans the new content for real API key patterns (Anthropic `sk-ant-`, Supabase `sbp_`, Slack `xoxb-`, Twilio `AC...`). Blocks the write if one is detected.

### `settings.local.json` (gitignored, per-engineer)

Personal overrides. Use this to:
- Add additional `WebFetch` domains you frequently visit
- Tighten or loosen permissions for your local workflow
- Set personal env-var defaults

Never commit this file.

### Project-level MCP

The `.mcp.json` file at the repo root (not in this folder) defines shared MCP servers. Currently:
- **Supabase MCP** — for direct DB schema work, migrations, type generation, log inspection.

Slack MCP and Browser MCP are intentionally NOT in `.mcp.json`. Those need per-engineer authentication and live in your personal `~/.claude.json`. See `SETUP.md` Step 6.

## How auto-context works

When Claude Code starts in this directory, it automatically loads:

1. `CLAUDE.md` (at repo root) — the project context document.
2. `.claude/settings.json` — permissions and hooks.
3. `.mcp.json` — MCP server registry.

You don't need to paste any context to get Claude up to speed. Just open Claude Code in this directory and start the session. The `CLAUDE.md` file tells Claude:
- What you're working on
- The locked stack
- The locked design decisions
- The 5 HIGH eng-review fixes to respect
- Code style rules
- How to interact with you (the user)

## Adding your own slash commands

Create `.claude/commands/{name}.md` for project-specific slash commands. Example:

```markdown
# .claude/commands/run-tests.md
Run all tests for the agent loop and report failures.

Steps:
1. Run: bun test apps/worker/src/agent/
2. If any failures, summarize the failures in 1-2 sentences each.
3. Suggest the most likely root cause for the first failure.
```

Then engineers can run `/run-tests` in Claude Code to invoke it.

For now, no project-specific slash commands exist. Add them as patterns emerge.

## Adding your own subagents

Create `.claude/agents/{name}.md` for project-specific subagents. We don't currently use any. The default subagent types (Explore, general-purpose, code-reviewer, etc.) are sufficient.

---

If you change anything in this folder that affects how Claude behaves, commit it to the repo and announce in `#dev-decisions` so the team is aware.
