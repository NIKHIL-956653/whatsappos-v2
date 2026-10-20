import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyTwilioSignature } from "../src/lib/signature";

const AUTH_TOKEN = "test-token-12345";
const URL = "https://example.com/twilio/inbound";

function expectedSig(params: Record<string, string>): string {
  const sortedKeys = Object.keys(params).sort();
  let canonical = URL;
  for (const k of sortedKeys) canonical += k + params[k];
  return createHmac("sha1", AUTH_TOKEN).update(canonical, "utf-8").digest("base64");
}

describe("verifyTwilioSignature", () => {
  const params = {
    AccountSid: "AC123",
    Body: "hello",
    From: "whatsapp:+971500000001",
    MessageSid: "SMabc",
    To: "whatsapp:+14155238886",
  };

  it("accepts a correct signature", () => {
    const sig = expectedSig(params);
    expect(
      verifyTwilioSignature({
        authToken: AUTH_TOKEN,
        signatureHeader: sig,
        url: URL,
        params,
      }),
    ).toBe(true);
  });

  it("rejects a wrong signature", () => {
    expect(
      verifyTwilioSignature({
        authToken: AUTH_TOKEN,
        signatureHeader: "definitely-not-the-signature-blah",
        url: URL,
        params,
      }),
    ).toBe(false);
  });

  it("rejects when one param is altered", () => {
    const sig = expectedSig(params);
    expect(
      verifyTwilioSignature({
        authToken: AUTH_TOKEN,
        signatureHeader: sig,
        url: URL,
        params: { ...params, Body: "tampered" },
      }),
    ).toBe(false);
  });

  it("rejects when the URL is altered (host change after replay)", () => {
    const sig = expectedSig(params);
    expect(
      verifyTwilioSignature({
        authToken: AUTH_TOKEN,
        signatureHeader: sig,
        url: "https://attacker.example.com/twilio/inbound",
        params,
      }),
    ).toBe(false);
  });

  it("rejects when no signature header", () => {
    expect(
      verifyTwilioSignature({
        authToken: AUTH_TOKEN,
        signatureHeader: null,
        url: URL,
        params,
      }),
    ).toBe(false);
  });

  it("rejects when auth token differs", () => {
    const sig = expectedSig(params);
    expect(
      verifyTwilioSignature({
        authToken: "different-token",
        signatureHeader: sig,
        url: URL,
        params,
      }),
    ).toBe(false);
  });
});
