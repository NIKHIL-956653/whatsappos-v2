import { describe, expect, it, vi } from "vitest";
import { handleAgentInbound } from "../src/agent/agent-actions";

/**
 * Unit tests for agent-actions.ts. The DB and the WA sender are mocked;
 * we assert the routing decisions and the outcome string for each path.
 *
 * Day 3 of Slack → WhatsApp (locked decision #8). Day 4 will wire the
 * actual WA send paths; for now we just verify the inbound dispatcher
 * correctly classifies button taps + free-text REASSIGN.
 */

vi.mock("../src/lib/twilio", () => ({
  sendWhatsAppTwoPhase: vi.fn(async () => ({ messageSid: "SM_test" })),
}));

const log = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Parameters<typeof handleAgentInbound>[0]["log"];

const BROKERAGE_ID = "00000000-0000-0000-0000-000000000001";
const AGENT_ID = "00000000-0000-0000-0000-000000000010";
const VIEWING_ID = "00000000-0000-0000-0000-000000000020";
const CONVERSATION_ID = "00000000-0000-0000-0000-000000000030";
const LEAD_ID = "00000000-0000-0000-0000-000000000040";
const OUTBOUND_SID = "SM_outbound_template_sid";

/**
 * Build a fake Database. The agent-actions handlers call `db.execute()` in
 * a known order per code path; we drive the mock with an ordered queue
 * (executeQueue) instead of trying to pattern-match on Drizzle's opaque
 * sql template stringification.
 *
 * Order per code path:
 *   handleButtonTap (viewing_*):
 *     1. select(...) on viewing_confirmations  → vcRows
 *     2. (if resolves)  db.execute on loadViewingActionContext → ctx
 *
 *   handleReassignByFreeText:
 *     1. db.execute pending viewings lookup → pendingViewings
 *     2. db.execute find_round_robin_agent → rrAgentId
 */
function fakeDb(opts: {
  vcRows?: Array<{ viewingId: string; agentId: string }>;
  /** Ordered responses to db.execute() calls. */
  executeQueue?: Array<unknown>;
}) {
  const updateMock = vi.fn(() => ({
    set: vi.fn(() => ({
      where: vi.fn(async () => undefined),
    })),
  }));
  const queue = [...(opts.executeQueue ?? [])];
  return {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          limit: vi.fn(async () => opts.vcRows ?? []),
        })),
      })),
    })),
    update: updateMock,
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<void>) => {
      await fn({ update: updateMock });
    }),
    execute: vi.fn(async () => {
      return queue.shift() ?? [];
    }),
  } as unknown as Parameters<typeof handleAgentInbound>[0]["db"];
}

const BASE_ARGS = {
  log,
  agentId: AGENT_ID,
  agentName: "Layla",
  brokerageId: BROKERAGE_ID,
  fromPhone: "+971500000002",
};

describe("handleAgentInbound — button taps", () => {
  it("ignores button payload when no OriginalRepliedMessageSid is present", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({}),
      body: "",
      buttonPayload: "viewing_confirm",
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("ignored_no_correlation");
  });

  it("ignores viewing_confirm when the SID resolves to no viewing", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({ vcRows: [] }),
      body: "",
      buttonPayload: "viewing_confirm",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("ignored_no_correlation");
    expect(r.detail).toContain(OUTBOUND_SID);
  });

  it("ignores viewing_confirm when the viewing belongs to a different agent", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        vcRows: [{ viewingId: VIEWING_ID, agentId: "different-agent-id" }],
      }),
      body: "",
      buttonPayload: "viewing_confirm",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("ignored_no_correlation");
  });

  const VIEWING_CTX = {
    conversation_id: CONVERSATION_ID,
    lead_id: LEAD_ID,
    lead_phone: "+971501234567",
    listing_title: "Marina Promenade 2BR",
    scheduled_at: new Date("2026-06-01T14:00:00Z"),
  };

  it("confirms a viewing when payload+SID resolve to a viewing assigned to this agent", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        vcRows: [{ viewingId: VIEWING_ID, agentId: AGENT_ID }],
        executeQueue: [[VIEWING_CTX]],
      }),
      body: "",
      buttonPayload: "viewing_confirm",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("viewing_confirmed");
    expect(r.targetId).toBe(VIEWING_ID);
  });

  it("rejects a viewing", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        vcRows: [{ viewingId: VIEWING_ID, agentId: AGENT_ID }],
        executeQueue: [[VIEWING_CTX]],
      }),
      body: "",
      buttonPayload: "viewing_reject",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("viewing_rejected");
  });

  it("requests a reschedule", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        vcRows: [{ viewingId: VIEWING_ID, agentId: AGENT_ID }],
        executeQueue: [[VIEWING_CTX]],
      }),
      body: "",
      buttonPayload: "viewing_suggest_time",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("viewing_reschedule_requested");
  });

  it("acknowledges pii_approve (full handler is Day 4)", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({}),
      body: "",
      buttonPayload: "pii_approve",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("pii_approved");
  });

  it("acknowledges pii_hold", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({}),
      body: "",
      buttonPayload: "pii_hold",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("pii_held");
  });

  it("ignores unknown button payload", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({}),
      body: "",
      buttonPayload: "viewing_unknown_action",
      repliedToMessageSid: OUTBOUND_SID,
    });
    expect(r.outcome).toBe("ignored_unknown_payload");
  });
});

describe("handleAgentInbound — REASSIGN free-text", () => {
  it("reassigns the only pending viewing", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        executeQueue: [
          [{ viewing_id: VIEWING_ID }],
          [{ find_round_robin_agent: "different-agent-id" }],
        ],
      }),
      body: "REASSIGN",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("viewing_reassigned");
    expect(r.targetId).toBe(VIEWING_ID);
  });

  it("is case-insensitive and trims whitespace", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        executeQueue: [
          [{ viewing_id: VIEWING_ID }],
          [{ find_round_robin_agent: "different-agent-id" }],
        ],
      }),
      body: "  reassign  ",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("viewing_reassigned");
  });

  it("returns ignored_free_text when no pending viewings", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({ executeQueue: [[]] }),
      body: "REASSIGN",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("ignored_free_text");
    expect(r.detail).toContain("no pending");
  });

  it("returns ignored_free_text when multiple pending viewings (ambiguous)", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        executeQueue: [[{ viewing_id: VIEWING_ID }, { viewing_id: "another-viewing-id" }]],
      }),
      body: "REASSIGN",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("ignored_free_text");
    expect(r.detail).toContain("ambiguous");
  });

  it("returns viewing_reassign_no_other_agent when round-robin returns the same agent", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        executeQueue: [[{ viewing_id: VIEWING_ID }], [{ find_round_robin_agent: AGENT_ID }]],
      }),
      body: "REASSIGN",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("viewing_reassign_no_other_agent");
  });

  it("returns viewing_reassign_no_other_agent when round-robin returns null", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({
        executeQueue: [[{ viewing_id: VIEWING_ID }], [{ find_round_robin_agent: null }]],
      }),
      body: "REASSIGN",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("viewing_reassign_no_other_agent");
  });
});

describe("handleAgentInbound — generic free-text", () => {
  it("ignores arbitrary free text", async () => {
    const r = await handleAgentInbound({
      ...BASE_ARGS,
      db: fakeDb({}),
      body: "Hi just checking in",
      buttonPayload: null,
      repliedToMessageSid: null,
    });
    expect(r.outcome).toBe("ignored_free_text");
  });
});
