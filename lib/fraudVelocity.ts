import { createHash, randomBytes } from "node:crypto";
import { creditGiftCard } from "./giftCards";
import type { JsonStore } from "./store";
import type { FraudAttempt, FraudDecision, FraudHit, FraudSignalKind, Order, StoreData } from "./types";

/**
 * Checkout fraud-velocity checks: repeated attempts across account, card
 * fingerprint, shipping address, device, gift-card, and promo-code
 * signals are counted in sliding windows and scored allow / review /
 * block instead of being processed blindly. A review verdict holds the
 * order for a manual release/reject decision (capture is refused while
 * held); a block refuses checkout outright. Every attempt — allowed,
 * held, blocked, or malformed — is recorded, so hammering past a block
 * keeps counting against the same signals.
 *
 * Honest boundary: signals are caller-supplied identifiers, not a real
 * device-fingerprinting SDK or payment-risk network, and the mock PSP
 * moves no money. Signal values are persisted only as SHA-256 hashes,
 * enough to count repeats without storing the identifier itself.
 */

/** Caller-supplied signals for one checkout attempt. All three are required. */
export interface FraudSignals {
  /** PSP-style card fingerprint (never a card number). */
  cardFingerprint: string;
  /** Stable key for the shipping address (e.g. normalized address hash). */
  shippingAddressKey: string;
  /** Device identifier from the client. */
  deviceId: string;
}

