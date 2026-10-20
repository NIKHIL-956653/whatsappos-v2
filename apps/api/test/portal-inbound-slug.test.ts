import { describe, expect, it } from "vitest";
import { parseInboundSlug } from "../src/routes/portal-inbound";

const DOMAIN = "in.example.com";

describe("parseInboundSlug", () => {
  it("extracts a valid slug from leads-<slug>@domain", () => {
    expect(parseInboundSlug("leads-dubai-sky-realty@in.example.com", DOMAIN)).toBe(
      "dubai-sky-realty",
    );
  });

  it("is case-insensitive on the domain part", () => {
    expect(parseInboundSlug("leads-dubaisky@IN.EXAMPLE.COM", DOMAIN)).toBe("dubaisky");
  });

  it("rejects a different domain (no random forward acceptance)", () => {
    expect(parseInboundSlug("leads-dubaisky@evil.com", DOMAIN)).toBeNull();
  });

  it("rejects addresses without the leads- prefix", () => {
    expect(parseInboundSlug("contact-dubaisky@in.example.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("dubaisky@in.example.com", DOMAIN)).toBeNull();
  });

  it("rejects slugs with disallowed characters", () => {
    expect(parseInboundSlug("leads-DUBAI_SKY@in.example.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-dubai.sky@in.example.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-dubai/sky@in.example.com", DOMAIN)).toBeNull();
  });

  it("rejects slugs that start or end with a hyphen", () => {
    expect(parseInboundSlug("leads--bad@in.example.com", DOMAIN)).toBeNull();
    expect(parseInboundSlug("leads-bad-@in.example.com", DOMAIN)).toBeNull();
  });

  it("rejects empty inputs", () => {
    expect(parseInboundSlug(null, DOMAIN)).toBeNull();
    expect(parseInboundSlug("", DOMAIN)).toBeNull();
    expect(parseInboundSlug("no-at-sign", DOMAIN)).toBeNull();
  });

  it("rejects too-short slugs (the regex floor is 3 chars)", () => {
    expect(parseInboundSlug("leads-ab@in.example.com", DOMAIN)).toBeNull();
  });

  it("accepts the minimum length slug (3 chars)", () => {
    expect(parseInboundSlug("leads-abc@in.example.com", DOMAIN)).toBe("abc");
  });
});
