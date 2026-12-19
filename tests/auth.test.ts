import { describe, expect, it } from "vitest";
import {
  hashPassword,
  normalizeEmail,
  tokenStatus,
  validateEmail,
  validatePassword,
  verifyPassword,
} from "../src/auth";
import { HttpError } from "../src/http";

describe("password hashing", () => {
  it("verifies the correct password and rejects wrong ones", async () => {
    const hash = await hashPassword("correct-horse-battery");
    expect(hash.startsWith("pbkdf2-sha256$210000$")).toBe(true);
    expect(await verifyPassword("correct-horse-battery", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
  });

  it("rejects malformed stored hashes without throwing", async () => {
    expect(await verifyPassword("anything", "not-a-hash")).toBe(false);
    expect(await verifyPassword("anything", "pbkdf2-sha256$1$abc$def")).toBe(
      false,
    );
  });
});

describe("auth validation", () => {
  it("normalizes and validates email addresses", () => {
    expect(validateEmail("  Raygen@Example.COM ")).toBe("raygen@example.com");
    expect(normalizeEmail("A@B.CO")).toBe("a@b.co");
    expect(() => validateEmail("not-an-email")).toThrow(HttpError);
  });

  it("enforces password length limits", () => {
    expect(validatePassword("12345678")).toBe("12345678");
    expect(() => validatePassword("short")).toThrow(HttpError);
    expect(() => validatePassword("x".repeat(257))).toThrow(HttpError);
  });
});

describe("token status", () => {
  const now = 1_000_000;
  it("reports revoked, expired, and active states", () => {
    expect(tokenStatus({ revoked_at: 1, expires_at: null }, now)).toBe(
      "revoked",
    );
    expect(tokenStatus({ revoked_at: null, expires_at: now - 1 }, now)).toBe(
      "expired",
    );
    expect(tokenStatus({ revoked_at: null, expires_at: now + 1 }, now)).toBe(
      "active",
    );
    expect(tokenStatus({ revoked_at: null, expires_at: null }, now)).toBe(
      "active",
    );
  });
});
