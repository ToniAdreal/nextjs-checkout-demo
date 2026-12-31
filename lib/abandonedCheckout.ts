import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CartItem, Product } from "./types";

/**
 * Abandoned-checkout recovery: capture a checkout session snapshot, detect
 * abandonment by idleness, schedule a capped reminder ladder with escalating
 * incentives, and restore the cart through a signed, expiring recovery link.
 *
 * Rules (pinned so the funnel numbers reconcile):
 * - Money is integer cents; the snapshot subtotal is recomputed from the
 *   lines at capture time, never trusted from the caller.
 * - A session is abandoned only after `idleMinutes` without activity, and a
 *   reminder is due only when its ladder step time has passed, the cart
 *   clears the minimum subtotal, the shopper left an email, and no
 *   suppression applies (opt-out, already purchased, per-email cooldown,
 *   quiet hours). Every non-send carries a named reason.
 * - Reminder dispatch is idempotent: the key is `sessionId:step:N`, the
 *   ladder advances on send, and re-running a sweep at the same instant
 *   sends nothing twice.
 * - Recovery links are HMAC-signed and expire; redeeming one restores the
 *   cart against the *current* catalog (discontinued and out-of-stock lines
 *   drop, quantities cap at stock, price moves are flagged, never silently
 *   repriced) and merges with whatever is already in the cart.
 * - Conversion attribution is windowed: an order counts as recovered only
 *   when it lands within `attributionWindowHours` of the last recovery
 *   touch (link redemption, reminder click, or reminder send).
 *
 * Honest boundary: this module decides and records; it does not send email
 * or persist anything. A scheduler would call `sweepSessions`, hand the due
 * reminders to a mailer, and store the returned sessions.
 */

export type CheckoutStage = "cart" | "checkout" | "payment";

export type AbandonedStatus =
  | "active"
  | "abandoned"
  | "recovered"
  | "converted"
  | "expired"
  | "suppressed";

export interface AbandonedLine {
  productId: string;
  quantity: number;
  /** Unit price when the session was captured, integer cents. */
  priceAtCaptureCents: number;
}

export interface ReminderRecord {
  /** Ladder index, 0-based. */
  step: number;
  sentAt: string;
  /** Deterministic dispatch key: replaying a sweep never double-sends. */
  idempotencyKey: string;
  /** Incentive offered with this reminder, basis points off the subtotal. */
  incentiveBps: number;
  clickedAt: string | null;
}

export interface CheckoutSessionSnapshot {
  id: string;
  /** Normalized (trimmed, lowercased) contact email, or null for guests. */
  email: string | null;
  stage: CheckoutStage;
  lines: AbandonedLine[];
  /** Recomputed from lines at capture; integer cents. */
  subtotalCents: number;
  createdAt: string;
  lastActivityAt: string;
  status: AbandonedStatus;
  reminders: ReminderRecord[];
  /** First instant the sweep classified the session abandoned, if ever. */
  abandonedAt: string | null;
  recoveredAt: string | null;
  /** SHA-256 of the redeemed recovery token; enables idempotent replay. */
  recoveryTokenHash: string | null;
  convertedOrderId: string | null;
  convertedAt: string | null;
  convertedRevenueCents: number | null;
  /** True when the conversion fell inside the attribution window. */
  attributed: boolean;
  /** Ladder step credited with the conversion, when attributed. */
  attributedStep: number | null;
  suppressedReason: string | null;
}

export interface ReminderStep {
  /** Minutes after last activity when this step becomes due. */
  afterMinutes: number;
  incentiveBps: number;
}

export interface RecoveryPolicy {
  idleMinutes: number;
  minSubtotalCents: number;
  steps: ReminderStep[];
  /** Hard cap on reminders per session, regardless of ladder length. */
  maxReminders: number;
  /** Hard cap on any step's incentive, basis points. */
  maxIncentiveBps: number;
  /** Minimum minutes between any two reminders to the same email. */
  cooldownMinutes: number;
  /** Sessions older than this (from creation) expire unsent. */
  sessionTtlDays: number;
  attributionWindowHours: number;
  /** UTC quiet window [startHourUtc, endHourUtc); wraps midnight. Null disables. */
  quietHours: { startHourUtc: number; endHourUtc: number } | null;
}

