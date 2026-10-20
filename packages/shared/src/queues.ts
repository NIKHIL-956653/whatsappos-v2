export const QUEUE = {
  inbound: "whatsappos-inbound",
  outboundRecovery: "whatsappos-outbound-recovery",
  viewingTimeout: "whatsappos-viewing-timeout",
  followup: "whatsappos-followup",
  listingStatus: "whatsappos-listing-status",
  dailyReport: "whatsappos-daily-report",
  costAlert: "whatsappos-cost-alert",
  aiHealth: "whatsappos-ai-health",
  portalInbound: "whatsappos-portal-inbound",
} as const;

export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

export interface InboundJob {
  conversationId: string;
  messageId: string;
  twilioSid: string;
  brokerageId: string;
  /** Set when this job was scheduled by the debounce window flush, not the initial inbound. */
  flushBatch?: boolean;
}

export interface ViewingTimeoutJob {
  viewingId: string;
}

export interface FollowupJob {
  followUpQueueId: string;
}

export interface ListingStatusJob {
  /** Empty payload — worker scans for any change since last run. */
  scanFromTs?: string;
}

/**
 * Portal email-bridge job. The /portal-inbound route inserts a
 * portal_lead_intakes row (status='received'), then queues this job. The
 * worker picks the parser, populates parsed_data, creates the lead +
 * conversation, and enqueues the WA auto-response.
 */
export interface PortalInboundJob {
  intakeId: string;
}

export function redisConnectionFromUrl(url: string): {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: { rejectUnauthorized: boolean };
} {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username || "default",
    password: parsed.password,
    tls: { rejectUnauthorized: true },
  };
}
