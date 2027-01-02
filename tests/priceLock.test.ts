import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { applyPspCallback, createCheckout, createRefund, inventorySnapshot, signCallback } from "@/lib/checkout";
import { giftCardBalance, issueGiftCard } from "@/lib/giftCards";
import { catalogPrices, decideReprice, DEFAULT_PRICE_LOCK_TTL_MS } from "@/lib/priceLock";
import { JsonStore } from "@/lib/store";

const SECRET = "test-psp-secret";
const T0 = new Date("2027-01-01T12:00:00.000Z");
const MIN = 60 * 1000;

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function checkoutMugs(store: JsonStore, userId: string, key = "k1", options = {}) {
  const result = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], key, T0, options);
  if (!result.ok) throw new Error(`checkout failed: ${result.error}`);
  return result.order;
}

function capture(store: JsonStore, orderId: string, at: Date, currentPrices?: Record<string, number>) {
  const body = JSON.stringify({ orderId, event: "capture.succeeded", captureRef: "cap_1" });
  return applyPspCallback(store, body, signCallback(body, SECRET), SECRET, at, { currentPrices });
}

const mugAt = (cents: number) => ({ ...catalogPrices(), "sku-mug": cents });

describe("checkout price lock", () => {
  it("locks the checkout-start prices for five minutes by default", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    expect(order.priceLock).toMatchObject({
      status: "ACTIVE",
      lockedAt: T0.toISOString(),
      expiresAt: new Date(T0.getTime() + DEFAULT_PRICE_LOCK_TTL_MS).toISOString(),
      lockedSubtotalCents: 3798,
      lockedTotalCents: 3798,
      pendingReprice: null,
    });
    expect(() =>
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "bad", T0, { priceLockTtlMs: 0 }),
    ).toThrow(RangeError);
    // Idempotent replay returns the same lock, never a refreshed one.
    const replay = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "k1", new Date(T0.getTime() + 4 * MIN));
    if (!replay.ok) throw new Error("replay failed");
    expect(replay.created).toBe(false);
    expect(replay.order.priceLock?.expiresAt).toBe(order.priceLock?.expiresAt);
  });

  it("honors an increase inside the window and records the absorbed difference", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    const result = capture(store, order.id, new Date(T0.getTime() + 5 * MIN - 1), mugAt(2099));
    if (!result.ok) throw new Error("capture failed");
    expect(result.order.status).toBe("PAID");
    expect(result.order.totalCents).toBe(3798);
    expect(result.order.priceLock).toMatchObject({ status: "HONORED", absorbedIncreaseCents: 400 });
  });

  it("at the exact expiry instant an increase requires confirmation instead of charging", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    const result = capture(store, order.id, new Date(T0.getTime() + 5 * MIN), mugAt(2099));
    expect(result).toMatchObject({
      ok: false,
      error: "REPRICE_CONFIRMATION_REQUIRED",
      pendingReprice: {
        lockedSubtotalCents: 3798,
        currentSubtotalCents: 4198,
        deltaCents: 400,
        lines: [{ productId: "sku-mug", quantity: 2, lockedUnitPriceCents: 1899, currentUnitPriceCents: 2099 }],
      },
    });
    const stored = store.read().orders[0];
    expect(stored.status).toBe("PENDING");
    expect(stored.captureRef).toBeNull();
    expect(stored.totalCents).toBe(3798);
    expect(stored.priceLock?.status).toBe("AWAITING_CONFIRMATION");
    // The inventory hold stays while the customer decides.
    expect(inventorySnapshot(store, new Date(T0.getTime() + 5 * MIN)).find((l) => l.productId === "sku-mug")?.reserved).toBe(2);
  });

  it("captures unchanged prices after expiry with nothing absorbed", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    const result = capture(store, order.id, new Date(T0.getTime() + 6 * MIN), mugAt(1899));
    if (!result.ok) throw new Error("capture failed");
    expect(result.order.priceLock).toMatchObject({ status: "HONORED", absorbedIncreaseCents: 0 });
  });

  it("applies a price drop automatically, inside and outside the window", () => {
    for (const at of [T0.getTime() + MIN, T0.getTime() + 6 * MIN]) {
      const { store, userId } = setup();
      const order = checkoutMugs(store, userId);
      const result = capture(store, order.id, new Date(at), mugAt(1699));
      if (!result.ok) throw new Error("capture failed");
      expect(result.order.totalCents).toBe(3398);
      expect(result.order.lines[0].unitPriceCents).toBe(1699);
      expect(result.order.pricing.subtotalCents).toBe(3398);
      expect(result.order.pricing.lines[0].totalCents).toBe(3398);
      expect(result.order.priceLock).toMatchObject({ status: "PRICE_DROP_APPLIED", priceDropCents: 400 });
      // Refunds price from the reduced total the customer actually paid.
      const refund = createRefund(store, userId, order.id, {
        kind: "lines",
        lines: [{ productId: "sku-mug", quantity: 1 }],
        reason: "RETURN",
        idempotencyKey: "r1",
      }, new Date(at + MIN));
      if (!refund.ok) throw new Error("refund failed");
      expect(refund.refund.amountCents).toBe(1699);
    }
  });

  it("decides on the net delta across lines and names every line", () => {
    const { store, userId } = setup();
    const result = createCheckout(store, userId, [
      { productId: "sku-mug", quantity: 1 },
      { productId: "sku-notebook", quantity: 1 },
    ], "mix", T0);
    if (!result.ok) throw new Error("checkout failed");
    // Mug +200, notebook -300: net -100 benefits the customer.
    const captured = capture(store, result.order.id, new Date(T0.getTime() + 6 * MIN), {
      ...catalogPrices(),
      "sku-mug": 2099,
      "sku-notebook": 999,
    });
    if (!captured.ok) throw new Error("capture failed");
    expect(captured.order.totalCents).toBe(1899 + 1299 - 100);
    expect(captured.order.priceLock?.priceDropCents).toBe(100);
  });
});