export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
  idleMinutes: 30,
  minSubtotalCents: 1000,
  steps: [
    { afterMinutes: 60, incentiveBps: 0 },
    { afterMinutes: 24 * 60, incentiveBps: 500 },
    { afterMinutes: 72 * 60, incentiveBps: 1000 },
  ],
  maxReminders: 3,
  maxIncentiveBps: 1000,
  cooldownMinutes: 12 * 60,
  sessionTtlDays: 14,
  attributionWindowHours: 72,
  quietHours: null,
};

export type RecoveryError =
  | "INVALID_SESSION"
  | "INVALID_EMAIL"
  | "EMPTY_CART"
  | "INVALID_LINE"
  | "PRICE_CONFLICT"
  | "INVALID_TRANSITION"
  | "NO_EMAIL"
  | "TOKEN_MALFORMED"
  | "TOKEN_BAD_SIGNATURE"
  | "TOKEN_EXPIRED"
  | "TOKEN_SESSION_MISMATCH"
  | "ALREADY_RECOVERED"
  | "ALREADY_CONVERTED"
  | "UNKNOWN_REMINDER"
  | "INVALID_ORDER";

export type RecoveryResult<T> = { ok: true; value: T } | { ok: false; error: RecoveryError };

const MINUTE_MS = 60_000;

function fail<T>(error: RecoveryError): RecoveryResult<T> {
  return { ok: false, error };
}

export function normalizeEmail(email: string | null | undefined): string | null {
  if (typeof email !== "string") return null;
  const normalized = email.trim().toLowerCase();
  return normalized ? normalized : null;
}

function isPlausibleEmail(email: string): boolean {
  // Deliberately shallow: one @, non-empty local part, dotted domain. Real
  // deliverability is the mailer's problem; this only rejects obvious junk.
  const parts = email.split("@");
  return parts.length === 2 && parts[0].length > 0 && parts[1].includes(".") && !/\s/.test(email);
}

function clone(session: CheckoutSessionSnapshot): CheckoutSessionSnapshot {
  return {
    ...session,
    lines: session.lines.map((l) => ({ ...l })),
    reminders: session.reminders.map((r) => ({ ...r })),
  };
}

/** Stable signature of a cart's contents, for duplicate-session detection. */
export function cartSignature(lines: AbandonedLine[]): string {
  return [...lines]
    .sort((a, b) => a.productId.localeCompare(b.productId))
    .map((l) => `${l.productId}:${l.quantity}`)
    .join("|");
}

export interface CaptureInput {
  id: string;
  email?: string | null;
  stage: CheckoutStage;
  lines: AbandonedLine[];
}

/**
 * Capture (or refresh) a checkout session snapshot. Duplicate product lines
 * merge by quantity; the same product at two prices is a caller bug and is
 * refused rather than averaged.
 */
export function captureCheckoutSession(
  input: CaptureInput,
  now: Date,
): RecoveryResult<CheckoutSessionSnapshot> {
  if (!input || typeof input.id !== "string" || !input.id.trim()) return fail("INVALID_SESSION");
  if (input.stage !== "cart" && input.stage !== "checkout" && input.stage !== "payment") {
    return fail("INVALID_SESSION");
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) return fail("EMPTY_CART");
  const email = normalizeEmail(input.email);
  if (email !== null && !isPlausibleEmail(email)) return fail("INVALID_EMAIL");

  const merged = new Map<string, AbandonedLine>();
  for (const line of input.lines) {
    if (
      !line ||
      typeof line.productId !== "string" ||
      !line.productId.trim() ||
      !Number.isInteger(line.quantity) ||
      line.quantity <= 0 ||
      !Number.isInteger(line.priceAtCaptureCents) ||
      line.priceAtCaptureCents < 0
    ) {
      return fail("INVALID_LINE");
    }
    const existing = merged.get(line.productId);
    if (existing) {
      if (existing.priceAtCaptureCents !== line.priceAtCaptureCents) return fail("PRICE_CONFLICT");
      existing.quantity += line.quantity;
    } else {
      merged.set(line.productId, { ...line });
    }
  }
  const lines = [...merged.values()];
  const at = now.toISOString();
  return {
    ok: true,
    value: {
      id: input.id.trim(),
      email,
      stage: input.stage,
      lines,
      subtotalCents: lines.reduce((sum, l) => sum + l.quantity * l.priceAtCaptureCents, 0),
      createdAt: at,
      lastActivityAt: at,
      status: "active",
      reminders: [],
      abandonedAt: null,
      recoveredAt: null,
      recoveryTokenHash: null,
      convertedOrderId: null,
      convertedAt: null,
      convertedRevenueCents: null,
      attributed: false,
      attributedStep: null,
      suppressedReason: null,
    },
  };
}

