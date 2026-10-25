import type { AgentContext } from "@whatsappos/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent/gate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agent/gate")>()),
  runGate: vi.fn(),
}));

import { GATE_DEFAULT, runGate } from "../src/agent/gate";
import { runPreChecks } from "../src/agent/pre-checks";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

/**
 * Minimal drizzle-shaped stub: selects answer from a queue (lead row, then
 * brokerage row), updates record which table got written. Only the chains
 * runPreChecks actually walks are implemented.
 */
function fakeDb(selectRows: unknown[][]) {
  const updates: unknown[] = [];
  const selects = [...selectRows];
  return {
    updates,
    db: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => selects.shift() ?? [] }),
        }),
      }),
      update: (table: unknown) => ({
        set: (values: unknown) => ({
          where: async () => {
            updates.push({ table, values });
          },
        }),
      }),
    } as never,
  };
}

function ctx(): AgentContext {
  return {
    conversationId: "c1",
    brokerageId: "b1",
    leadId: "l1",
    language: "ar",
    currentStep: "matching",
    currentHandler: "ai",
    consentChoice: "ai",
    recentMessages: [],
    leadSummary: {} as never,
    listingsSnapshot: [],
    brokerageInfo: {} as never,
  } as never;
}

describe("pre-checks — semantic opt-out net (step 3b)", () => {
  beforeEach(() => vi.mocked(runGate).mockReset());

  it("gate opt_out=true marks the lead opted out and acks, exactly like a regex STOP", async () => {
    vi.mocked(runGate).mockResolvedValue({
      ...GATE_DEFAULT,
      opt_out: true,
      rationale: "Lead asks to stop being messaged.",
      source: "model",
    });
    const { db, updates } = fakeDb([[{ optedOut: false }], [{ aiPaused: false }]]);
    // A phrasing the deterministic regex does NOT match — the eval incident class.
    const out = await runPreChecks({
      ctx: ctx(),
      inboundBody: "خلاص ما عاد ابغي اسمع منكم نهائياً",
      db,
      log,
    });
    expect(out).toEqual({
      shortCircuit: true,
      reason: "stop",
      replyTemplateKey: "opt_out_ack",
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ values: { optedOut: true } });
  });

  it("gate opt_out=false changes nothing — the chain continues", async () => {
    vi.mocked(runGate).mockResolvedValue({ ...GATE_DEFAULT, source: "model" });
    const { db, updates } = fakeDb([[{ optedOut: false }], [{ aiPaused: false }]]);
    const out = await runPreChecks({
      ctx: ctx(),
      inboundBody: "ابغى شقة غرفتين في المارينا",
      db,
      log,
    });
    expect(out).toEqual({ shortCircuit: false });
    expect(updates).toHaveLength(0);
  });

  it("a trusted interactive tap bypasses the gate and can never opt out semantically", async () => {
    const { db, updates } = fakeDb([[{ optedOut: false }], [{ aiPaused: false }]]);
    const out = await runPreChecks({
      ctx: ctx(),
      inboundBody: "Rent a place",
      interactive: { buttonPayload: "rent", listId: null },
      db,
      log,
    });
    expect(runGate).not.toHaveBeenCalled();
    expect(out).toEqual({ shortCircuit: false });
    expect(updates).toHaveLength(0);
  });
});