describe("reprice consent", () => {
  function parked() {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    const at = new Date(T0.getTime() + 6 * MIN);
    const result = capture(store, order.id, at, mugAt(2099));
    if (result.ok) throw new Error("expected park");
    return { store, userId, order, at };
  }

  it("accepting applies the new prices under a fresh lock; a further rise inside it is absorbed", () => {
    const { store, userId, order, at } = parked();
    const decided = decideReprice(store, userId, order.id, "accept", at, mugAt(2099));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.totalCents).toBe(4198);
    expect(decided.order.priceLock).toMatchObject({
      status: "CONFIRMED",
      lockedSubtotalCents: 4198,
      expiresAt: new Date(at.getTime() + DEFAULT_PRICE_LOCK_TTL_MS).toISOString(),
      pendingReprice: null,
    });
    const captured = capture(store, order.id, new Date(at.getTime() + MIN), mugAt(2199));
    if (!captured.ok) throw new Error("capture failed");
    expect(captured.order.totalCents).toBe(4198);
    expect(captured.order.priceLock).toMatchObject({ status: "HONORED", absorbedIncreaseCents: 200 });
  });

  it("accepting after a further rise refreshes the snapshot and needs fresh confirmation", () => {
    const { store, userId, order, at } = parked();
    const stale = decideReprice(store, userId, order.id, "accept", at, mugAt(2299));
    expect(stale).toMatchObject({
      ok: false,
      error: "REPRICE_CONFIRMATION_REQUIRED",
      pendingReprice: { deltaCents: 800, currentSubtotalCents: 4598 },
    });
    expect(store.read().orders[0].totalCents).toBe(3798);
    const decided = decideReprice(store, userId, order.id, "accept", at, mugAt(2299));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.totalCents).toBe(4598);
  });

  it("accepting after prices fall back applies the lower price", () => {
    const { store, userId, order, at } = parked();
    const decided = decideReprice(store, userId, order.id, "accept", at, mugAt(1799));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.totalCents).toBe(3598);
    expect(decided.order.priceLock).toMatchObject({ status: "CONFIRMED", priceDropCents: 200 });
  });

  it("a capture retry after prices fall back to the locked price proceeds", () => {
    const { store, order, at } = parked();
    const higher = capture(store, order.id, at, mugAt(2199));
    expect(higher).toMatchObject({ ok: false, pendingReprice: { deltaCents: 600 } });
    const captured = capture(store, order.id, at, mugAt(1899));
    if (!captured.ok) throw new Error("capture failed");
    expect(captured.order.status).toBe("PAID");
    expect(captured.order.priceLock).toMatchObject({ status: "HONORED", pendingReprice: null });
  });

  it("declining cancels, releases the hold and gift-card share, and blocks capture", () => {
    const { store, userId } = setup();
    const issued = issueGiftCard(store, { amountCents: 2000, code: "GIFT-LOCK-1" }, T0);
    if (!issued.ok) throw new Error("issue failed");
    const order = checkoutMugs(store, userId, "k1", { giftCardCode: "GIFT-LOCK-1" });
    expect(order.pricing).toMatchObject({ giftCardCents: 2000, cardCents: 1798 });
    const at = new Date(T0.getTime() + 6 * MIN);
    capture(store, order.id, at, mugAt(2099));
    const decided = decideReprice(store, userId, order.id, "decline", at, mugAt(2099));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.status).toBe("CANCELED");
    expect(decided.order.reservation?.status).toBe("EXPIRED");
    expect(decided.order.priceLock?.status).toBe("DECLINED");
    expect(giftCardBalance(store, "GIFT-LOCK-1", at)).toMatchObject({ ok: true, card: { balanceCents: 2000 } });
    expect(capture(store, order.id, at, mugAt(2099))).toMatchObject({ ok: false, error: "INVALID_TRANSITION" });
    expect(decideReprice(store, userId, order.id, "accept", at, mugAt(2099))).toMatchObject({
      ok: false,
      error: "NO_REPRICE_PENDING",
    });
  });

  it("only the owner may decide, and only while a reprice is pending", () => {
    const { store, userId, order, at } = parked();
    expect(decideReprice(store, "usr_other", order.id, "accept", at, mugAt(2099))).toMatchObject({
      ok: false,
      error: "NOT_OWNED",
    });
    expect(decideReprice(store, userId, "ord_missing", "accept", at, mugAt(2099))).toMatchObject({
      ok: false,
      error: "UNKNOWN_ORDER",
    });
    const fresh = checkoutMugs(store, userId, "k2");
    expect(decideReprice(store, userId, fresh.id, "accept", at, mugAt(2099))).toMatchObject({
      ok: false,
      error: "NO_REPRICE_PENDING",
    });
  });
});

