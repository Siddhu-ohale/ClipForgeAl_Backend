import { describe, it, expect, beforeEach, afterAll } from "vitest";
import {
  checkLoginRateLimit,
  clearFailedLogins,
  recordFailedLogin,
  resetLoginRateLimiter,
  signSessionToken,
  verifyAdminPassword,
  verifySessionToken,
} from "@/lib/auth";

const origSecret = process.env.APP_SECRET;
const origPassword = process.env.ADMIN_PASSWORD;

describe("Phase 2: auth utilities", () => {
  beforeEach(() => {
    process.env.APP_SECRET = "test-secret-key-at-least-32-chars-long";
    process.env.ADMIN_PASSWORD = "correct-horse-battery";
    resetLoginRateLimiter();
  });

  afterAll(() => {
    process.env.APP_SECRET = origSecret;
    process.env.ADMIN_PASSWORD = origPassword;
  });

  it("signs and verifies JWT session tokens", async () => {
    const token = await signSessionToken();
    expect(await verifySessionToken(token)).toBe(true);
    expect(await verifySessionToken(token + "tamper")).toBe(false);
    expect(await verifySessionToken(undefined)).toBe(false);
  });

  it("verifies admin password safely", () => {
    expect(verifyAdminPassword("correct-horse-battery")).toBe(true);
    expect(verifyAdminPassword("wrong-password")).toBe(false);
    expect(verifyAdminPassword("")).toBe(false);
  });

  it("rate limits after 10 failed attempts and resets on clear", () => {
    const ip = "127.0.0.1";
    for (let i = 0; i < 10; i++) {
      expect(checkLoginRateLimit(ip).allowed).toBe(true);
      recordFailedLogin(ip);
    }
    const blocked = checkLoginRateLimit(ip);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    clearFailedLogins(ip);
    expect(checkLoginRateLimit(ip).allowed).toBe(true);
  });
});
