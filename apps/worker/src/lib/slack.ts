import { WebClient } from "@slack/web-api";
import { type Logger, getEnv } from "@whatsappos/shared";

let cachedClient: WebClient | undefined;

export function getSlackClient(): WebClient {
  if (!cachedClient) {
    cachedClient = new WebClient(getEnv().SLACK_BOT_TOKEN);
  }
  return cachedClient;
}

export function resetSlackClient(): void {
  cachedClient = undefined;
}

export interface ViewingDmArgs {
  agentSlackUserId: string;
  viewingId: string;
  leadName: string | null;
  leadPhone: string;
  listingTitle: string;
  listingArea: string;
  listingPriceAed: number;
  listingTransaction: "sale" | "rent";
  scheduledAt: Date;
  timezone: string;
  log?: Logger;
  /** Override client (DI for tests). */
  client?: WebClient;
}

export interface SlackPostResult {
  channel: string;
  ts: string;
}

/**
 * Sends a viewing-confirmation DM to the assigned agent with Confirm /
 * Suggest different time / Reject / Reassign buttons. Block-action ids
 * embed the viewing_id so the slack-action handler can resolve them
 * without re-querying.
 */
export async function sendViewingConfirmationDm(args: ViewingDmArgs): Promise<SlackPostResult> {
  const client = args.client ?? getSlackClient();
  const formatted = formatLocal(args.scheduledAt, args.timezone);
  const priceLine = `${args.listingTransaction === "rent" ? "Rent" : "Sale"} · AED ${args.listingPriceAed.toLocaleString()}`;
  const text = `Viewing request for ${args.listingTitle} on ${formatted}`;
  const result = await client.chat.postMessage({
    channel: args.agentSlackUserId,
    text,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "New viewing request" },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Listing*\n${args.listingTitle}` },
          { type: "mrkdwn", text: `*Area*\n${args.listingArea}` },
          { type: "mrkdwn", text: `*Lead*\n${args.leadName ?? "Anonymous"}\n${args.leadPhone}` },
          { type: "mrkdwn", text: `*Time requested*\n${formatted}` },
          { type: "mrkdwn", text: `*Price*\n${priceLine}` },
        ],
      },
      {
        type: "actions",
        block_id: `viewing_actions_${args.viewingId}`,
        elements: [
          {
            type: "button",
            style: "primary",
            text: { type: "plain_text", text: "Confirm" },
            value: args.viewingId,
            action_id: `viewing_confirm:${args.viewingId}`,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Suggest a new time" },
            value: args.viewingId,
            action_id: `viewing_reschedule:${args.viewingId}`,
          },
          {
            type: "button",
            style: "danger",
            text: { type: "plain_text", text: "Reject" },
            value: args.viewingId,
            action_id: `viewing_reject:${args.viewingId}`,
          },
          {
            type: "button",
            text: { type: "plain_text", text: "Reassign" },
            value: args.viewingId,
            action_id: `viewing_reassign:${args.viewingId}`,
          },
        ],
      },
    ],
  });
  if (!result.ok || !result.channel || !result.ts) {
    throw new Error(`slack postMessage failed: ${result.error ?? "unknown"}`);
  }
  args.log?.info("viewing dm sent", {
    viewing_id: args.viewingId,
    channel: result.channel,
    ts: result.ts,
  });
  return { channel: result.channel, ts: result.ts };
}

export interface PostToChannelArgs {
  channelId: string;
  text: string;
  blocks?: unknown[];
  log?: Logger;
  client?: WebClient;
}

/**
 * Generic Slack channel poster. Used by escalate_to_human (post to
 * #leads-test) and the viewing-timeout cron (broker alerts at 60 min).
 */
export async function postToChannel(args: PostToChannelArgs): Promise<SlackPostResult> {
  const client = args.client ?? getSlackClient();
  const result = await client.chat.postMessage({
    channel: args.channelId,
    text: args.text,
    blocks: args.blocks as never,
  });
  if (!result.ok || !result.channel || !result.ts) {
    throw new Error(`slack channel post failed: ${result.error ?? "unknown"}`);
  }
  args.log?.info("slack channel post ok", { channel: result.channel, ts: result.ts });
  return { channel: result.channel, ts: result.ts };
}

function formatLocal(d: Date, timezone: string): string {
  try {
    return d.toLocaleString("en-GB", {
      timeZone: timezone,
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return d.toISOString();
  }
}
