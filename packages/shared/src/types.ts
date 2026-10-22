export type Language = "en" | "ar" | "hi";
/** Raw language-detector verdict for one message. "other" = none of the supported languages. */
export type DetectedLanguage = Language | "other";

export type MessageDirection = "inbound" | "outbound" | "system";
export type MessageStatus = "pending" | "sent" | "failed" | "anonymized";

export type ConsentChoice = "pending" | "ai" | "ai_implicit" | "human" | "none";
export type CurrentHandler = "none" | "ai" | "human" | "escalated";
export type ConversationState = "active" | "dormant" | "escalated" | "closed" | "spam";

export type CurrentStep =
  | "awaiting_consent"
  | "greeting"
  | "qualifying"
  | "matching"
  | "viewing_requested"
  | "viewing_confirmed"
  | "post_booking"
  | "re_engage"
  | "dormant"
  | "awaiting_human"
  | "ai_pending_recovery";

export type QualificationStatus =
  | "new"
  | "qualifying"
  | "qualified"
  | "disqualified"
  | "viewing_requested"
  | "booked"
  | "won"
  | "lost";

export type ListingStatus = "active" | "reserved" | "sold" | "off_market";
export type Transaction = "sale" | "rent";

export type ViewingStatus =
  | "proposed"
  | "confirmed"
  | "rejected"
  | "rescheduled"
  | "completed"
  | "no_show"
  | "cancelled";

export type EscalationReason =
  | "lead_requested"
  | "price_negotiation"
  | "out_of_scope"
  | "frustrated"
  | "agent_loop_exceeded"
  | "unknown_property"
  | "unknown_detail"
  | "market_trends"
  | "transcription_failed";

export type LeakEventType =
  | "no_response_30min"
  | "no_response_12h"
  | "duplicate_touch"
  | "no_followup_24h"
  | "outside_hours_no_ack"
  | "opted_out_after_too_many"
  | "human_requested_no_response_60min"
  | "viewing_confirmation_timeout"
  | "escalation_question"
  | "agent_loop_exceeded"
  | "transcription_failed"
  | "ai_outage_unhandled"
  | "listing_sold_mid_conversation";

export type AuditEventType =
  | "pii_deletion_requested"
  | "pii_deletion_approved"
  | "pii_deletion_executed"
  | "ai_paused"
  | "ai_resumed"
  | "daily_spend_cap_hit"
  | "per_conversation_cap_hit"
  | "manual_db_edit"
  | "broker_setting_change";

/** Result of the 9-step pre-check chain. shortCircuit=true means agent loop should not run. */
export type PreCheckResult =
  | { shortCircuit: false }
  | {
      shortCircuit: true;
      reason:
        | "stop"
        | "opted_out"
        | "ai_paused"
        | "spam"
        | "consent_pending"
        | "human_keyword"
        | "handler_not_ai"
        | "negotiation"
        | "prompt_injection";
      replyTemplateKey?: string;
    };

/** Outcome of a single agent run. */
export type AgentResult =
  | { kind: "replied"; messageId: string; twilioSid?: string }
  | { kind: "escalated"; reason: EscalationReason }
  | { kind: "silent"; reason: string }
  | { kind: "fallback"; reason: "outage" | "cap_hit" };

/** Snapshot returned by get_conversation_context RPC (H5: anonymized bodies replaced). */
export interface AgentContext {
  conversationId: string;
  brokerageId: string;
  leadId: string;
  language: Language;
  currentStep: CurrentStep;
  currentHandler: CurrentHandler;
  consentChoice: ConsentChoice | null;
  recentMessages: AgentContextMessage[];
  leadSummary: AgentContextLeadSummary;
  listingsSnapshot: AgentContextListing[];
  brokerageInfo: AgentContextBrokerage;
  /**
   * Rolling summary of everything older than recentMessages (Phase 5, F6),
   * or null when the conversation fits in the window. `through` is the
   * sent_at of the last message it covers.
   */
  conversationSummary: { text: string; through: string } | null;
  /** Total messages in the conversation (all directions). */
  messageCount: number;
  /** Messages newer than what conversationSummary covers (all of them when there is none). */
  unsummarisedCount: number;
}

export interface AgentContextMessage {
  id: string;
  direction: MessageDirection;
  body: string;
  bodyAnonymized: boolean;
  sentAt: string;
  /**
   * Detector verdict recorded for this message (messages.language_detected),
   * or null if none was recorded. Per-message, never inherited from the lead.
   */
  languageDetected: DetectedLanguage | null;
}

export interface AgentContextLeadSummary {
  name: string | null;
  budgetMin: number | null;
  budgetMax: number | null;
  areaPreference: string | null;
  bedrooms: string | null;
  timeline: string | null;
  financing: string | null;
  qualificationStatus: QualificationStatus;
}

export interface AgentContextListing {
  id: string;
  refNo: string | null;
  title: string;
  area: string;
  bedrooms: string;
  priceAed: number;
  transaction: Transaction;
  status: ListingStatus;
}

export interface AgentContextBrokerage {
  name: string;
  reraPermit: string | null;
  businessHoursStart: string;
  businessHoursEnd: string;
  timezone: string;
  defaultLanguage: Language;
  consentMode: "always" | "after_hours" | "off";
  /** Phase 3: how listing facts reach replies — see NUMBERS_POLICY in @whatsappos/prompts. */
  groundingMode: "guard" | "placeholders";
}
