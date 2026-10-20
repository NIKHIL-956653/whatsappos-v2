import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySlackSignature } from "../src/lib/slack";

const SECRET = "slack-signing-secret-test";

function makeSig(body: string, ts: string): string {
  return `v0=${createHmac("sha256", SECRET).update(`v0:${ts}:${body}`, "utf-8").digest("hex")}`;
}

describe("verifySlackSignature", () => {
  const now = 1_777_999_999;
  const body = "payload=%7B%22type%22%3A%22block_actions%22%7D";
  const ts = String(now);

  it("accepts a correct signature within the time window", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: makeSig(body, ts),
        timestampHeader: ts,
        rawBody: body,
        nowSeconds: now,
      }),
    ).toBe(true);
  });

  it("rejects a signature signed with a different secret", () => {
    const sig = `v0=${createHmac("sha256", "other-secret").update(`v0:${ts}:${body}`, "utf-8").digest("hex")}`;
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: sig,
        timestampHeader: ts,
        rawBody: body,
        nowSeconds: now,
      }),
    ).toBe(false);
  });

  it("rejects when the body is tampered after signing", () => {
    const sig = makeSig(body, ts);
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: sig,
        timestampHeader: ts,
        rawBody: `${body}&tampered=1`,
        nowSeconds: now,
      }),
    ).toBe(false);
  });

  it("rejects a stale timestamp (>5 min old)", () => {
    const sig = makeSig(body, ts);
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: sig,
        timestampHeader: ts,
        rawBody: body,
        nowSeconds: now + 60 * 6,
      }),
    ).toBe(false);
  });

  it("rejects when no signature header", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: null,
        timestampHeader: ts,
        rawBody: body,
        nowSeconds: now,
      }),
    ).toBe(false);
  });

  it("rejects when no timestamp header", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: makeSig(body, ts),
        timestampHeader: null,
        rawBody: body,
        nowSeconds: now,
      }),
    ).toBe(false);
  });

  it("rejects when timestamp is not numeric", () => {
    expect(
      verifySlackSignature({
        signingSecret: SECRET,
        signatureHeader: makeSig(body, "not-a-number"),
        timestampHeader: "not-a-number",
        rawBody: body,
        nowSeconds: now,
      }),
    ).toBe(false);
  });
});
