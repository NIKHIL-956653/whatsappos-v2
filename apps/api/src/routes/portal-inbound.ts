import { type Database, brokerages, eq, portalLeadIntakes } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { Hono } from "hono";

/**
 * Postmark Inbound webhook receiver. Phase 1 of broker-fit portal lead
 * ingestion. Brokers auto-forward Bayut / Property Finder / Dubizzle lead
 * emails to `leads-<brokerage-slug>@<PORTAL_INBOUND_DOMAIN>`. Postmark catches
 * them and POSTs a JSON envelope here. We:
 *
 *   1. Verify HTTP basic-auth (Postmark's recommended webhook auth — see
 *      https://postmarkapp.com/developer/user-guide/inbound).
 *   2. Resolve the brokerage from the To-address local-part.
 *   3. Insert a portal_lead_intakes row keyed on (provider, MessageID).
 *      Duplicate Postmark replays no-op cleanly via the unique index.
 *   4. Queue a PortalInboundJob for the worker to parse + create the lead +
 *      fire the WhatsApp auto-response.
 *
 * This file deliberately does NOT parse the email body. Parsing happens in
 * the worker (apps/worker/src/lib/portal-parser/) so the HTTP path stays
 * thin and idempotent. Postmark retries failed webhooks; we want each retry
 * to converge on the same end state.
 *
 * See ARCHITECTURE.md § Portal lead ingestion (email-bridge).
 */

/**
 * Minimal subset of BullMQ's Queue.add the route depends on. Mirrors the
 * pattern in twilio-inbound.ts so apps/api doesn't take a direct bullmq dep.
 */
export interface PortalInboundQueueAdapter {
  add: (
    name: string,
    data: unknown,
    opts?: { jobId?: string; removeOnComplete?: number; removeOnFail?: number },
  ) => Promise<unknown>;
}

export interface PortalInboundRouteDeps {
  db: Database;
  log: Logger;
  portalInboundQueue: PortalInboundQueueAdapter;
}

/**
 * Subset of the Postmark Inbound JSON envelope we read. Postmark sends a much
 * larger payload; we typedef only the fields we use. Full spec:
 * https://postmarkapp.com/developer/user-guide/inbound/parse-an-email
 */
interface PostmarkInboundEnvelope {
  MessageID?: string;
  From?: string;
  FromFull?: { Email?: string; Name?: string };
  To?: string;
  ToFull?: Array<{ Email?: string; Name?: string; MailboxHash?: string }>;
  Subject?: string;
  TextBody?: string;
  HtmlBody?: string;
  Headers?: Array<{ Name: string; Value: string }>;
}

