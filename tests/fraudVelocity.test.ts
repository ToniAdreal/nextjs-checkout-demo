import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { applyPspCallback, createCheckout, signCallback } from "@/lib/checkout";
import {
  attemptsForUser,
  countInWindow,
  decideFraudReview,
  evaluateVelocity,
  hashSignal,
  type FraudSignals,
} from "@/lib/fraudVelocity";
import { issueGiftCard } from "@/lib/giftCards";
import { JsonStore } from "@/lib/store";
import type { FraudAttempt } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2027-01-01T12:00:00.000Z");
const SIGNALS: FraudSignals = {
  cardFingerprint: "card_fp_abc",
  shippingAddressKey: "addr_key_1",
  deviceId: "device_1",
};

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

/** Signals unique per index, so only the account dimension accumulates. */
function rotatingSignals(i: number): FraudSignals {
  return { cardFingerprint: `card_rot_${i}`, shippingAddressKey: `addr_rot_${i}`, deviceId: `dev_rot_${i}` };
}

function checkoutAt(store: JsonStore, userId: string, key: string, at: Date, signals: FraudSignals = SIGNALS) {
  return createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], key, at, {
    fraudSignals: signals,
  });
}

function capture(store: JsonStore, orderId: string, at: Date) {
  const body = JSON.stringify({ orderId, event: "capture.succeeded", captureRef: "cap_1" });
  return applyPspCallback(store, body, signCallback(body, SECRET), SECRET, at);
}

describe("velocity counting", () => {
  it("window is (now-window, now]: exactly window-old ages out, same instant counts", () => {
    const hash = hashSignal("account", "usr_1");
    const attempt = (at: string): FraudAttempt => ({
      id: `fat_${at}`,
      userId: "usr_1",
      signalHashes: { account: hash },
      decision: "allow",
      hits: [],
      orderId: null,
      malformed: false,
      createdAt: at,
    });
    const attempts = [
      attempt("2027-01-01T11:50:00.000Z"), // exactly 10 min before T0: aged out
      attempt("2027-01-01T11:50:00.001Z"), // 1ms inside
      attempt("2027-01-01T12:00:00.000Z"), // same instant
      attempt("2027-01-01T12:00:00.001Z"), // future: not counted
    ];
    expect(countInWindow(attempts, "account", hash, 10 * 60 * 1000, T0)).toBe(2);
  });

  it("counts each dimension independently and names every hit", () => {
    const { store, userId } = setup();
    // Card dimension: reviewAt 3 within an hour. Vary account/address/device
    // so only the card dimension can fire.
    for (let i = 0; i < 2; i++) {
      const other = registerUser(store, `other${i}@example.com`, "password-123");
      if (!other.ok) throw new Error("setup failed");
      const r = checkoutAt(store, other.user.id, `k${i}`, T0, {
        cardFingerprint: "card_fp_shared",
        shippingAddressKey: `addr_${i}`,
        deviceId: `dev_${i}`,
      });
      expect(r.ok).toBe(true);
    }
    const third = checkoutAt(store, userId, "k-third", T0, {
      cardFingerprint: "card_fp_shared",
      shippingAddressKey: "addr_mine",
      deviceId: "dev_mine",
    });
    expect(third.ok).toBe(true);
    if (!third.ok) return;
    expect(third.order.fraud?.decision).toBe("review");
    expect(third.order.fraud?.hits).toEqual([
      { signal: "cardFingerprint", windowMs: 60 * 60 * 1000, count: 3, level: "review", threshold: 3 },
    ]);
    expect(third.order.fraud?.review?.status).toBe("PENDING");
  });

  it("evaluateVelocity picks the strongest hit across rules", () => {
    const hashes = { account: hashSignal("account", "usr_1") };
    const prior: FraudAttempt[] = Array.from({ length: 6 }, (_, i) => ({
      id: `fat_${i}`,
      userId: "usr_1",
      signalHashes: hashes,
      decision: "allow" as const,
      hits: [],
      orderId: null,
      malformed: false,
      createdAt: T0.toISOString(),
    }));
    // 6 prior + current = 7 = account blockAt.
    const verdict = evaluateVelocity(prior, hashes, T0);
    expect(verdict.decision).toBe("block");
    expect(verdict.hits[0]).toMatchObject({ signal: "account", count: 7, level: "block" });
  });
});

