import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { JsonStore } from "./store";
import type { Session, User } from "./types";

export const SESSION_COOKIE = "checkout_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Login throttling: at most 5 failed attempts per email per 10 minutes. */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_MS = 10 * 60 * 1000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  return `${salt.toString("hex")}:${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(":");
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type RegisterResult =
  | { ok: true; user: User }
  | { ok: false; error: "EMAIL_TAKEN" | "WEAK_PASSWORD" | "INVALID_EMAIL" };

export function registerUser(store: JsonStore, email: string, password: string, now = new Date()): RegisterResult {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return { ok: false, error: "INVALID_EMAIL" };
  if (password.length < 8) return { ok: false, error: "WEAK_PASSWORD" };
  return store.update((data) => {
    if (data.users.some((u) => u.email === normalized)) return { ok: false, error: "EMAIL_TAKEN" } as const;
    const user: User = {
      id: `usr_${randomBytes(8).toString("hex")}`,
      email: normalized,
      passwordHash: hashPassword(password),
      createdAt: now.toISOString(),
    };
    data.users.push(user);
    return { ok: true, user } as const;
  });
}

export class LoginRateLimiter {
  private failures = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  isBlocked(email: string): boolean {
    return this.recent(email).length >= LOGIN_MAX_FAILURES;
  }

  recordFailure(email: string): void {
    const list = this.recent(email);
    list.push(this.now());
    this.failures.set(email, list);
  }

  recordSuccess(email: string): void {
    this.failures.delete(email);
  }

  private recent(email: string): number[] {
    const cutoff = this.now() - LOGIN_WINDOW_MS;
    return (this.failures.get(email) ?? []).filter((t) => t > cutoff);
  }
}

export type LoginResult =
  | { ok: true; session: Session }
  | { ok: false; error: "INVALID_CREDENTIALS" | "RATE_LIMITED" };

export function loginUser(
  store: JsonStore,
  limiter: LoginRateLimiter,
  email: string,
  password: string,
  now = new Date(),
): LoginResult {
  const normalized = email.trim().toLowerCase();
  if (limiter.isBlocked(normalized)) return { ok: false, error: "RATE_LIMITED" };
  const user = store.read().users.find((u) => u.email === normalized);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    limiter.recordFailure(normalized);
    return { ok: false, error: "INVALID_CREDENTIALS" };
  }
  limiter.recordSuccess(normalized);
  const session: Session = {
    token: randomBytes(32).toString("hex"),
    userId: user.id,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
  };
  store.update((data) => {
    data.sessions.push(session);
  });
  return { ok: true, session };
}

export function userForSession(store: JsonStore, token: string | undefined, now = new Date()): User | null {
  if (!token) return null;
  const session = store.read().sessions.find((s) => s.token === token);
  if (!session || new Date(session.expiresAt).getTime() <= now.getTime()) return null;
  return store.read().users.find((u) => u.id === session.userId) ?? null;
}

export function logoutUser(store: JsonStore, token: string | undefined): void {
  if (!token) return;
  store.update((data) => {
    data.sessions = data.sessions.filter((s) => s.token !== token);
  });
}

/** Cookie header value for a session; httpOnly so client JS cannot read it. */
export function sessionCookie(session: Session): string {
  const maxAge = Math.max(0, Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000));
  return `${SESSION_COOKIE}=${session.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}
