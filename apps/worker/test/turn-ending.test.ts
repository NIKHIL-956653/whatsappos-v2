import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import {
  TEXT_FIRST_TOOLS,
  TURN_ENDING_TOOLS,
  isFinalized,
  shouldHoldConfirmViewing,
  textBeforeTurnEndingTool,
  withTextAlreadySent,
} from "../src/agent/turn-ending";

type Block = Anthropic.Messages.ContentBlock;

const text = (t: string): Block => ({ type: "text", text: t, citations: null }) as Block;
const tool = (name: string, input: Record<string, unknown> = {}): Block =>
  ({ type: "tool_use", id: `toolu_${name}`, name, input }) as Block;

describe("textBeforeTurnEndingTool", () => {
  it("returns the answer the model wrote next to a picker (the Phase 2 price-probe bug)", () => {
    // Verbatim shape of the recorded response the pilot discarded.
    const content = [
      text("*Marina Gate 2* — AED 2,700,000 | 1,410 sqft | 2 bed, 3 bath"),
      tool("confirm_viewing", { listing_name: "Marina Gate 2" }),
    ];
    expect(textBeforeTurnEndingTool(content)).toBe(
      "*Marina Gate 2* — AED 2,700,000 | 1,410 sqft | 2 bed, 3 bath",
    );
  });

  it("covers every picker, not just confirm_viewing", () => {
    for (const name of TURN_ENDING_TOOLS) {
      expect(textBeforeTurnEndingTool([text("Here you go."), tool(name)]), name).toBe(
        "Here you go.",
      );
    }
  });

  it("send_brochures no longer ends the turn, but its intro text still goes first", () => {
    // The off-plan Step 7 bug: _finalized after brochures made the prompt's
    // "then call ask_eoi_interest" unreachable. The loop now continues —
    // send_brochures is text-first, not turn-ending.
    expect(TURN_ENDING_TOOLS.has("send_brochures")).toBe(false);
    expect(TEXT_FIRST_TOOLS.has("send_brochures")).toBe(true);
    for (const name of TURN_ENDING_TOOLS) expect(TEXT_FIRST_TOOLS.has(name), name).toBe(true);
    expect(
      textBeforeTurnEndingTool([text("Sending the brochures 👇"), tool("send_brochures")]),
    ).toBe("Sending the brochures 👇");
  });

  it("leaves text next to an ordinary tool alone — the loop continues and writes the reply", () => {
    expect(
      textBeforeTurnEndingTool([text("Let me check."), tool("get_matching_listings")]),
    ).toBeNull();
    expect(textBeforeTurnEndingTool([text("Noted."), tool("mark_qualified")])).toBeNull();
  });

  it("returns null when a picker is called with nothing to say", () => {
    expect(textBeforeTurnEndingTool([tool("ask_bedrooms")])).toBeNull();
    expect(textBeforeTurnEndingTool([text("   \n "), tool("ask_bedrooms")])).toBeNull();
  });

  it("joins several text blocks in order, whatever the tool order", () => {
    expect(
      textBeforeTurnEndingTool([
        text("Marina Gate 2 is AED 2,700,000."),
        tool("mark_qualified"),
        text("It's 1,410 sqft."),
        tool("confirm_viewing"),
      ]),
    ).toBe("Marina Gate 2 is AED 2,700,000.\n\nIt's 1,410 sqft.");
  });
});

describe("isFinalized / withTextAlreadySent", () => {
  it("recognises a finalized result only by the explicit flag", () => {
    expect(isFinalized({ _finalized: true, _messageId: "m1" })).toBe(true);
    expect(isFinalized({ error: "interactive_disabled" })).toBe(false);
    expect(isFinalized(null)).toBe(false);
    expect(isFinalized("done")).toBe(false);
  });

  it("marks a tool that could not send, without touching other shapes", () => {
    expect(withTextAlreadySent({ error: "interactive_disabled" })).toEqual({
      error: "interactive_disabled",
      text_already_sent: true,
    });
    expect(withTextAlreadySent(null)).toBeNull();
    expect(withTextAlreadySent([1, 2])).toEqual([1, 2]);
  });
});

describe("TURN_ENDING_TOOLS stays in step with the handlers", () => {
  // Any handler that sends a picker or returns { _finalized: true } ends the
  // turn. If one is missing from the list, text written next to it is
  // dropped again — the exact bug this list exists to prevent.
  it("lists every handler that can end the turn, and nothing else", () => {
    const source = readFileSync(join(__dirname, "..", "src", "agent", "tool-handlers.ts"), "utf8");
    const code = source
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    const blocks = code.split(/\n(?= {2}[a-z_]+: async \()/);
    const found = new Set<string>();
    for (const raw of blocks) {
      const name = /^ {2}([a-z_]+): async \(/.exec(raw)?.[1];
      if (!name) continue;
      // A handler ends at the first top-level line (helper functions such as
      // sendPickerTemplate itself are declared between handler entries).
      const lines = raw.split("\n");
      const end = lines.findIndex((line, i) => i > 0 && /^\S/.test(line));
      const block = (end < 0 ? lines : lines.slice(0, end)).join("\n");
      // staticPicker(...) is the localized-copy wrapper around
      // sendPickerTemplate — calling it ends the turn the same way.
      if (/_finalized: true|sendPickerTemplate\(ctx|staticPicker\(/.test(block)) found.add(name);
    }
    expect([...found].sort()).toEqual([...TURN_ENDING_TOOLS].sort());
  });
});

describe("shouldHoldConfirmViewing", () => {
  const base = {
    toolName: "confirm_viewing",
    hasLeadText: false,
    toolsCalledThisTurn: ["get_matching_listings"],
    alreadyFired: false,
  };

  it("holds the buttons when a search ran this turn and no text goes with them", () => {
    expect(shouldHoldConfirmViewing(base)).toBe(true);
  });

  it("holds after semantic search and listing details too", () => {
    expect(
      shouldHoldConfirmViewing({ ...base, toolsCalledThisTurn: ["search_listings_semantic"] }),
    ).toBe(true);
    expect(
      shouldHoldConfirmViewing({ ...base, toolsCalledThisTurn: ["get_listing_details"] }),
    ).toBe(true);
  });

  it("lets the buttons through when text goes with them", () => {
    expect(shouldHoldConfirmViewing({ ...base, hasLeadText: true })).toBe(false);
  });

  it("lets them through when nothing was looked up this turn (lead already saw the listing)", () => {
    expect(shouldHoldConfirmViewing({ ...base, toolsCalledThisTurn: [] })).toBe(false);
    expect(shouldHoldConfirmViewing({ ...base, toolsCalledThisTurn: ["mark_qualified"] })).toBe(
      false,
    );
  });

  it("fires at most once per turn, so a stubborn model cannot loop", () => {
    expect(shouldHoldConfirmViewing({ ...base, alreadyFired: true })).toBe(false);
  });

  it("never touches other pickers", () => {
    expect(shouldHoldConfirmViewing({ ...base, toolName: "ask_viewing_date" })).toBe(false);
  });
});