describe("checkout integration", () => {
  it("allow: first attempt creates the order with a clean verdict and a linked attempt", () => {
    const { store, userId } = setup();
    const r = checkoutAt(store, userId, "k1", T0);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.order.fraud).toMatchObject({ decision: "allow", hits: [], review: null });
    const attempts = attemptsForUser(store, userId);
    expect(attempts).toHaveLength(1);
    expect(attempts[0].orderId).toBe(r.order.id);
    // Raw signal values are never persisted, only hashes.
    expect(JSON.stringify(attempts[0])).not.toContain("card_fp_abc");
  });

  it("review: order is held, capture refused until release, then capture lands", () => {
    const { store, userId } = setup();
    // Account reviewAt is 4 in 10 minutes.
    let heldId = "";
    for (let i = 0; i < 4; i++) {
      const r = checkoutAt(store, userId, `k${i}`, new Date(T0.getTime() + i * 1000), rotatingSignals(i));
      expect(r.ok).toBe(true);
      if (r.ok) heldId = r.order.id;
    }
    const held = store.read().orders.find((o) => o.id === heldId)!;
    expect(held.fraud?.decision).toBe("review");
    expect(capture(store, heldId, T0)).toEqual({ ok: false, error: "FRAUD_REVIEW_PENDING" });

    const released = decideFraudReview(store, heldId, "RELEASE", "ops-1", "verified by phone", T0);
    expect(released.ok).toBe(true);
    if (!released.ok) return;
    expect(released.order.fraud?.review).toMatchObject({
      status: "RELEASED",
      decidedBy: "ops-1",
      note: "verified by phone",
    });
    expect(capture(store, heldId, T0).ok).toBe(true);
    // Deciding again is refused; the first disposition stands.
    expect(decideFraudReview(store, heldId, "REJECT", "ops-2", undefined, T0)).toEqual({
      ok: false,
      error: "NO_REVIEW_PENDING",
    });
  });

  it("block: checkout refused with named hits, no order, attempt still recorded", () => {
    const { store, userId } = setup();
    // Account blockAt is 7 in 10 minutes; attempts 4-6 are review holds.
    for (let i = 0; i < 6; i++) {
      expect(checkoutAt(store, userId, `k${i}`, new Date(T0.getTime() + i * 1000), rotatingSignals(i)).ok).toBe(true);
    }
    const blocked = checkoutAt(store, userId, "k-block", new Date(T0.getTime() + 6000), rotatingSignals(99));
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error).toBe("FRAUD_BLOCKED");
    if (blocked.error !== "FRAUD_BLOCKED") return;
    expect(blocked.hits).toContainEqual(
      expect.objectContaining({ signal: "account", count: 7, level: "block", threshold: 7 }),
    );
    expect(store.read().orders).toHaveLength(6);
    const attempts = attemptsForUser(store, userId);
    expect(attempts).toHaveLength(7);
    expect(attempts[0]).toMatchObject({ decision: "block", orderId: null });
  });

  it("malformed signals fail closed and are recorded", () => {
    const { store, userId } = setup();
    const bad = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "k-bad", T0, {
      fraudSignals: { cardFingerprint: "", shippingAddressKey: "addr", deviceId: "dev" },
    });
    expect(bad).toEqual({ ok: false, error: "FRAUD_SIGNAL_MALFORMED" });
    expect(store.read().orders).toHaveLength(0);
    expect(attemptsForUser(store, userId)[0]).toMatchObject({ malformed: true, decision: "block" });
  });

  it("idempotent replay does not re-count the attempt", () => {
    const { store, userId } = setup();
    const first = checkoutAt(store, userId, "k-dup", T0);
    const replay = checkoutAt(store, userId, "k-dup", T0);
    expect(first.ok && replay.ok).toBe(true);
    expect(attemptsForUser(store, userId)).toHaveLength(1);
  });

  it("gift-card dimension counts the same code across accounts", () => {
    const { store, userId } = setup();
    const issued = issueGiftCard(store, { amountCents: 100_000 }, T0);
    if (!issued.ok) throw new Error("gift card setup failed");
    // Gift-card reviewAt is 3 in an hour; rotate accounts/signals so only
    // the gift-card dimension can fire.
    let lastDecision: string | undefined;
    for (let i = 0; i < 3; i++) {
      const buyer =
        i === 0 ? { id: userId } : (() => {
          const r = registerUser(store, `gc${i}@example.com`, "password-123");
          if (!r.ok) throw new Error("setup failed");
          return r.user;
        })();
      const r = createCheckout(store, buyer.id, [{ productId: "sku-mug", quantity: 1 }], `gc-k${i}`, T0, {
        giftCardCode: issued.code,
        fraudSignals: {
          cardFingerprint: `card_${i}`,
          shippingAddressKey: `addr_${i}`,
          deviceId: `dev_${i}`,
        },
      });
      expect(r.ok).toBe(true);
      if (r.ok) lastDecision = r.order.fraud?.decision;
    }
    expect(lastDecision).toBe("review");
  });

  it("reject cancels the order, releases the hold and the gift-card share", () => {
    const { store, userId } = setup();
    const issued = issueGiftCard(store, { amountCents: 5000 }, T0);
    if (!issued.ok) throw new Error("gift card setup failed");
    // Drive the account to review (4th attempt) paying partly by gift card.
    let heldId = "";
    for (let i = 0; i < 4; i++) {
      const r = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], `rj-k${i}`, new Date(T0.getTime() + i * 1000), {
        fraudSignals: rotatingSignals(i),
        ...(i === 3 ? { giftCardCode: issued.code } : {}),
      });
      expect(r.ok).toBe(true);
      if (r.ok) heldId = r.order.id;
    }
    const held = store.read().orders.find((o) => o.id === heldId)!;
    expect(held.fraud?.review?.status).toBe("PENDING");
    expect(held.pricing.giftCardCents).toBeGreaterThan(0);
    const balanceBefore = store.read().giftCards[0].balanceCents;

    const rejected = decideFraudReview(store, heldId, "REJECT", "ops-1", "card testing pattern", T0);
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.order.status).toBe("CANCELED");
    expect(rejected.order.reservation?.status).toBe("EXPIRED");
    expect(rejected.order.fraud?.review).toMatchObject({ status: "REJECTED", decidedBy: "ops-1" });
    expect(store.read().giftCards[0].balanceCents).toBe(balanceBefore + held.pricing.giftCardCents);
    // Capture after rejection is an invalid transition, not a hold.
    expect(capture(store, heldId, T0)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
  });

  it("decideFraudReview names unknown orders and missing operators", () => {
    const { store } = setup();
    expect(decideFraudReview(store, "ord_nope", "RELEASE", "ops-1", undefined, T0)).toEqual({
      ok: false,
      error: "UNKNOWN_ORDER",
    });
    expect(decideFraudReview(store, "ord_nope", "RELEASE", "  ", undefined, T0)).toEqual({
      ok: false,
      error: "MISSING_OPERATOR",
    });
  });
});