export interface VelocityRule {
  signal: FraudSignalKind;
  windowMs: number;
  /** Count (including the current attempt) at which the rule holds for review. */
  reviewAt: number;
  /** Count at which the rule blocks. Must exceed reviewAt. */
  blockAt: number;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/**
 * Default velocity policy. Card and gift-card dimensions watch an hour
 * (card-testing and gift-card draining bursts), account and device watch
 * ten minutes (scripted checkout loops), address and promo watch a day
 * (reshipper and promo-farming patterns).
 */
export const DEFAULT_VELOCITY_POLICY: readonly VelocityRule[] = [
  { signal: "account", windowMs: 10 * MINUTE, reviewAt: 4, blockAt: 7 },
  { signal: "cardFingerprint", windowMs: HOUR, reviewAt: 3, blockAt: 5 },
  { signal: "shippingAddress", windowMs: 24 * HOUR, reviewAt: 5, blockAt: 9 },
  { signal: "device", windowMs: 10 * MINUTE, reviewAt: 5, blockAt: 9 },
  { signal: "giftCard", windowMs: HOUR, reviewAt: 3, blockAt: 5 },
  { signal: "promoCode", windowMs: 24 * HOUR, reviewAt: 4, blockAt: 8 },
];

/** SHA-256 of a signal value, namespaced by kind so kinds never collide. */
export function hashSignal(signal: FraudSignalKind, value: string): string {
  return createHash("sha256").update(`${signal}:${value}`).digest("hex");
}

const MAX_SIGNAL_LENGTH = 128;

function validSignalValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= MAX_SIGNAL_LENGTH &&
    // No control characters: a signal is an identifier, not free text.
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/**
 * Validate caller-supplied signals. Malformed input fails closed: the
 * caller gets a named refusal instead of an unscreened checkout.
 */
export function validateFraudSignals(signals: unknown): signals is FraudSignals {
  if (!signals || typeof signals !== "object") return false;
  const s = signals as Record<string, unknown>;
  return validSignalValue(s.cardFingerprint) && validSignalValue(s.shippingAddressKey) && validSignalValue(s.deviceId);
}

function validatePolicy(policy: readonly VelocityRule[]): void {
  for (const rule of policy) {
    if (!Number.isFinite(rule.windowMs) || rule.windowMs <= 0) {
      throw new RangeError(`velocity windowMs must be positive, got ${rule.windowMs}`);
    }
    if (!Number.isInteger(rule.reviewAt) || rule.reviewAt < 1) {
      throw new RangeError(`velocity reviewAt must be a positive integer, got ${rule.reviewAt}`);
    }
    if (!Number.isInteger(rule.blockAt) || rule.blockAt <= rule.reviewAt) {
      throw new RangeError(`velocity blockAt must exceed reviewAt, got ${rule.blockAt} <= ${rule.reviewAt}`);
    }
  }
}

/**
 * Count prior attempts sharing one signal hash inside a window. The
 * window is (now - windowMs, now]: an attempt exactly windowMs old has
 * aged out, one at the current instant counts.
 */
export function countInWindow(
  attempts: readonly FraudAttempt[],
  signal: FraudSignalKind,
  signalHash: string,
  windowMs: number,
  now: Date,
): number {
  const cutoff = now.getTime() - windowMs;
  let count = 0;
  for (const attempt of attempts) {
    if (attempt.signalHashes[signal] !== signalHash) continue;
    const at = Date.parse(attempt.createdAt);
    if (at > cutoff && at <= now.getTime()) count += 1;
  }
  return count;
}

export interface VelocityVerdict {
  decision: FraudDecision;
  hits: FraudHit[];
}

/**
 * Score one attempt against the recorded history. Counts include the
 * current attempt, so `reviewAt: 3` holds the third attempt in the
 * window. The decision is the strongest hit; every hit is named so the
 * order audit shows exactly which signal crossed which threshold.
 */
export function evaluateVelocity(
  attempts: readonly FraudAttempt[],
  signalHashes: Partial<Record<FraudSignalKind, string>>,
  now: Date,
  policy: readonly VelocityRule[] = DEFAULT_VELOCITY_POLICY,
): VelocityVerdict {
  validatePolicy(policy);
  const hits: FraudHit[] = [];
  for (const rule of policy) {
    const hash = signalHashes[rule.signal];
    if (!hash) continue;
    const count = countInWindow(attempts, rule.signal, hash, rule.windowMs, now) + 1;
    if (count >= rule.blockAt) {
      hits.push({ signal: rule.signal, windowMs: rule.windowMs, count, level: "block", threshold: rule.blockAt });
    } else if (count >= rule.reviewAt) {
      hits.push({ signal: rule.signal, windowMs: rule.windowMs, count, level: "review", threshold: rule.reviewAt });
    }
  }
  const decision: FraudDecision = hits.some((h) => h.level === "block")
    ? "block"
    : hits.length
      ? "review"
      : "allow";
  return { decision, hits };
}

/** Hash every dimension of an attempt: caller signals plus derived ones. */
export function attemptSignalHashes(
  userId: string,
  signals: FraudSignals,
  derived: { giftCardCode?: string; promoCode?: string } = {},
): Partial<Record<FraudSignalKind, string>> {
  const hashes: Partial<Record<FraudSignalKind, string>> = {
    account: hashSignal("account", userId),
    cardFingerprint: hashSignal("cardFingerprint", signals.cardFingerprint.trim()),
    shippingAddress: hashSignal("shippingAddress", signals.shippingAddressKey.trim()),
    device: hashSignal("device", signals.deviceId.trim()),
  };
  // Gift-card and promo dimensions catch draining/farming across accounts:
  // the same code presented repeatedly, whoever presents it.
  if (derived.giftCardCode?.trim()) hashes.giftCard = hashSignal("giftCard", derived.giftCardCode.trim().toUpperCase());
  if (derived.promoCode?.trim()) hashes.promoCode = hashSignal("promoCode", derived.promoCode.trim().toUpperCase());
  return hashes;
}

/** Append an attempt record to the store data (caller owns the update). */
export function recordAttempt(
  data: StoreData,
  userId: string,
  signalHashes: Partial<Record<FraudSignalKind, string>>,
  verdict: VelocityVerdict,
  malformed: boolean,
  now: Date,
): FraudAttempt {
  const attempt: FraudAttempt = {
    id: `fat_${randomBytes(8).toString("hex")}`,
    userId,
    signalHashes,
    decision: verdict.decision,
    hits: verdict.hits,
    orderId: null,
    malformed,
    createdAt: now.toISOString(),
  };
  data.fraudAttempts.push(attempt);
  return attempt;
}

export type ReviewDecisionResult =
  | { ok: true; order: Order }
  | { ok: false; error: "UNKNOWN_ORDER" | "NO_REVIEW_PENDING" | "MISSING_OPERATOR" };

/**
 * Manual disposition of a held order. RELEASE clears the hold so capture
 * can proceed; REJECT cancels the order, releases the inventory hold,
 * and credits any gift-card share back — the same unwinding an expired
 * reservation gets, recorded as a cancellation with the operator named.
 * Deciding twice is refused: the first disposition stands.
 */
export function decideFraudReview(
  store: JsonStore,
  orderId: string,
  decision: "RELEASE" | "REJECT",
  operatorId: string,
  note?: string,
  now = new Date(),
): ReviewDecisionResult {
  if (!operatorId?.trim()) return { ok: false, error: "MISSING_OPERATOR" };
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (!order.fraud?.review || order.fraud.review.status !== "PENDING" || order.status !== "PENDING") {
      return { ok: false, error: "NO_REVIEW_PENDING" } as const;
    }
    order.fraud.review = {
      status: decision === "RELEASE" ? "RELEASED" : "REJECTED",
      decidedBy: operatorId.trim(),
      decidedAt: now.toISOString(),
      note: note?.trim() ? note.trim() : null,
    };
    if (decision === "REJECT") {
      order.status = "CANCELED";
      if (order.reservation?.status === "ACTIVE") {
        order.reservation = { ...order.reservation, status: "EXPIRED" };
      }
      if (order.giftCardId && order.pricing.giftCardCents > 0) {
        const card = data.giftCards.find((c) => c.id === order.giftCardId);
        if (card) creditGiftCard(card, order.pricing.giftCardCents, "RELEASE", order.id, now);
      }
    }
    order.updatedAt = now.toISOString();
    return { ok: true, order } as const;
  });
}

/** A shopper's own recorded attempts, newest first (account-page audit). */
export function attemptsForUser(store: JsonStore, userId: string): FraudAttempt[] {
  return store
    .read()
    .fraudAttempts.filter((a) => a.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
