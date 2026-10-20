import { describe, expect, it } from "vitest";
import { parseInboundSlug } from "../src/routes/portal-inbound";

const DOMAIN = "in.autometa-ai.com";

describe("parseInboundSlug", () => {
  it("extracts a valid slug from leads-<slug>@domain", () => {
    expect(parseInboundSlug("leads-dubai-sky-realty@in.autometa-ai.com", DOMAIN)).toBe(
      "dubai-sky-realty",
    );
  });

  it("is case-insensitive on the domain part", () => {
    expect(parseInboundSlug("leads-dubaisky@IN.AUTOMETA-AI.COM", DOMAIN)).toBe("dubaisky");
  });

  it("rejects a different domain (no random forward acceptance)", () => {
    expect(parseInboundSlug("leads-dubaisky@evil.com", DOMAIN)).toBeNull();
  });

  it("rejects addresses without the leads- prefix", () => {
    expect(parseInboundSlug("contact-dubaisky@in.autometa-ai.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("dubaisky@in.autometa-ai.com", DOMAIN)).toBeNull();
  });

  it("rejects slugs with disallowed characters", () => {
    expect(parseInboundSlug("leads-DUBAI_SKY@in.autometa-ai.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-dubai.sky@in.autometa-ai.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-dubai/sky@in.autometa-ai.com", DOMAIN)).toBeNull();
  });

  it("rejects slugs that start or end with a hyphen", () => {
    expect(parseInboundSlug("leads--bad@in.autometa-ai.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-bad-@in.autometa-ai.com", DOMAIN)).toBeNull();
  });

  it("rejects empty inputs", () => {
    expect(parseInboundSlug(null, DOMAIN)).toBeNull();
    expect(parseInboundSlug("", DOMAIN)).toBeNull();
    expect(parseInboundSlug("no-at-sign", DOMAIN)).toBeNull();
  });

  it("rejects too-short slugs (the regex floor is 3 chars)", () => {
    expect(parseInboundSlug("leads-ab@in.autometa-ai.com", DOMAIN)).toBeNull();
  });

  it("accepts the minimum length slug (3 chars)", () => {
    expect(parseInboundSlug("leads-abc@in.autometa-ai.com", DOMAIN)).toBe("abc");
  });
});
