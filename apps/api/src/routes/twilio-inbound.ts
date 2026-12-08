import { type Database, conversations, leads, messages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { handleAgentInbound, resolveAgentByPhone } from "@whatsappos/worker/agent/agent-actions";
import { matchesStop } from "@whatsappos/worker/agent/keywords";
import { Hono } from "hono";
import type { Redis } from "ioredis";
import { type RateLimitConfig, planInboundDispatch } from "../lib/rate-limit";
import { verifyTwilioSignature } from "../lib/signature";

/**
 * Minimal subset of BullMQ's Queue.add that the route depends on. Defined
 * locally so apps/api doesn't have to take a direct bullmq dep — the worker
 * owns BullMQ and passes a typed adapter.
 */
export interface InboundQueueAdapter {
  add: (
    name: string,
    data: unknown,
    opts?: { jobId?: string; delay?: number; removeOnComplete?: number; removeOnFail?: number },
  ) => Promise<unknown>;
}

export interface TwilioInboundRouteDeps {
  db: Database;
  log: Logger;
  inboundQueue: InboundQueueAdapter;
  /** Redis for the webhook rate limits. Absent → no limiting (dev/test). */
  redis?: Redis;
  /** Override the URL used for signature verification (tests, multi-tunnel). */
  canonicalUrlOverride?: string;
  /** Override the active brokerage; defaults to env.DEMO_BROKERAGE_ID for pilot 1 single-tenant. */
  brokerageId?: string;
  /** Override per-phone rate limit (tests). */
  phoneLimits?: RateLimitConfig;
  /** Override per-brokerage rate limit (tests). */
  brokerageLimits?: RateLimitConfig;
  /** Override how long the limiter may take before it is skipped (tests). */
  rateLimitTimeoutMs?: number;
}

export function createTwilioInboundRoute(deps: TwilioInboundRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  route.post("/twilio/inbound", async (c) => {
    const start = performance.now();
    const rawBody = await c.req.text();
    const params = parseFormUrlEncoded(rawBody);
    const sigHeader = c.req.header("x-twilio-signature") ?? null;

    const url = deps.canonicalUrlOverride ?? canonicalUrl(c);
    const ok = verifyTwilioSignature({
      authToken: env.TWILIO_AUTH_TOKEN,
      signatureHeader: sigHeader,
      url,
      params,
    });
    if (!ok) {
      deps.log.warn("twilio sig mismatch", { url, has_sig: Boolean(sigHeader) });
      return c.text("forbidden", 403);
    }

    const messageSid = params.MessageSid;
    const fromPhone = (params.From ?? "").replace(/^whatsapp:/, "");
    const body = params.Body ?? "";
    if (!messageSid || !fromPhone) {
      deps.log.warn("twilio missing required fields", {
        has_sid: Boolean(messageSid),
        has_from: Boolean(fromPhone),
      });
      return c.text("bad request", 400);
    }

    const mediaUrls = collectMedia(params, "MediaUrl");
    const mediaTypes = collectMedia(params, "MediaContentType");

    // Interactive reply fields (when lead taps a quick-reply button or
    // selects a list item from a Twilio Content template).
    //   ButtonText / ButtonPayload  → quick-reply taps
    //   ListId                      → list-picker selection (the item.id we set
    //                                 when creating the Content template)
    //   OriginalRepliedMessageSid   → the SID of OUR message they're replying to
    // The Body field is also populated with the visible title of the chosen
    // option, so the agent loop sees something meaningful even without
    // payload-aware logic.
    const buttonPayload = params.ButtonPayload ?? null;
    const buttonText = params.ButtonText ?? null;
    const listId = params.ListId ?? null;
    const repliedToMessageSid = params.OriginalRepliedMessageSid ?? null;

    const brokerageId = deps.brokerageId ?? env.DEMO_BROKERAGE_ID;

    // Idempotency: if a message with this twilio_sid already exists, skip.
    // Twilio retries on a 5xx response can deliver the same MessageSid again.
    const existing = await deps.db
      .select({ id: messages.id })
      .from(messages)
      .where(sql`${messages.twilioSid} = ${messageSid}`)
      .limit(1);

    if (existing.length > 0) {
      const elapsed = Math.round(performance.now() - start);
      deps.log.info("twilio inbound duplicate ignored", {
        twilio_sid: messageSid,
        elapsed_ms: elapsed,
      });
      // Empty 204: tells Twilio "received, do not auto-reply." Returning a
      // text body causes the sandbox to deliver it as a message to the lead.
      return c.body(null, 204);
    }

    // Day 3 of Slack → WhatsApp transition (locked decision #8): if the
    // From-phone matches an active agent for this brokerage, route to the
    // agent-actions handler INSTEAD of the lead agent loop. This is how
    // agents tap Confirm/Reject/etc. on WhatsApp instead of in Slack.
    //
    // We never persist the agent's message into the messages table or
    // create a conversation — the agent isn't a "lead" and we don't want
    // their messages showing up in dashboards or leaking into the lead's
    // conversation context. Pure operator action.
    const agentRow = await resolveAgentByPhone(deps.db, brokerageId, fromPhone);
    if (agentRow) {
      const result = await handleAgentInbound({
        db: deps.db,
        log: deps.log,
        agentId: agentRow.id,
        agentName: agentRow.name,
        brokerageId,
        fromPhone,
        body,
        buttonPayload,
        repliedToMessageSid,
      });
      const elapsed = Math.round(performance.now() - start);
      deps.log.info("twilio inbound agent action", {
        agent_id: agentRow.id,
        twilio_sid: messageSid,
        outcome: result.outcome,
        target_id: result.targetId,
        elapsed_ms: elapsed,
      });
      return c.body(null, 204);
    }

    const { conversationId, messageId } = await persistInbound(deps.db, {
      brokerageId,
      fromPhone,
      messageSid,
      body,
      mediaUrls,
      mediaTypes,
    });

    // 8-second multi-message debounce. Each message gets its own BullMQ job
    // (jobId = messageId) so we never lose messages to dedup. Within the 8s
    // window, multiple messages will produce multiple jobs that fire in
    // sequence; the agent loop reads ALL recent messages from
    // ctx.recentMessages snapshot and produces a coherent reply that covers
    // them all. Subsequent fires will see the now-already-replied state and
    // produce idempotent follow-ups (or short-circuit via post-checks rate
    // limit).
    // 4s debounce: long enough to coalesce typical "Hi → Hello" double-taps,
    // short enough to keep perceived response time under 10s for simple turns.
    // The stale-inbound check in the worker handles bursts that arrive within
    // the window by short-circuiting earlier jobs.
    const DEBOUNCE_MS = 4_000;
    await deps.db.execute(
      sql`UPDATE conversations
          SET inbound_debounce_until = now() + interval '8 seconds'
          WHERE id = ${conversationId}::uuid`,
    );

    // Phase 8 limits only defer the job — the message is already saved.
    const dispatch = await planInboundDispatch({
      redis: deps.redis,
      log: deps.log,
      phone: fromPhone,
      brokerageId,
      isOptOut: matchesStop(body),
      debounceMs: DEBOUNCE_MS,
      phoneLimits: deps.phoneLimits,
      brokerageLimits: deps.brokerageLimits,
      timeoutMs: deps.rateLimitTimeoutMs,
    });
    if (dispatch.deferredBy) {
      deps.log.info("twilio inbound deferred by rate limit", {
        twilio_sid: messageSid,
        message_id: messageId,
        conversation_id: conversationId,
        deferred_by: dispatch.deferredBy,
        delay_ms: dispatch.delayMs,
        current: dispatch.current,
        limit: dispatch.limit,
      });
    }

    await deps.inboundQueue.add(
      "inbound",
      {
        conversationId,
        messageId,
        twilioSid: messageSid,
        brokerageId,
        // Interactive-reply context — null on plain-text inbounds. Phase 2+
        // consumers (welcome-menu handler, listings/slot pickers) read this
        // to route on the structured ID instead of guessing from text.
        interactive:
          buttonPayload || listId
            ? {
                buttonPayload,
                buttonText,
                listId,
                repliedToMessageSid,
              }
            : null,
      },
      {
        jobId: messageId,
        delay: dispatch.delayMs,
        removeOnComplete: 100,
        removeOnFail: 1000,
      },
    );

    if (buttonPayload || listId) {
      deps.log.info("twilio inbound interactive reply", {
        twilio_sid: messageSid,
        button_payload: buttonPayload,
        list_id: listId,
        replied_to: repliedToMessageSid,
      });
    }

    const elapsed = Math.round(performance.now() - start);
    deps.log.info("twilio inbound enqueued", {
      twilio_sid: messageSid,
      message_id: messageId,
      conversation_id: conversationId,
      elapsed_ms: elapsed,
    });
    return c.body(null, 204);
  });

  return route;
}

function canonicalUrl(c: {
  req: { url: string; header: (k: string) => string | undefined };
}): string {
  const env = getEnv();
  if (env.RAILWAY_PUBLIC_URL) {
    const base = env.RAILWAY_PUBLIC_URL.replace(/\/$/, "");
    const path = new URL(c.req.url).pathname;
    return `${base}${path}`;
  }
  // Fall back to forwarded host (ngrok / cloudflared) if present.
  const fwdHost = c.req.header("x-forwarded-host");
  const fwdProto = c.req.header("x-forwarded-proto") ?? "https";
  if (fwdHost) {
    const path = new URL(c.req.url).pathname;
    return `${fwdProto}://${fwdHost}${path}`;
  }
  return c.req.url;
}

function parseFormUrlEncoded(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (!raw) return params;
  for (const segment of raw.split("&")) {
    if (!segment) continue;
    const eq = segment.indexOf("=");
    if (eq === -1) continue;
    const key = decodeURIComponent(segment.slice(0, eq).replace(/\+/g, " "));
    const value = decodeURIComponent(segment.slice(eq + 1).replace(/\+/g, " "));
    params[key] = value;
  }
  return params;
}

function collectMedia(params: Record<string, string>, prefix: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < 10; i++) {
    const key = `${prefix}${i}`;
    if (params[key]) out.push(params[key]);
  }
  return out;
}

