import { describe, expect, it } from "vitest";
import {
  type BusinessHoursConfig,
  isWithinBusinessHours,
  nextBusinessSlots,
} from "../src/lib/business-hours";

const dubai: BusinessHoursConfig = {
  startHHMM: "10:00",
  endHHMM: "20:00",
  daysOfWeek: [0, 1, 2, 3, 4, 6], // Sun-Thu, Sat (Friday is closed in Dubai)
  timezone: "Asia/Dubai",
};

describe("isWithinBusinessHours", () => {
  it("accepts a Tuesday at 14:00 Dubai", () => {
    // 2026-05-12T10:00:00Z is 2026-05-12T14:00 in Asia/Dubai (UTC+4)
    const d = new Date("2026-05-12T10:00:00Z");
    expect(isWithinBusinessHours(d, dubai)).toBe(true);
  });

  it("rejects a Tuesday at 22:00 Dubai (after close)", () => {
    // 2026-05-12T18:00:00Z is 22:00 in Dubai
    const d = new Date("2026-05-12T18:00:00Z");
    expect(isWithinBusinessHours(d, dubai)).toBe(false);
  });

  it("rejects a Tuesday at 06:00 Dubai (before open)", () => {
    // 2026-05-12T02:00:00Z is 06:00 in Dubai
    const d = new Date("2026-05-12T02:00:00Z");
    expect(isWithinBusinessHours(d, dubai)).toBe(false);
  });

  it("rejects a Friday (closed day in Dubai)", () => {
    // 2026-05-15 is a Friday; 2026-05-15T10:00:00Z = 14:00 Dubai
    const d = new Date("2026-05-15T10:00:00Z");
    expect(isWithinBusinessHours(d, dubai)).toBe(false);
  });
});

describe("nextBusinessSlots", () => {
  it("returns slots inside business hours skipping Fridays", () => {
    // Friday 2026-05-15T10:00:00Z (14:00 Dubai) — outside the days-of-week
    const slots = nextBusinessSlots(new Date("2026-05-15T10:00:00Z"), dubai, 3);
    expect(slots).toHaveLength(3);
    for (const iso of slots) {
      expect(isWithinBusinessHours(new Date(iso), dubai)).toBe(true);
    }
  });

  it("returns slots in chronological order", () => {
    const slots = nextBusinessSlots(new Date("2026-05-12T18:30:00Z"), dubai, 3);
    expect(slots).toHaveLength(3);
    for (let i = 1; i < slots.length; i++) {
      expect(new Date(slots[i] as string).getTime()).toBeGreaterThan(
        new Date(slots[i - 1] as string).getTime(),
      );
    }
  });

  it("rounds the start cursor to the next 30-minute boundary", () => {
    // Start at xx:23 — next slot must be xx:30 (or later if outside hours)
    const start = new Date("2026-05-12T10:23:00Z");
    const slots = nextBusinessSlots(start, dubai, 1);
    const first = new Date(slots[0] as string);
    expect(first.getUTCMinutes() % 30).toBe(0);
  });
});