describe("price lock composition", () => {
  it("charges a confirmed increase to the card; a drop below the gift share credits the excess back", () => {
    const { store, userId } = setup();
    issueGiftCard(store, { amountCents: 2000, code: "GIFT-LOCK-2" }, T0);
    const order = checkoutMugs(store, userId, "k1", { giftCardCode: "GIFT-LOCK-2" });
    const at = new Date(T0.getTime() + 6 * MIN);
    capture(store, order.id, at, mugAt(2099));
    const decided = decideReprice(store, userId, order.id, "accept", at, mugAt(2099));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.pricing).toMatchObject({ totalCents: 4198, giftCardCents: 2000, cardCents: 2198 });

    const drop = setup();
    issueGiftCard(drop.store, { amountCents: 3500, code: "GIFT-LOCK-3" }, T0);
    const dropOrder = checkoutMugs(drop.store, drop.userId, "k1", { giftCardCode: "GIFT-LOCK-3" });
    expect(dropOrder.pricing).toMatchObject({ giftCardCents: 3500, cardCents: 298 });
    const captured = capture(drop.store, dropOrder.id, at, mugAt(1499));
    if (!captured.ok) throw new Error("capture failed");
    expect(captured.order.pricing).toMatchObject({ totalCents: 2998, giftCardCents: 2998, cardCents: 0 });
    expect(giftCardBalance(drop.store, "GIFT-LOCK-3", at)).toMatchObject({ ok: true, card: { balanceCents: 502 } });
  });

  it("keeps promo discount, tax, and shipping frozen at their locked amounts", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId, "k1", { promoCode: "WELCOME10", region: "CA" });
    const locked = { ...order.pricing };
    const at = new Date(T0.getTime() + 6 * MIN);
    capture(store, order.id, at, mugAt(2099));
    const decided = decideReprice(store, userId, order.id, "accept", at, mugAt(2099));
    if (!decided.ok) throw new Error("decide failed");
    expect(decided.order.pricing.discountCents).toBe(locked.discountCents);
    expect(decided.order.pricing.taxCents).toBe(locked.taxCents);
    expect(decided.order.pricing.shippingCents).toBe(locked.shippingCents);
    expect(decided.order.pricing.totalCents).toBe(locked.totalCents + 400);
    const lineSum = decided.order.pricing.lines.reduce((sum, l) => sum + l.totalCents, 0);
    expect(lineSum).toBe(decided.order.pricing.totalCents);
  });

  it("fails closed on a malformed price feed and changes nothing", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    const at = new Date(T0.getTime() + 6 * MIN);
    for (const feed of [{}, mugAt(-1), mugAt(2099.5)]) {
      expect(capture(store, order.id, at, feed)).toMatchObject({ ok: false, error: "PRICE_FEED_MALFORMED" });
    }
    const stored = store.read().orders[0];
    expect(stored.status).toBe("PENDING");
    expect(stored.priceLock?.status).toBe("ACTIVE");
    expect(stored.totalCents).toBe(3798);
  });

  it("reservation expiry outranks the price lock for capture and consent", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId, "k1", { reservationTtlMs: 6 * MIN });
    const at = new Date(T0.getTime() + 6 * MIN);
    expect(capture(store, order.id, at, mugAt(2099))).toMatchObject({ ok: false, error: "INVALID_TRANSITION" });
    expect(store.read().orders[0].status).toBe("EXPIRED");

    const second = setup();
    const parkedOrder = checkoutMugs(second.store, second.userId, "k1", { reservationTtlMs: 6 * MIN });
    capture(second.store, parkedOrder.id, new Date(T0.getTime() + 5 * MIN + 30_000), mugAt(2099));
    expect(decideReprice(second.store, second.userId, parkedOrder.id, "accept", at, mugAt(2099))).toMatchObject({
      ok: false,
      error: "ORDER_EXPIRED",
    });
    expect(second.store.read().orders[0].status).toBe("EXPIRED");
  });

  it("the fraud-review gate runs before price-lock evaluation", () => {
    const { store, userId } = setup();
    let heldId = "";
    for (let i = 0; i < 4; i++) {
      const result = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], `f${i}`, T0, {
        fraudSignals: { cardFingerprint: `card_${i}`, shippingAddressKey: `addr_${i}`, deviceId: `dev_${i}` },
      });
      if (!result.ok) throw new Error("checkout failed");
      heldId = result.order.id;
    }
    const result = capture(store, heldId, new Date(T0.getTime() + 6 * MIN), mugAt(2099));
    expect(result).toMatchObject({ ok: false, error: "FRAUD_REVIEW_PENDING" });
    const held = store.read().orders.find((o) => o.id === heldId);
    expect(held?.priceLock?.status).toBe("ACTIVE");
    expect(held?.priceLock?.pendingReprice).toBeNull();
  });

  it("legacy orders without a lock capture at their recorded total", () => {
    const { store, userId } = setup();
    const order = checkoutMugs(store, userId);
    store.update((data) => {
      data.orders[0].priceLock = null;
    });
    const result = capture(store, order.id, new Date(T0.getTime() + 6 * MIN), mugAt(9999));
    if (!result.ok) throw new Error("capture failed");
    expect(result.order.totalCents).toBe(3798);
  });
});
