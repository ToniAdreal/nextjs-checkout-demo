import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  createRefund,
  expireReservations,
  refundOrder,
  signCallback,
} from "@/lib/checkout";
import {
  giftCardBalance,
  giftCardFingerprint,
  issueGiftCard,
  redeemGiftCard,
  voidGiftCard,
} from "@/lib/giftCards";
import { JsonStore } from "@/lib/store";
import type { Order } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-23T12:00:00.000Z");
const CODE = "GC-AAAAA-BBBBB-CCCCC-DDDDD";

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function issue(store: JsonStore, amountCents: number, expiresAt?: string) {
  const result = issueGiftCard(store, { amountCents, code: CODE, expiresAt }, T0);
  if (!result.ok) throw new Error(`issue failed: ${result.error}`);
  return result;
}

function capture(store: JsonStore, order: Order) {
  const body = JSON.stringify({ orderId: order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const result = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!result.ok) throw new Error("capture failed");
  return result.order;
}

describe("gift card issuance and balance", () => {
  it("stores only the fingerprint, never the plaintext code", () => {
    const { store } = setup();
    const issued = issue(store, 5000);
    expect(issued.code).toBe(CODE);
    expect(issued.card).toMatchObject({ balanceCents: 5000, status: "active", version: 1, last4: "DDDD" });
    const stored = store.read().giftCards[0];
    expect(stored.codeFingerprint).toBe(giftCardFingerprint(CODE));
    expect(JSON.stringify(stored)).not.toContain("AAAAA");
    expect(stored.ledger).toHaveLength(1);
    expect(stored.ledger[0]).toMatchObject({ kind: "ISSUE", amountCents: 5000, balanceAfterCents: 5000 });
  });

  it("rejects invalid amounts, past expiry, and duplicate codes", () => {
    const { store } = setup();
    expect(issueGiftCard(store, { amountCents: 0 }, T0)).toEqual({ ok: false, error: "INVALID_GIFT_CARD_AMOUNT" });
    expect(issueGiftCard(store, { amountCents: 10.5 }, T0)).toEqual({ ok: false, error: "INVALID_GIFT_CARD_AMOUNT" });
    expect(issueGiftCard(store, { amountCents: 100, expiresAt: "2026-12-23T12:00:00.000Z" }, T0)).toEqual({
      ok: false,
      error: "INVALID_GIFT_CARD_EXPIRY",
    });
    issue(store, 1000);
    expect(issueGiftCard(store, { amountCents: 1000, code: CODE.toLowerCase() }, T0)).toEqual({
      ok: false,
      error: "DUPLICATE_GIFT_CARD",
    });
  });

  it("balance lookup is case/hyphen-insensitive and unknown codes are named", () => {
    const { store } = setup();
    issue(store, 2500);
    const found = giftCardBalance(store, "gcaaaaabbbbbcccccddddd", T0);
    expect(found.ok && found.card.balanceCents).toBe(2500);
    expect(giftCardBalance(store, "GC-NOPE0-NOPE0-NOPE0-NOPE0", T0)).toEqual({
      ok: false,
      error: "UNKNOWN_GIFT_CARD",
    });
  });
});

describe("gift card checkout split", () => {
  it("partial balance spends first and the card is charged the remainder, to the cent", () => {
    const { store, userId } = setup();
    issue(store, 2000);
    // 2 mugs = 3798 subtotal-only (legacy pricing path).
    const result = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "gc-1", T0, {
      giftCardCode: CODE,
      giftCardExpectedVersion: 1,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.order.pricing).toMatchObject({ totalCents: 3798, giftCardCents: 2000, cardCents: 1798 });
    expect(result.order.giftCardLast4).toBe("DDDD");
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok && balance.card).toMatchObject({ balanceCents: 0, status: "redeemed", version: 2 });
    expect(balance.ok && balance.card.ledger.map((e) => e.kind)).toEqual(["ISSUE", "REDEEM"]);
  });

  it("full coverage charges zero to the payment card and keeps the leftover balance", () => {
    const { store, userId } = setup();
    issue(store, 10000);
    const result = createCheckout(store, userId, [{ productId: "sku-sticker-pack", quantity: 1 }], "gc-2", T0, {
      promoCode: undefined,
      region: "OR",
      giftCardCode: CODE,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 499 + 0 tax + 599 shipping = 1098, all on the gift card.
    expect(result.order.pricing).toMatchObject({ totalCents: 1098, giftCardCents: 1098, cardCents: 0 });
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok && balance.card.balanceCents).toBe(8902);
  });

  it("expired, void, empty, and unknown cards are refused by name and create no order", () => {
    const { store, userId } = setup();
    issue(store, 5000, "2027-01-01T00:00:00.000Z");
    const atExpiry = new Date("2027-01-01T00:00:00.000Z");
    expect(
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-exp", atExpiry, {
        giftCardCode: CODE,
      }),
    ).toEqual({ ok: false, error: "GIFT_CARD_EXPIRED" });
    expect(
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-unk", T0, {
        giftCardCode: "GC-ZZZZZ-ZZZZZ-ZZZZZ-ZZZZZ",
      }),
    ).toEqual({ ok: false, error: "UNKNOWN_GIFT_CARD" });
    expect(voidGiftCard(store, CODE, T0).ok).toBe(true);
    expect(
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-void", T0, {
        giftCardCode: CODE,
      }),
    ).toEqual({ ok: false, error: "GIFT_CARD_VOID" });
    expect(store.read().orders).toHaveLength(0);
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok && balance.card).toMatchObject({ balanceCents: 0, status: "void" });
    expect(balance.ok && balance.card.ledger.at(-1)).toMatchObject({ kind: "VOID", amountCents: -5000 });
  });

  it("a stale version is refused instead of double-spending (version guard)", () => {
    const { store, userId } = setup();
    issue(store, 10000);
    const first = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-a", T0, {
      giftCardCode: CODE,
      giftCardExpectedVersion: 1,
    });
    expect(first.ok).toBe(true);
    // Second checkout presenting the version it read before the first spend.
    const second = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-b", T0, {
      giftCardCode: CODE,
      giftCardExpectedVersion: 1,
    });
    expect(second).toEqual({ ok: false, error: "GIFT_CARD_VERSION_CONFLICT" });
    expect(store.read().orders).toHaveLength(1);
    // Standalone redemption enforces the same guard and balance cap.
    expect(redeemGiftCard(store, CODE, 100, 1, T0)).toEqual({ ok: false, error: "GIFT_CARD_VERSION_CONFLICT" });
    expect(redeemGiftCard(store, CODE, 999999, 2, T0)).toEqual({
      ok: false,
      error: "INSUFFICIENT_GIFT_CARD_BALANCE",
    });
  });

  it("idempotent checkout replay does not debit the card twice", () => {
    const { store, userId } = setup();
    issue(store, 5000);
    const options = { giftCardCode: CODE, giftCardExpectedVersion: 1 };
    const first = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-idem", T0, options);
    const replay = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-idem", T0, options);
    expect(first.ok && replay.ok && replay.created).toBe(false);
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok && balance.card.balanceCents).toBe(5000 - 1899);
    expect(balance.ok && balance.card.ledger.filter((e) => e.kind === "REDEEM")).toHaveLength(1);
  });

  it("an order that expires uncaptured releases its gift-card share", () => {
    const { store, userId } = setup();
    issue(store, 5000);
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-ttl", T0, {
      giftCardCode: CODE,
      reservationTtlMs: 60_000,
    });
    expect(created.ok).toBe(true);
    const after = new Date(T0.getTime() + 60_000);
    expect(expireReservations(store, after)).toHaveLength(1);
    const balance = giftCardBalance(store, CODE, after);
    expect(balance.ok && balance.card.balanceCents).toBe(5000);
    expect(balance.ok && balance.card.ledger.map((e) => e.kind)).toEqual(["ISSUE", "REDEEM", "RELEASE"]);
    // Sweeping again does not release twice.
    expect(expireReservations(store, after)).toHaveLength(0);
    const again = giftCardBalance(store, CODE, after);
    expect(again.ok && again.card.balanceCents).toBe(5000);
  });
});