export function createPortalInboundRoute(deps: PortalInboundRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  route.post("/portal-inbound", async (c) => {
    // 1. Basic-auth gate. Postmark's recommended auth model is HTTP basic.
    // We never log the supplied creds. A missing config in env is treated as
    // "feature disabled" — return 503 so Postmark stops retrying for a while.
    if (!env.POSTMARK_INBOUND_WEBHOOK_USER || !env.POSTMARK_INBOUND_WEBHOOK_PASS) {
      deps.log.warn("portal-inbound called but webhook auth not configured");
      return c.text("service unavailable", 503);
    }
    if (!verifyBasicAuth(c.req.header("authorization"), env)) {
      deps.log.warn("portal-inbound basic-auth mismatch");
      return c.text("forbidden", 403);
    }

    // 2. Parse the Postmark envelope. Postmark always sends valid JSON, but
    // be defensive — a malformed body is logged + 200'd so Postmark doesn't
    // retry into a black hole.
    let envelope: PostmarkInboundEnvelope;
    try {
      envelope = (await c.req.json()) as PostmarkInboundEnvelope;
    } catch (err) {
      deps.log.warn("portal-inbound bad json", { err: (err as Error).message });
      return c.text("ok", 200);
    }

    const messageId = envelope.MessageID;
    if (!messageId) {
      deps.log.warn("portal-inbound missing MessageID");
      return c.text("ok", 200);
    }

    const toEmail = pickToEmail(envelope);
    const fromEmail = envelope.FromFull?.Email ?? envelope.From ?? null;
    const subject = envelope.Subject ?? null;

    // 3. Resolve the brokerage from the local-part of the inbound address.
    // Expected shape: `leads-<slug>@<PORTAL_INBOUND_DOMAIN>`.
    const slug = parseInboundSlug(toEmail, env.PORTAL_INBOUND_DOMAIN);

    if (!slug) {
      // Unknown / malformed inbound address. Log + audit, return 200 so
      // Postmark stops retrying. Don't leak which slugs exist.
      await deps.db
        .insert(portalLeadIntakes)
        .values({
          brokerageId: null,
          provider: env.PORTAL_INBOUND_PROVIDER,
          providerMessageId: messageId,
          fromAddress: fromEmail,
          toAddress: toEmail,
          subject,
          status: "rejected_unknown_brokerage",
          failureReason: `no slug parsed from to-address ${toEmail ?? "(missing)"}`,
        })
        .onConflictDoNothing({
          target: [portalLeadIntakes.provider, portalLeadIntakes.providerMessageId],
        });
      return c.text("ok", 200);
    }

    const [brokerage] = await deps.db
      .select({ id: brokerages.id })
      .from(brokerages)
      .where(eq(brokerages.portalInboundSlug, slug))
      .limit(1);

    if (!brokerage) {
      await deps.db
        .insert(portalLeadIntakes)
        .values({
          brokerageId: null,
          provider: env.PORTAL_INBOUND_PROVIDER,
          providerMessageId: messageId,
          fromAddress: fromEmail,
          toAddress: toEmail,
          subject,
          status: "rejected_unknown_brokerage",
          failureReason: `slug "${slug}" not provisioned for any brokerage`,
        })
        .onConflictDoNothing({
          target: [portalLeadIntakes.provider, portalLeadIntakes.providerMessageId],
        });
      deps.log.warn("portal-inbound unknown brokerage slug", { slug });
      return c.text("ok", 200);
    }

    // 4. Insert the intake row. Unique-index on (provider, MessageID) means
    // Postmark retries converge cleanly to a single row.
    const [intake] = await deps.db
      .insert(portalLeadIntakes)
      .values({
        brokerageId: brokerage.id,
        provider: env.PORTAL_INBOUND_PROVIDER,
        providerMessageId: messageId,
        fromAddress: fromEmail,
        toAddress: toEmail,
        subject,
        status: "received",
        // The full raw envelope lives here until the worker parses it. We do
        // not store HtmlBody if TextBody is present — keeps the row size sane
        // for high-volume brokerages.
        parsedData: {
          raw: {
            TextBody: envelope.TextBody ?? null,
            HtmlBody: envelope.TextBody ? null : (envelope.HtmlBody ?? null),
            Headers: envelope.Headers ?? null,
          },
        },
      })
      .onConflictDoNothing({
        target: [portalLeadIntakes.provider, portalLeadIntakes.providerMessageId],
      })
      .returning({ id: portalLeadIntakes.id });

    if (!intake) {
      // Duplicate Postmark MessageID — we've already accepted this email.
      deps.log.info("portal-inbound duplicate message", { messageId, slug });
      return c.text("ok", 200);
    }

    // 5. Hand off to the worker. The worker owns the parser dispatch + lead
    // creation + WA send (so the route stays <100ms even on a backed-up DB).
    await deps.portalInboundQueue.add(
      "portal-inbound",
      { intakeId: intake.id },
      {
        jobId: `portal-inbound:${intake.id}`,
        removeOnComplete: 1000,
        removeOnFail: 1000,
      },
    );

    deps.log.info("portal-inbound accepted", { intakeId: intake.id, slug });
    return c.text("ok", 200);
  });

  return route;
}

/**
 * Constant-time-ish basic-auth check. We do NOT log either supplied or
 * expected credentials. The Authorization header format is exactly
 * `Basic <base64(user:pass)>`.
 */
function verifyBasicAuth(
  header: string | undefined,
  env: { POSTMARK_INBOUND_WEBHOOK_USER?: string; POSTMARK_INBOUND_WEBHOOK_PASS?: string },
): boolean {
  if (!header || !header.startsWith("Basic ")) return false;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf-8");
  const colonAt = decoded.indexOf(":");
  if (colonAt < 0) return false;
  const user = decoded.slice(0, colonAt);
  const pass = decoded.slice(colonAt + 1);
  return user === env.POSTMARK_INBOUND_WEBHOOK_USER && pass === env.POSTMARK_INBOUND_WEBHOOK_PASS;
}

/**
 * Pull the inbound address Postmark routed to. Postmark gives both a string
 * `To` and a structured `ToFull` array; prefer the structured form because
 * forwarded emails often have multiple addresses.
 */
function pickToEmail(envelope: PostmarkInboundEnvelope): string | null {
  if (envelope.ToFull && envelope.ToFull.length > 0) {
    for (const t of envelope.ToFull) {
      if (t.Email) return t.Email.toLowerCase();
    }
  }
  if (envelope.To) {
    // The string form may include display name: `Name <addr@host>`.
    const m = envelope.To.match(/<([^>]+)>/);
    if (m?.[1]) return m[1].toLowerCase();
    return envelope.To.trim().toLowerCase();
  }
  return null;
}

/**
 * Extract the slug from `leads-<slug>@<inboundDomain>`. Returns null for any
 * address that doesn't match the expected shape — including addresses on a
 * different domain (so we don't accept random forwards).
 */
export function parseInboundSlug(email: string | null, inboundDomain: string): string | null {
  if (!email) return null;
  const atAt = email.indexOf("@");
  if (atAt < 0) return null;
  const local = email.slice(0, atAt);
  const domain = email.slice(atAt + 1);
  if (domain.toLowerCase() !== inboundDomain.toLowerCase()) return null;
  if (!local.startsWith("leads-")) return null;
  const slug = local.slice("leads-".length);
  // Mirror the DB-level format check.
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(slug)) return null;
  return slug;
}
