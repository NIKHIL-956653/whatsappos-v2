import { type Database, conversations, leads, messages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { runAgent } from "@whatsappos/worker/agent/run";
import { Hono } from "hono";

export interface ChatRouteDeps {
  db: Database;
  log: Logger;
}

/**
 * Browser-based chat UI for local testing. NOT a production interface —
 * bypasses Twilio entirely and runs the agent loop synchronously so you
 * can see responses in <10s without phone or sandbox.
 *
 *   GET  /chat                 — pick or create a test conversation
 *   GET  /chat/:phone          — chat thread
 *   POST /chat/:phone/send     — insert inbound + run agent inline + redirect
 *   POST /chat/:phone/reset    — wipe the lead so the next message starts fresh
 *
 * Access gate: every route in this file is wrapped by a 404 guard that
 * checks `CHAT_DEV_MODE=1` at request time. Production deployments leave
 * the env var unset, which causes the routes to return 404 (not even
 * acknowledging they exist). Local dev/QA opts in by exporting the var.
 *
 * The "outbound" the agent produces still flows through sendWhatsAppTwoPhase,
 * so the messages row gets written exactly as in production. We just don't
 * actually call Twilio — the same CHAT_DEV_MODE flag tells lib/twilio.ts to
 * skip the API call.
 */
export function createChatRoute(deps: ChatRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  // 404 guard: if CHAT_DEV_MODE !== "1" at boot the entire /chat surface
  // is hidden. This is intentional — the chat UI is a dev tool that talks
  // to the real agent loop. Leaving it open in production lets anyone with
  // the URL impersonate a lead, burn Anthropic spend, and write to the DB.
  //
  // We capture the flag ONCE here (not at request time) because the /send
  // handler temporarily sets process.env.CHAT_DEV_MODE inside the request
  // to flip lib/twilio.ts into dry-run mode. Reading process.env per-
  // request would race with that mutation.
  const chatRoutesEnabled = process.env.CHAT_DEV_MODE === "1";
  route.use("*", async (c, next) => {
    if (!chatRoutesEnabled) {
      return c.notFound();
    }
    await next();
  });

  route.get("/chat", async (c) => {
    const rows = (await deps.db.execute<{
      phone: string;
      updated_at: Date | string;
      turns: number;
    }>(
      sql`
        SELECT l.phone, MAX(m.sent_at) AS updated_at, COUNT(*)::int AS turns
        FROM leads l
        INNER JOIN conversations c ON c.lead_id = l.id
        INNER JOIN messages m ON m.conversation_id = c.id
        WHERE l.brokerage_id = ${env.DEMO_BROKERAGE_ID}::uuid
        GROUP BY l.phone
        ORDER BY MAX(m.sent_at) DESC
        LIMIT 20
      `,
    )) as unknown as Array<
      { phone: string; updated_at: Date | string; turns: number } & Record<string, unknown>
    >;
    return c.html(chatIndexHtml(rows));
  });

  route.get("/chat/:phone", async (c) => {
    const phone = decodeURIComponent(c.req.param("phone"));
    const history = await loadHistory(deps.db, phone);
    return c.html(chatThreadHtml(phone, history));
  });

  route.post("/chat/:phone/reset", async (c) => {
    const phone = decodeURIComponent(c.req.param("phone"));
    await deps.db.execute(
      sql`DELETE FROM leads WHERE phone = ${phone} AND brokerage_id = ${env.DEMO_BROKERAGE_ID}::uuid`,
    );
    return c.redirect(`/chat/${encodeURIComponent(phone)}`, 303);
  });

  route.post("/chat/:phone/send", async (c) => {
    const phone = decodeURIComponent(c.req.param("phone"));
    const form = await c.req.formData();
    const body = String(form.get("body") ?? "").trim();
    // /chat parity with WhatsApp button taps: when the user clicks one
    // of the rendered picker buttons, the form submits with the button's
    // payload id + title text. We dispatch through runAgent with the
    // same `interactive` shape the Twilio webhook builds, so the agent
    // loop sees an identical signal (interactive.buttonPayload for
    // 3-button pickers, listId for date/time/listing pickers).
    const buttonPayloadRaw = String(form.get("button_payload") ?? "").trim();
    const buttonPayload = buttonPayloadRaw.length > 0 ? buttonPayloadRaw : null;
    if (!body && !buttonPayload) {
      return c.redirect(`/chat/${encodeURIComponent(phone)}`);
    }

    // 1. Resolve / create lead + conversation.
    const ids = await ensureLeadAndConversation(deps.db, phone);

    // 2. Insert inbound message immediately.
    const inserted = await deps.db
      .insert(messages)
      .values({
        conversationId: ids.conversationId,
        direction: "inbound",
        body: body || buttonPayload || "",
        twilioSid: `chat-dev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        status: "sent",
      })
      .returning({ id: messages.id });
    const messageId = inserted[0]?.id;
    if (!messageId) return c.text("insert failed", 500);

    // 3. Build the same `interactive` payload the Twilio webhook builds
    //    for real button taps. Heuristic for distinguishing button vs
    //    list selection: quick-reply Content templates use SHORT,
    //    well-known IDs (start_ai, buy_ready, etc.). List picker items
    //    use longer dynamic IDs (ISO timestamps, UUIDs). We classify by
    //    length — anything ≥10 chars goes to listId.
    const isLikelyListId = buttonPayload != null && buttonPayload.length >= 10;
    const interactive = buttonPayload
      ? {
          buttonPayload: isLikelyListId ? null : buttonPayload,
          buttonText: body || null,
          listId: isLikelyListId ? buttonPayload : null,
          repliedToMessageSid: null,
        }
      : null;

    // 4. Run the agent loop INLINE (skipping BullMQ + 8s debounce) so the
    //    response is visible immediately in the browser.
    process.env.CHAT_DEV_MODE = "1";
    try {
      await runAgent({
        db: deps.db,
        log: deps.log,
        conversationId: ids.conversationId,
        messageId,
        interactive,
      });
    } catch (err) {
      deps.log.error("chat: agent loop crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      process.env.CHAT_DEV_MODE = undefined;
    }

    return c.redirect(`/chat/${encodeURIComponent(phone)}`, 303);
  });

  return route;
}

type HistoryRow = Record<string, unknown> & {
  id: string;
  direction: "inbound" | "outbound" | "system";
  body: string;
  body_anonymized: boolean;
  sent_at: Date | string;
  status: string;
  interactive_actions: Array<{ id: string; title: string; description?: string }> | null;
  // Outbound media sends (off-plan brochure PDFs etc.) populate
  // media_urls (single-element array) + media_filename. The chat UI
  // renders an 📎 attachment link inside the agent bubble below the
  // caption body.
  media_urls: string[] | null;
  media_filename: string | null;
};

function fmtTime(t: Date | string): string {
  const d = t instanceof Date ? t : new Date(t);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 19);
}

async function loadHistory(db: Database, phone: string): Promise<HistoryRow[]> {
  const env = getEnv();
  const rows = (await db.execute<HistoryRow>(
    sql`
      SELECT m.id, m.direction, m.body, m.body_anonymized, m.sent_at, m.status,
             m.interactive_actions, m.media_urls, m.media_filename
      FROM messages m
      INNER JOIN conversations c ON c.id = m.conversation_id
      INNER JOIN leads l ON l.id = c.lead_id
      WHERE l.phone = ${phone}
        AND l.brokerage_id = ${env.DEMO_BROKERAGE_ID}::uuid
      ORDER BY m.sent_at ASC
      LIMIT 200
    `,
  )) as unknown as Array<HistoryRow & Record<string, unknown>>;
  return rows;
}

async function ensureLeadAndConversation(
  db: Database,
  phone: string,
): Promise<{ leadId: string; conversationId: string }> {
  const env = getEnv();
  const existing = (await db.execute<{ lead_id: string; conv_id: string }>(
    sql`
      SELECT l.id AS lead_id, c.id AS conv_id
      FROM leads l
      INNER JOIN conversations c ON c.lead_id = l.id
      WHERE l.phone = ${phone}
        AND l.brokerage_id = ${env.DEMO_BROKERAGE_ID}::uuid
      ORDER BY c.created_at DESC
      LIMIT 1
    `,
  )) as unknown as Array<{ lead_id: string; conv_id: string } & Record<string, unknown>>;
  if (existing[0]) {
    return { leadId: existing[0].lead_id, conversationId: existing[0].conv_id };
  }

  const leadInsert = await db
    .insert(leads)
    .values({
      brokerageId: env.DEMO_BROKERAGE_ID,
      phone,
      source: "chat-dev",
    })
    .returning({ id: leads.id });
  const leadId = leadInsert[0]?.id as string;
  const convInsert = await db
    .insert(conversations)
    .values({
      brokerageId: env.DEMO_BROKERAGE_ID,
      leadId,
      state: "active",
      currentStep: "awaiting_consent",
      currentHandler: "none",
    })
    .returning({ id: conversations.id });
  const conversationId = convInsert[0]?.id as string;
  return { leadId, conversationId };
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    if (c === "&") return "&amp;";
    if (c === "<") return "&lt;";
    if (c === ">") return "&gt;";
    if (c === '"') return "&quot;";
    return "&#39;";
  });
}

function chatIndexHtml(
  threads: Array<{ phone: string; updated_at: Date | string; turns: number }>,
): string {
  const rows = threads
    .map((t) => {
      const ts = t.updated_at instanceof Date ? t.updated_at : new Date(t.updated_at);
      const tsStr = Number.isNaN(ts.getTime()) ? "" : ts.toISOString();
      return `<li><a href="/chat/${encodeURIComponent(t.phone)}">${escapeHtml(t.phone)}</a> <span class="muted">${t.turns} turns · ${tsStr}</span></li>`;
    })
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Autometa chat dev</title>${baseStyles()}</head><body><div class="container"><h1>Chat dev console</h1><p class="lede">Local test interface for the agent loop. Bypasses Twilio. Each lead is keyed by phone.</p><form action="/chat/start" method="GET" onsubmit="event.preventDefault(); const p = encodeURIComponent(document.getElementById('phone').value); window.location='/chat/'+p;"><label>Phone</label><input id="phone" placeholder="+971500099999" /><button type="submit">Open chat</button></form><h2>Recent threads</h2><ul class="threads">${rows || "<li class=muted>No threads yet</li>"}</ul></div></body></html>`;
}

function chatThreadHtml(phone: string, history: HistoryRow[]): string {
  const turns = history
    .map((m) => {
      if (m.direction === "system") {
        return `<div class="turn turn-system">${escapeHtml(m.body)}</div>`;
      }
      const role = m.direction === "inbound" ? "user" : "agent";
      const body = m.body_anonymized ? "(deleted)" : m.body;
      // /chat parity with WhatsApp: when an outbound message has
      // interactive_actions (a Twilio Content template with quick-reply
      // or list buttons), render the same buttons here as clickable
      // pills. Click → POST /send with hidden buttonPayload, dispatched
      // through the agent loop exactly like a real Twilio button tap.
      const actionsHtml =
        m.direction === "outbound" &&
        Array.isArray(m.interactive_actions) &&
        m.interactive_actions.length > 0
          ? `<div class="actions">${m.interactive_actions
              .map(
                (a) =>
                  `<form class="action-form" method="POST" action="/chat/${encodeURIComponent(phone)}/send">
                    <input type="hidden" name="button_payload" value="${escapeHtml(a.id)}">
                    <input type="hidden" name="body" value="${escapeHtml(a.title)}">
                    <button type="submit" class="action-btn">${escapeHtml(a.title)}${
                      a.description
                        ? `<span class="action-desc">${escapeHtml(a.description)}</span>`
                        : ""
                    }</button>
                  </form>`,
              )
              .join("")}</div>`
          : "";
      // Outbound media attachments (off-plan brochure PDFs etc.) — render
      // a clickable 📎 link below the caption body so the operator can
      // verify the right brochure was sent without hitting WhatsApp.
      const mediaUrl =
        m.direction === "outbound" && Array.isArray(m.media_urls) && m.media_urls.length > 0
          ? m.media_urls[0]
          : null;
      const mediaHtml = mediaUrl
        ? `<a class="attachment" href="${escapeHtml(mediaUrl)}" target="_blank" rel="noopener noreferrer">📎 ${escapeHtml(m.media_filename ?? "attachment.pdf")}</a>`
        : "";
      return `<div class="turn turn-${role}"><div class="bubble">${escapeHtml(body)}${mediaHtml}</div>${actionsHtml}<div class="meta">${role} · ${fmtTime(m.sent_at)} · ${m.status}</div></div>`;
    })
    .join("");

  // Plain-text transcript for the Copy button. One line per turn:
  //   [HH:MM:SS] role · status: body
  const transcriptHeader = `Conversation: ${phone}\nExported: ${new Date().toISOString()}\n${"-".repeat(40)}\n`;
  const transcriptBody = history
    .map((m) => {
      const role =
        m.direction === "inbound" ? "user " : m.direction === "outbound" ? "agent" : "sys  ";
      const body = m.body_anonymized ? "(deleted)" : m.body;
      return `[${fmtTime(m.sent_at)}] ${role} · ${m.status}: ${body}`;
    })
    .join("\n");
  const transcript = transcriptHeader + (transcriptBody || "(no messages)");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Chat ${escapeHtml(phone)}</title>${baseStyles()}<style>
  .thread { display: flex; flex-direction: column; gap: 0.5rem; padding: 1rem 0; }
  .turn { display: flex; flex-direction: column; max-width: 75%; }
  .turn-user { align-self: flex-end; align-items: flex-end; }
  .turn-agent { align-self: flex-start; align-items: flex-start; }
  .turn-system { align-self: center; color: var(--muted); font-size: 0.75rem; font-style: italic; }
  .bubble { padding: 0.625rem 0.875rem; border-radius: 18px; line-height: 1.4; word-wrap: break-word; white-space: pre-wrap; }
  .turn-user .bubble { background: var(--brand); color: white; border-bottom-right-radius: 4px; }
  .turn-agent .bubble { background: var(--card); border: 1px solid var(--line); border-bottom-left-radius: 4px; }
  .meta { font-size: 0.6875rem; color: var(--muted); margin-top: 0.25rem; padding: 0 0.5rem; }
  .composer { position: sticky; bottom: 0; background: var(--bg); padding: 0.75rem 0; display: flex; gap: 0.5rem; }
  .composer input { flex: 1; padding: 0.75rem; font-size: 1rem; border: 1px solid var(--line); border-radius: 999px; background: var(--card); color: var(--fg); }
  .composer button { padding: 0.75rem 1.25rem; background: var(--brand); color: white; border: none; border-radius: 999px; font-weight: 600; cursor: pointer; }
  .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 0.25rem; }
  .toolbar a { color: var(--muted); font-size: 0.875rem; text-decoration: none; }
  .toolbar-right { display: flex; align-items: center; gap: 0.75rem; }
  form.reset { display: inline; }
  form.reset button { background: transparent; color: var(--red); border: none; cursor: pointer; font-size: 0.875rem; padding: 0; }
  button.copy-log { background: transparent; color: var(--muted); border: 1px solid var(--line); border-radius: 6px; cursor: pointer; font-size: 0.8125rem; padding: 0.25rem 0.625rem; font-weight: 500; }
  button.copy-log:hover { color: var(--fg); border-color: var(--muted); }
  button.copy-log.copied { color: var(--brand); border-color: var(--brand); }
  /* Interactive picker buttons (parity with WhatsApp quick-reply / list). */
  /* Outbound media attachment link (off-plan brochure PDFs etc.) inside agent bubble. */
  .attachment { display: inline-block; margin-top: 0.5rem; padding: 0.375rem 0.625rem; background: rgba(0,0,0,0.04); border: 1px solid var(--line); border-radius: 8px; color: var(--brand); text-decoration: none; font-size: 0.875rem; font-weight: 500; }
  .attachment:hover { background: rgba(0,0,0,0.08); }
  .actions { display: flex; flex-direction: column; gap: 0.25rem; margin-top: 0.375rem; max-width: 100%; }
  .action-form { display: block; margin: 0; }
  .action-btn { display: flex; flex-direction: column; align-items: flex-start; width: 100%; text-align: left; padding: 0.625rem 0.875rem; background: var(--card); border: 1px solid var(--brand-soft, #cfe0d9); border-radius: 12px; color: var(--brand); font-weight: 500; cursor: pointer; font-size: 0.9375rem; line-height: 1.3; transition: background 100ms, border-color 100ms; }
  .action-btn:hover { background: var(--brand-tint, #e8efeb); border-color: var(--brand); }
  .action-btn:active { transform: translateY(1px); }
  .action-desc { color: var(--muted); font-size: 0.75rem; font-weight: 400; margin-top: 0.125rem; }
  textarea.transcript-source { position: absolute; left: -9999px; top: -9999px; opacity: 0; pointer-events: none; }
  </style></head><body><div class="container">
<div class="toolbar"><a href="/chat">← all threads</a><div class="toolbar-right"><button type="button" class="copy-log" onclick="copyTranscript(this)">Copy log</button><form class="reset" method="POST" action="/chat/${encodeURIComponent(phone)}/reset" onsubmit="return confirm('Wipe this lead and start over?');"><button type="submit">Reset</button></form></div></div>
<h1 style="font-size: 1.125rem; margin: 0;">${escapeHtml(phone)}</h1>
<div class="thread">${turns || '<div class="turn turn-system">No messages yet — say hi below.</div>'}</div>
<form class="composer" method="POST" action="/chat/${encodeURIComponent(phone)}/send">
  <input name="body" placeholder="Type a message…" autocomplete="off" autofocus required />
  <button type="submit">Send</button>
</form>
<textarea class="transcript-source" id="transcript-source" readonly>${escapeHtml(transcript)}</textarea>
</div>
<script>
window.scrollTo(0, document.body.scrollHeight);
function copyTranscript(btn) {
  var src = document.getElementById('transcript-source');
  var text = src ? src.value : '';
  var done = function () {
    var original = btn.textContent;
    btn.textContent = 'Copied';
    btn.classList.add('copied');
    setTimeout(function () { btn.textContent = original; btn.classList.remove('copied'); }, 1500);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, function () { fallback(); });
  } else { fallback(); }
  function fallback() {
    src.style.cssText = 'position:fixed;left:0;top:0;opacity:0;';
    src.select();
    try { document.execCommand('copy'); done(); } catch (e) { alert('Copy failed — select the text manually.'); }
    src.style.cssText = '';
  }
}
</script>
</body></html>`;
}

function baseStyles(): string {
  return `<style>
  :root { --bg: #fafafa; --fg: #111; --muted: #6b7280; --card: #fff; --line: #e5e7eb; --brand: #25d366; --red: #ef4444; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0a0a0a; --fg: #f5f5f5; --muted: #9ca3af; --card: #1a1a1a; --line: #262626; }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
  .container { max-width: 720px; margin: 0 auto; padding: 1rem; min-height: 100vh; display: flex; flex-direction: column; }
  h1 { font-size: 1.25rem; margin: 0 0 0.5rem 0; }
  h2 { font-size: 0.875rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin: 1.5rem 0 0.5rem 0; }
  p.lede { color: var(--muted); margin: 0 0 1rem 0; font-size: 0.875rem; }
  label { display: block; font-size: 0.75rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; margin: 0 0 0.5rem 0; }
  input { width: 100%; padding: 0.75rem; border: 1px solid var(--line); border-radius: 8px; background: var(--card); color: var(--fg); font-size: 1rem; margin-bottom: 0.75rem; }
  button { padding: 0.75rem 1.25rem; background: var(--brand); color: white; border: none; border-radius: 8px; font-weight: 600; cursor: pointer; }
  ul.threads { list-style: none; padding: 0; margin: 0; }
  ul.threads li { padding: 0.625rem 0.75rem; border: 1px solid var(--line); border-radius: 8px; margin-bottom: 0.5rem; background: var(--card); }
  ul.threads a { color: var(--fg); text-decoration: none; font-weight: 600; }
  .muted { color: var(--muted); font-size: 0.875rem; font-weight: normal; }
  </style>`;
}