describe("gift card refund split", () => {
  it("refunds return the gift share to the card and the rest to the payment card", () => {
    const { store, userId } = setup();
    issue(store, 2000);
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "gc-r1", T0, {
      giftCardCode: CODE,
    });
    if (!created.ok) throw new Error("setup failed");
    const order = capture(store, created.order);
    // Total 3798 = 2000 gift + 1798 card. Refund 1 mug (1899): cumulative
    // gift share round-half-up(2000 * 1899 / 3798) = 1000 exactly.
    const refund = createRefund(store, userId, order.id, {
      kind: "lines",
      lines: [{ productId: "sku-mug", quantity: 1 }],
      reason: "RETURN",
      idempotencyKey: "gc-rf-1",
    }, T0);
    expect(refund.ok).toBe(true);
    if (!refund.ok) return;
    expect(refund.refund).toMatchObject({ amountCents: 1899, giftCardCents: 1000, cardCents: 899 });
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok && balance.card).toMatchObject({ balanceCents: 1000, status: "active" });
    expect(balance.ok && balance.card.ledger.at(-1)).toMatchObject({
      kind: "REFUND",
      amountCents: 1000,
      refundId: refund.refund.id,
    });
    // Completing the refund returns the remaining gift share exactly.
    const rest = refundOrder(store, userId, order.id, T0);
    expect(rest.ok).toBe(true);
    if (!rest.ok) return;
    expect(rest.refund).toMatchObject({ amountCents: 1899, giftCardCents: 1000, cardCents: 899 });
    const final = giftCardBalance(store, CODE, T0);
    expect(final.ok && final.card.balanceCents).toBe(2000);
    expect(rest.order.status).toBe("REFUNDED");
  });

  it("orders without a gift card refund entirely to the payment card", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "gc-none", T0);
    if (!created.ok) throw new Error("setup failed");
    const order = capture(store, created.order);
    const refund = refundOrder(store, userId, order.id, T0);
    expect(refund.ok && refund.refund).toMatchObject({ giftCardCents: 0, cardCents: 1899 });
  });

  it("ledger entries always sum to the balance across issue/redeem/refund", () => {
    const { store, userId } = setup();
    issue(store, 3000);
    const created = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], "gc-led", T0, {
      giftCardCode: CODE,
    });
    if (!created.ok) throw new Error("setup failed");
    const order = capture(store, created.order);
    const refund = createRefund(store, userId, order.id, {
      kind: "amount",
      amountCents: 1000,
      reason: "PRICE_ADJUSTMENT",
      idempotencyKey: "gc-led-1",
    }, T0);
    expect(refund.ok).toBe(true);
    const balance = giftCardBalance(store, CODE, T0);
    expect(balance.ok).toBe(true);
    if (!balance.ok) return;
    const sum = balance.card.ledger.reduce((s, e) => s + e.amountCents, 0);
    expect(sum).toBe(balance.card.balanceCents);
    expect(balance.card.ledger.at(-1)?.balanceAfterCents).toBe(balance.card.balanceCents);
  });
});