/**
 * Find a live session for the same email and identical cart, so a shopper
 * who restarts checkout does not get two reminder ladders for one cart.
 */
export function findDuplicateSession(
  sessions: CheckoutSessionSnapshot[],
  email: string | null,
  lines: AbandonedLine[],
): CheckoutSessionSnapshot | null {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const signature = cartSignature(lines);
  return (
    sessions.find(
      (s) =>
        s.email === normalized &&
        (s.status === "active" || s.status === "abandoned") &&
        cartSignature(s.lines) === signature,
    ) ?? null
  );
}

/** Record shopper activity; an abandoned session that returns is active again. */
export function touchCheckoutSession(
  session: CheckoutSessionSnapshot,
  now: Date,
  stage?: CheckoutStage,
): RecoveryResult<CheckoutSessionSnapshot> {
  if (session.status === "converted" || session.status === "expired" || session.status === "suppressed") {
    return fail("INVALID_TRANSITION");
  }
  const next = clone(session);
  next.lastActivityAt = now.toISOString();
  if (stage) next.stage = stage;
  if (next.status === "abandoned") next.status = "active";
  return { ok: true, value: next };
}

export type SkipReason =
  | "STILL_ACTIVE"
  | "NO_EMAIL"
  | "BELOW_MINIMUM"
  | "OPTED_OUT"
  | "ALREADY_PURCHASED"
  | "NOT_DUE"
  | "QUIET_HOURS"
  | "COOLDOWN"
  | "LADDER_EXHAUSTED"
  | "RECOVERED"
  | "TERMINAL";

export interface SweepDecision {
  sessionId: string;
  action: "send" | "skip" | "expire" | "suppress";
  reason: SkipReason | "DUE" | "SESSION_TTL";
  step: number | null;
  incentiveBps: number | null;
  idempotencyKey: string | null;
  /** When a skipped session should be reconsidered, if time-based. */
  nextDueAt: string | null;
}

export interface SweepResult {
  sessions: CheckoutSessionSnapshot[];
  decisions: SweepDecision[];
  dueReminders: SweepDecision[];
}

function inQuietHours(policy: RecoveryPolicy, now: Date): boolean {
  if (!policy.quietHours) return false;
  const { startHourUtc, endHourUtc } = policy.quietHours;
  if (startHourUtc === endHourUtc) return false;
  const hour = now.getUTCHours();
  return startHourUtc < endHourUtc
    ? hour >= startHourUtc && hour < endHourUtc
    : hour >= startHourUtc || hour < endHourUtc;
}

function quietHoursEnd(policy: RecoveryPolicy, now: Date): Date {
  const end = new Date(now);
  end.setUTCMinutes(0, 0, 0);
  end.setUTCHours(policy.quietHours!.endHourUtc);
  if (end.getTime() <= now.getTime()) end.setUTCDate(end.getUTCDate() + 1);
  return end;
}

/**
 * One scheduler pass over all sessions: mark abandonment, expire stale
 * sessions, suppress opted-out / already-purchased shoppers, and emit the
 * reminders that are due now. Pure: inputs are not mutated; the returned
 * sessions are the new state to persist.
 */