interface PersistInboundArgs {
  brokerageId: string;
  fromPhone: string;
  messageSid: string;
  body: string;
  mediaUrls: string[];
  mediaTypes: string[];
}

interface PersistInboundResult {
  conversationId: string;
  messageId: string;
}

export async function persistInbound(
  db: Database,
  args: PersistInboundArgs,
): Promise<PersistInboundResult> {
  // Upsert the lead by (brokerage_id, phone). On conflict do nothing so the
  // existing lead is reused, preserving qualification fields across messages.
  const insertedLeads = await db
    .insert(leads)
    .values({
      brokerageId: args.brokerageId,
      phone: args.fromPhone,
      lastMessageAt: new Date(),
    })
    .onConflictDoNothing({ target: [leads.brokerageId, leads.phone] })
    .returning({ id: leads.id });

  const leadId =
    insertedLeads[0]?.id ??
    (
      await db
        .select({ id: leads.id })
        .from(leads)
        .where(
          sql`${leads.brokerageId} = ${args.brokerageId} AND ${leads.phone} = ${args.fromPhone}`,
        )
        .limit(1)
    )[0]?.id;

  if (!leadId) {
    throw new Error("failed to upsert lead");
  }

  // Find or create the active conversation. Pilot 1 uses one conversation per
  // (lead, brokerage) — there's no concept of separate threads.
  const existingConv = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      sql`${conversations.leadId} = ${leadId} AND ${conversations.state} IN ('active', 'escalated')`,
    )
    .limit(1);

  let conversationId = existingConv[0]?.id;
  if (!conversationId) {
    const inserted = await db
      .insert(conversations)
      .values({
        leadId,
        brokerageId: args.brokerageId,
      })
      .returning({ id: conversations.id });
    conversationId = inserted[0]?.id;
  }
  if (!conversationId) {
    throw new Error("failed to create conversation");
  }

  // Insert the inbound message; UNIQUE(twilio_sid) prevents duplicates.
  const inserted = await db
    .insert(messages)
    .values({
      conversationId,
      direction: "inbound",
      body: args.body,
      twilioSid: args.messageSid,
      mediaUrls: args.mediaUrls.length > 0 ? args.mediaUrls : undefined,
      mediaTypes: args.mediaTypes.length > 0 ? args.mediaTypes : undefined,
    })
    .returning({ id: messages.id });

  const messageId = inserted[0]?.id;
  if (!messageId) {
    throw new Error("failed to insert inbound message");
  }

  // Bump the lead's last_message_at for leak-rate calculations.
  await db.update(leads).set({ lastMessageAt: new Date() }).where(sql`${leads.id} = ${leadId}`);

  return { conversationId, messageId };
}
