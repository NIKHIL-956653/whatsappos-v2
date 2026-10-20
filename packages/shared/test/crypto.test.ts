import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptSecret, decryptSecretAllowLegacy, encryptSecret, isEncrypted } from "../src/crypto";

const FAKE_KEY = randomBytes(32).toString("base64");

describe("crypto / encryptSecret + decryptSecret", () => {
  let originalKey: string | undefined;

  beforeEach(() => {
    originalKey = process.env.OAUTH_ENCRYPTION_KEY;
    process.env.OAUTH_ENCRYPTION_KEY = FAKE_KEY;
  });

  afterEach(() => {
    if (originalKey === undefined) process.env.OAUTH_ENCRYPTION_KEY = undefined;
    else process.env.OAUTH_ENCRYPTION_KEY = originalKey;
  });

  it("round-trips a plaintext through encrypt + decrypt", () => {
    const plaintext = "1//09abc-fake-google-refresh-token-value";
    const ciphertext = encryptSecret(plaintext);
    expect(ciphertext).toMatch(/^v1:/);
    expect(ciphertext).not.toContain(plaintext);
    expect(decryptSecret(ciphertext)).toBe(plaintext);
  });

  it("produces a different ciphertext each time (non-deterministic IV)", () => {
    const a = encryptSecret("same-token");
    const b = encryptSecret("same-token");
    expect(a).not.toBe(b);
    expect(decryptSecret(a)).toBe("same-token");
    expect(decryptSecret(b)).toBe("same-token");
  });

  it("rejects tampered ciphertext via GCM auth tag", () => {
    const ciphertext = encryptSecret("real-token");
    // Flip a byte in the base64 payload (last char) — auth tag must fail.
    const tampered = `${ciphertext.slice(0, -2)}${ciphertext.slice(-2) === "AA" ? "BB" : "AA"}`;
    expect(() => decryptSecret(tampered)).toThrow();
  });

  it("rejects a token without the v1: prefix (strict mode)", () => {
    expect(() => decryptSecret("plain-old-token")).toThrow(/v1:/);
  });

  it("decryptSecretAllowLegacy returns legacy plaintext untouched", () => {
    const result = decryptSecretAllowLegacy("plain-old-token");
    expect(result).toEqual({ value: "plain-old-token", wasLegacy: true });
  });

  it("decryptSecretAllowLegacy decrypts modern ciphertext as wasLegacy=false", () => {
    const ciphertext = encryptSecret("token-2");
    const result = decryptSecretAllowLegacy(ciphertext);
    expect(result).toEqual({ value: "token-2", wasLegacy: false });
  });

  it("isEncrypted detects the v1 prefix", () => {
    expect(isEncrypted(encryptSecret("x"))).toBe(true);
    expect(isEncrypted("plain")).toBe(false);
    expect(isEncrypted(null)).toBe(false);
    expect(isEncrypted(undefined)).toBe(false);
  });

  it("rejects when key env var is missing", () => {
    process.env.OAUTH_ENCRYPTION_KEY = undefined;
    expect(() => encryptSecret("x")).toThrow(/OAUTH_ENCRYPTION_KEY/);
  });

  it("rejects when key is wrong length", () => {
    process.env.OAUTH_ENCRYPTION_KEY = Buffer.from("too-short").toString("base64");
    expect(() => encryptSecret("x")).toThrow(/32 bytes/);
  });
});