export function sweepSessions(
  sessions: CheckoutSessionSnapshot[],
  now: Date,
  policy: RecoveryPolicy = DEFAULT_RECOVERY_POLICY,
  suppressions: { optedOutEmails?: string[] } = {},
): SweepResult {
  const optedOut = new Set((suppressions.optedOutEmails ?? []).map((e) => normalizeEmail(e)).filter(Boolean));
  const next = sessions.map(clone);
  const decisions: SweepDecision[] = [];

  // Latest reminder instant per email across every session (cooldown input),
  // updated as this sweep sends so one pass cannot double-mail an inbox.
  const lastSentByEmail = new Map<string, number>();
  for (const s of next) {
    if (!s.email) continue;
    for (const r of s.reminders) {
      const at = Date.parse(r.sentAt);
      if (at > (lastSentByEmail.get(s.email) ?? -Infinity)) lastSentByEmail.set(s.email, at);
    }
  }
  // A conversion after a session went idle means the shopper bought anyway;
  // reminding them about the abandoned cart is noise.
  const convertedAtByEmail = new Map<string, number>();
  for (const s of next) {
    if (s.email && s.status === "converted" && s.convertedAt) {
      const at = Date.parse(s.convertedAt);
      if (at > (convertedAtByEmail.get(s.email) ?? -Infinity)) convertedAtByEmail.set(s.email, at);
    }
  }

  const skip = (s: CheckoutSessionSnapshot, reason: SkipReason, nextDueAt: Date | null = null) =>
    decisions.push({
      sessionId: s.id,
      action: "skip",
      reason,
      step: null,
      incentiveBps: null,
      idempotencyKey: null,
      nextDueAt: nextDueAt ? nextDueAt.toISOString() : null,
    });

  // Oldest idle first: when a cooldown forces a choice, the longest-waiting
  // cart wins the inbox slot.
  const ordered = [...next].sort((a, b) => Date.parse(a.lastActivityAt) - Date.parse(b.lastActivityAt));

  for (const session of ordered) {
    if (session.status === "converted" || session.status === "expired" || session.status === "suppressed") {
      skip(session, "TERMINAL");
      continue;
    }
    // Once the shopper redeems a recovery link they are back in the store;
    // the ladder stops rather than nagging someone already shopping.
    if (session.status === "recovered") {
      skip(session, "RECOVERED");
      continue;
    }
    const createdMs = Date.parse(session.createdAt);
    const lastActivityMs = Date.parse(session.lastActivityAt);
    const idleMs = now.getTime() - lastActivityMs;

    if (now.getTime() - createdMs > policy.sessionTtlDays * 24 * 60 * MINUTE_MS) {
      session.status = "expired";
      decisions.push({
        sessionId: session.id,
        action: "expire",
        reason: "SESSION_TTL",
        step: null,
        incentiveBps: null,
        idempotencyKey: null,
        nextDueAt: null,
      });
      continue;
    }
    if (idleMs < policy.idleMinutes * MINUTE_MS) {
      if (session.status === "abandoned") session.status = "active";
      skip(session, "STILL_ACTIVE", new Date(lastActivityMs + policy.idleMinutes * MINUTE_MS));
      continue;
    }
    if (session.status === "active") session.status = "abandoned";
    if (!session.abandonedAt) session.abandonedAt = now.toISOString();

    if (!session.email) {
      skip(session, "NO_EMAIL");
      continue;
    }
    if (optedOut.has(session.email)) {
      session.status = "suppressed";
      session.suppressedReason = "OPTED_OUT";
      decisions.push({
        sessionId: session.id,
        action: "suppress",
        reason: "OPTED_OUT",
        step: null,
        incentiveBps: null,
        idempotencyKey: null,
        nextDueAt: null,
      });
      continue;
    }
    const purchasedAt = convertedAtByEmail.get(session.email);
    if (purchasedAt !== undefined && purchasedAt > lastActivityMs) {
      session.status = "suppressed";
      session.suppressedReason = "ALREADY_PURCHASED";
      decisions.push({
        sessionId: session.id,
        action: "suppress",
        reason: "ALREADY_PURCHASED",
        step: null,
        incentiveBps: null,
        idempotencyKey: null,
        nextDueAt: null,
      });
      continue;
    }
    if (session.subtotalCents < policy.minSubtotalCents) {
      skip(session, "BELOW_MINIMUM");
      continue;
    }
    const stepIndex = session.reminders.length;
    if (stepIndex >= policy.steps.length || stepIndex >= policy.maxReminders) {
      skip(session, "LADDER_EXHAUSTED");
      continue;
    }
    const step = policy.steps[stepIndex];
    const dueAtMs = lastActivityMs + step.afterMinutes * MINUTE_MS;
    if (now.getTime() < dueAtMs) {
      skip(session, "NOT_DUE", new Date(dueAtMs));
      continue;
    }
    if (inQuietHours(policy, now)) {
      skip(session, "QUIET_HOURS", quietHoursEnd(policy, now));
      continue;
    }
    const lastSent = lastSentByEmail.get(session.email);
    if (lastSent !== undefined && now.getTime() - lastSent < policy.cooldownMinutes * MINUTE_MS) {
      skip(session, "COOLDOWN", new Date(lastSent + policy.cooldownMinutes * MINUTE_MS));
      continue;
    }

    const incentiveBps = Math.min(step.incentiveBps, policy.maxIncentiveBps);
    const idempotencyKey = `${session.id}:step:${stepIndex}`;
    session.reminders.push({
      step: stepIndex,
      sentAt: now.toISOString(),
      idempotencyKey,
      incentiveBps,
      clickedAt: null,
    });
    lastSentByEmail.set(session.email, now.getTime());
    decisions.push({
      sessionId: session.id,
      action: "send",
      reason: "DUE",
      step: stepIndex,
      incentiveBps,
      idempotencyKey,
      nextDueAt: null,
    });
  }

  return { sessions: next, decisions, dueReminders: decisions.filter((d) => d.action === "send") };
}

