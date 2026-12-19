import { describe, expect, it } from "vitest";
import {
  LOGIN_MAX_FAILURES,
  LoginRateLimiter,
  hashPassword,
  loginUser,
  logoutUser,
  registerUser,
  sessionCookie,
  userForSession,
  verifyPassword,
} from "@/lib/auth";
import { JsonStore } from "@/lib/store";

function freshStore() {
  return new JsonStore(null);
}

describe("password hashing", () => {
  it("hashes with a salt and verifies only the right password", () => {
    const hash = hashPassword("correct horse battery");
    expect(hash).not.toContain("correct horse");
    expect(hashPassword("correct horse battery")).not.toBe(hash);
    expect(verifyPassword("correct horse battery", hash)).toBe(true);
    expect(verifyPassword("wrong password", hash)).toBe(false);
    expect(verifyPassword("correct horse battery", "not-a-hash")).toBe(false);
  });
});

describe("register → login → session → logout", () => {
  it("registers, logs in, resolves the session user, and logs out", () => {
    const store = freshStore();
    const limiter = new LoginRateLimiter();
    const registered = registerUser(store, "Ada@Example.com", "password-123");
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;
    expect(registered.user.email).toBe("ada@example.com");

    const login = loginUser(store, limiter, "ada@example.com", "password-123");
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    expect(userForSession(store, login.session.token)?.id).toBe(registered.user.id);
    expect(sessionCookie(login.session)).toContain("HttpOnly");

    logoutUser(store, login.session.token);
    expect(userForSession(store, login.session.token)).toBeNull();
  });

  it("rejects duplicate emails, weak passwords, and malformed emails", () => {
    const store = freshStore();
    expect(registerUser(store, "a@b.co", "password-123").ok).toBe(true);
    expect(registerUser(store, "a@b.co", "password-456")).toEqual({ ok: false, error: "EMAIL_TAKEN" });
    expect(registerUser(store, "c@d.co", "short")).toEqual({ ok: false, error: "WEAK_PASSWORD" });
    expect(registerUser(store, "not-an-email", "password-123")).toEqual({ ok: false, error: "INVALID_EMAIL" });
  });

  it("rejects wrong passwords and unknown users identically", () => {
    const store = freshStore();
    const limiter = new LoginRateLimiter();
    registerUser(store, "a@b.co", "password-123");
    expect(loginUser(store, limiter, "a@b.co", "nope-nope")).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
    expect(loginUser(store, limiter, "ghost@b.co", "password-123")).toEqual({ ok: false, error: "INVALID_CREDENTIALS" });
  });

  it("expires sessions", () => {
    const store = freshStore();
    const limiter = new LoginRateLimiter();
    registerUser(store, "a@b.co", "password-123");
    const login = loginUser(store, limiter, "a@b.co", "password-123", new Date("2026-01-01T00:00:00Z"));
    expect(login.ok).toBe(true);
    if (!login.ok) return;
    expect(userForSession(store, login.session.token, new Date("2026-01-02T00:00:00Z"))).not.toBeNull();
    expect(userForSession(store, login.session.token, new Date("2026-02-01T00:00:00Z"))).toBeNull();
  });
});

describe("login rate limiting", () => {
  it("blocks after the failure budget and unblocks after the window", () => {
    let nowMs = 1_000_000;
    const limiter = new LoginRateLimiter(() => nowMs);
    const store = freshStore();
    registerUser(store, "a@b.co", "password-123");
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) {
      expect(loginUser(store, limiter, "a@b.co", "wrong-pass").ok).toBe(false);
    }
    // Even the correct password is refused while blocked.
    expect(loginUser(store, limiter, "a@b.co", "password-123")).toEqual({ ok: false, error: "RATE_LIMITED" });
    nowMs += 11 * 60 * 1000;
    expect(loginUser(store, limiter, "a@b.co", "password-123").ok).toBe(true);
  });

  it("a successful login clears the failure budget", () => {
    const limiter = new LoginRateLimiter();
    const store = freshStore();
    registerUser(store, "a@b.co", "password-123");
    loginUser(store, limiter, "a@b.co", "wrong-pass");
    loginUser(store, limiter, "a@b.co", "wrong-pass");
    expect(loginUser(store, limiter, "a@b.co", "password-123").ok).toBe(true);
    expect(limiter.isBlocked("a@b.co")).toBe(false);
  });
});