/** Record a reminder click; replaying the same click keeps the first instant. */
export function recordReminderClick(
  session: CheckoutSessionSnapshot,
  idempotencyKey: string,
  now: Date,
): RecoveryResult<CheckoutSessionSnapshot> {
  const next = clone(session);
  const reminder = next.reminders.find((r) => r.idempotencyKey === idempotencyKey);
  if (!reminder) return fail("UNKNOWN_REMINDER");
  if (!reminder.clickedAt) reminder.clickedAt = now.toISOString();
  return { ok: true, value: next };
}

/** Suppress a session permanently (opt-out, support request, fraud review). */
export function suppressSession(
  session: CheckoutSessionSnapshot,
  reason: string,
): RecoveryResult<CheckoutSessionSnapshot> {
  if (session.status === "converted" || session.status === "expired") return fail("INVALID_TRANSITION");
  const next = clone(session);
  next.status = "suppressed";
  next.suppressedReason = reason;
  return { ok: true, value: next };
}

interface TokenPayload {
  sid: string;
  email: string;
  exp: number;
}

function sign(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

/**
 * Issue the signed recovery-link token for a session. Only sessions with a
 * contact email that have not converted, expired, or been suppressed get one.
 */
export function issueRecoveryToken(
  session: CheckoutSessionSnapshot,
  secret: string,
  now: Date,
  ttlMinutes: number,
): RecoveryResult<string> {
  if (!session.email) return fail("NO_EMAIL");
  if (session.status === "converted" || session.status === "expired" || session.status === "suppressed") {
    return fail("INVALID_TRANSITION");
  }
  if (!secret || !Number.isFinite(ttlMinutes) || ttlMinutes <= 0) return fail("INVALID_SESSION");
  const payload: TokenPayload = {
    sid: session.id,
    email: session.email,
    exp: now.getTime() + ttlMinutes * MINUTE_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return { ok: true, value: `${payloadB64}.${sign(payloadB64, secret)}` };
}

export function verifyRecoveryToken(
  token: string,
  secret: string,
  now: Date,
): RecoveryResult<TokenPayload> {
  if (typeof token !== "string") return fail("TOKEN_MALFORMED");
  const [payloadB64, signature, ...rest] = token.split(".");
  if (!payloadB64 || !signature || rest.length > 0) return fail("TOKEN_MALFORMED");
  const expected = Buffer.from(sign(payloadB64, secret), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return fail("TOKEN_BAD_SIGNATURE");
  }
  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as TokenPayload;
  } catch {
    return fail("TOKEN_MALFORMED");
  }
  if (typeof payload.sid !== "string" || typeof payload.email !== "string" || !Number.isFinite(payload.exp)) {
    return fail("TOKEN_MALFORMED");
  }
  // The expiry instant itself is stale, matching quote/session semantics.
  if (now.getTime() >= payload.exp) return fail("TOKEN_EXPIRED");
  return { ok: true, value: payload };
}

export interface RestoredLine {
  productId: string;
  quantity: number;
  priceAtCaptureCents: number;
  currentPriceCents: number;
  priceDeltaCents: number;
}

export interface RestoreReport {
  session: CheckoutSessionSnapshot;
  /** Merged cart (current cart + restored lines), capped at stock. */
  cart: CartItem[];
  restored: RestoredLine[];
  dropped: { productId: string; reason: "NOT_IN_CATALOG" | "DISCONTINUED" | "OUT_OF_STOCK" }[];
  capped: { productId: string; requested: number; granted: number }[];
  /** Restored lines at current prices, integer cents. */
  restoredSubtotalCents: number;
  /** Incentive from the latest reminder, basis points and cents (half-up). */
  incentiveBps: number;
  incentiveCents: number;
  /** True when the same token was redeemed before and this is a replay. */
  replayed: boolean;
}

/**
 * Redeem a recovery link: verify the token against the session, restore the
 * cart against the current catalog, and merge with the shopper's current
 * cart. Redeeming the same token twice returns the same restoration
 * (`replayed: true`); a different token after recovery is refused.
 */
export function redeemRecovery(
  session: CheckoutSessionSnapshot,
  token: string,
  secret: string,
  catalog: Product[],
  now: Date,
  currentCart: CartItem[] = [],
): RecoveryResult<RestoreReport> {
  const verified = verifyRecoveryToken(token, secret, now);
  if (!verified.ok) return verified;
  if (verified.value.sid !== session.id || verified.value.email !== session.email) {
    return fail("TOKEN_SESSION_MISMATCH");
  }
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const replayed = session.status === "recovered" && session.recoveryTokenHash === tokenHash;
  if (session.status === "recovered" && !replayed) return fail("ALREADY_RECOVERED");
  if (session.status !== "abandoned" && session.status !== "recovered") {
    return fail("INVALID_TRANSITION");
  }

  const byId = new Map(catalog.map((p) => [p.id, p]));
  const restored: RestoredLine[] = [];
  const dropped: RestoreReport["dropped"] = [];
  const capped: RestoreReport["capped"] = [];
  const cartQty = new Map<string, number>();
  for (const item of currentCart) {
    if (Number.isInteger(item.quantity) && item.quantity > 0) {
      cartQty.set(item.productId, (cartQty.get(item.productId) ?? 0) + item.quantity);
    }
  }

  for (const line of session.lines) {
    const product = byId.get(line.productId);
    if (!product) {
      dropped.push({ productId: line.productId, reason: "NOT_IN_CATALOG" });
      continue;
    }
    if (product.discontinued) {
      dropped.push({ productId: line.productId, reason: "DISCONTINUED" });
      continue;
    }
    if (product.stock <= 0) {
      dropped.push({ productId: line.productId, reason: "OUT_OF_STOCK" });
      continue;
    }
    const alreadyInCart = cartQty.get(line.productId) ?? 0;
    const granted = Math.min(line.quantity, Math.max(0, product.stock - alreadyInCart));
    if (granted < line.quantity) {
      capped.push({ productId: line.productId, requested: line.quantity, granted });
    }
    if (granted === 0) continue;
    cartQty.set(line.productId, alreadyInCart + granted);
    restored.push({
      productId: line.productId,
      quantity: granted,
      priceAtCaptureCents: line.priceAtCaptureCents,
      currentPriceCents: product.priceCents,
      priceDeltaCents: product.priceCents - line.priceAtCaptureCents,
    });
  }

  const restoredSubtotalCents = restored.reduce((sum, l) => sum + l.quantity * l.currentPriceCents, 0);
  const incentiveBps = session.reminders.length
    ? session.reminders[session.reminders.length - 1].incentiveBps
    : 0;
  // Half-up on integer cents: (x * bps + 5000) / 10000 floored.
  const incentiveCents = Math.floor((restoredSubtotalCents * incentiveBps + 5000) / 10_000);

  const next = clone(session);
  next.status = "recovered";
  if (!replayed) {
    next.recoveredAt = now.toISOString();
    next.recoveryTokenHash = tokenHash;
  }
  return {
    ok: true,
    value: {
      session: next,
      cart: [...cartQty.entries()].map(([productId, quantity]) => ({ productId, quantity })),
      restored,
      dropped,
      capped,
      restoredSubtotalCents,
      incentiveBps,
      incentiveCents,
      replayed,
    },
  };
}

/**
 * Record the order that followed a session. Attribution requires a recovery
 * touch (redemption, click, or send) inside the window; the credited step is
 * the latest reminder at or before conversion. Replaying the same order is
 * idempotent; a second, different order is refused.
 */
export function markConverted(
  session: CheckoutSessionSnapshot,
  order: { orderId: string; revenueCents: number },
  now: Date,
  policy: RecoveryPolicy = DEFAULT_RECOVERY_POLICY,
): RecoveryResult<CheckoutSessionSnapshot> {
  if (!order || typeof order.orderId !== "string" || !order.orderId.trim()) return fail("INVALID_ORDER");
  if (!Number.isInteger(order.revenueCents) || order.revenueCents < 0) return fail("INVALID_ORDER");
  if (session.status === "converted") {
    return session.convertedOrderId === order.orderId.trim()
      ? { ok: true, value: clone(session) }
      : fail("ALREADY_CONVERTED");
  }
  if (session.status === "expired" || session.status === "suppressed") return fail("INVALID_TRANSITION");

  const windowMs = policy.attributionWindowHours * 60 * MINUTE_MS;
  const touches: { at: number; step: number | null }[] = [];
  for (const r of session.reminders) {
    touches.push({ at: Date.parse(r.sentAt), step: r.step });
    if (r.clickedAt) touches.push({ at: Date.parse(r.clickedAt), step: r.step });
  }
  if (session.recoveredAt) {
    touches.push({
      at: Date.parse(session.recoveredAt),
      step: session.reminders.length ? session.reminders[session.reminders.length - 1].step : null,
    });
  }
  const eligible = touches
    .filter((t) => t.at <= now.getTime() && now.getTime() - t.at <= windowMs)
    .sort((a, b) => b.at - a.at);

  const next = clone(session);
  next.status = "converted";
  next.convertedOrderId = order.orderId.trim();
  next.convertedAt = now.toISOString();
  next.convertedRevenueCents = order.revenueCents;
  next.attributed = eligible.length > 0;
  next.attributedStep = eligible.length > 0 ? eligible[0].step : null;
  return { ok: true, value: next };
}

export interface FunnelStats {
  totalSessions: number;
  abandonedSessions: number;
  recoveredSessions: number;
  convertedSessions: number;
  attributedConversions: number;
  recoveredRevenueCents: number;
  remindersSent: number;
  reminderClicks: number;
  /** abandoned / total, basis points (integer, floored). */
  abandonmentRateBps: number;
  /** attributed conversions / abandoned, basis points. */
  recoveryRateBps: number;
  /** clicks / sent, basis points. */
  clickRateBps: number;
  /** Attributed revenue per reminder sent, integer cents (floored). */
  revenuePerReminderCents: number;
  byStep: { step: number; sent: number; clicks: number; attributedConversions: number }[];
}

function rateBps(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : Math.floor((numerator * 10_000) / denominator);
}

/** Funnel rollup over session snapshots; rates are integer basis points. */
export function funnelStats(sessions: CheckoutSessionSnapshot[]): FunnelStats {
  const abandoned = sessions.filter((s) => s.abandonedAt !== null).length;
  const recovered = sessions.filter((s) => s.recoveredAt !== null).length;
  const converted = sessions.filter((s) => s.status === "converted");
  const attributed = converted.filter((s) => s.attributed);
  const recoveredRevenueCents = attributed.reduce((sum, s) => sum + (s.convertedRevenueCents ?? 0), 0);
  const remindersSent = sessions.reduce((sum, s) => sum + s.reminders.length, 0);
  const reminderClicks = sessions.reduce(
    (sum, s) => sum + s.reminders.filter((r) => r.clickedAt !== null).length,
    0,
  );

  const stepMap = new Map<number, { step: number; sent: number; clicks: number; attributedConversions: number }>();
  const stepRow = (step: number) => {
    let row = stepMap.get(step);
    if (!row) {
      row = { step, sent: 0, clicks: 0, attributedConversions: 0 };
      stepMap.set(step, row);
    }
    return row;
  };
  for (const s of sessions) {
    for (const r of s.reminders) {
      const row = stepRow(r.step);
      row.sent += 1;
      if (r.clickedAt) row.clicks += 1;
    }
  }
  for (const s of attributed) {
    if (s.attributedStep !== null) stepRow(s.attributedStep).attributedConversions += 1;
  }

  return {
    totalSessions: sessions.length,
    abandonedSessions: abandoned,
    recoveredSessions: recovered,
    convertedSessions: converted.length,
    attributedConversions: attributed.length,
    recoveredRevenueCents,
    remindersSent,
    reminderClicks,
    abandonmentRateBps: rateBps(abandoned, sessions.length),
    recoveryRateBps: rateBps(attributed.length, abandoned),
    clickRateBps: rateBps(reminderClicks, remindersSent),
    revenuePerReminderCents: remindersSent === 0 ? 0 : Math.floor(recoveredRevenueCents / remindersSent),
    byStep: [...stepMap.values()].sort((a, b) => a.step - b.step),
  };
}
