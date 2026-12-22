import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  createRefund,
  expireReservations,
  refundableCapCents,
  refundableCents,
  refundedCents,
  refundOrder,
  signCallback,
} from "@/lib/checkout";
import { allocateCents, priceOrder, type PricingConfig } from "@/lib/pricing";
import { JsonStore } from "@/lib/store";
import type { Order, OrderLine } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-23T12:00:00.000Z");

const CONFIG: PricingConfig = {
  promos: [
    { code: "TEN", kind: "percent", percentOff: 10, minSubtotalCents: 2000, singleUsePerUser: true },
    { code: "FLAT500", kind: "fixed", amountCents: 500, minSubtotalCents: 5000 },
    { code: "OLD", kind: "percent", percentOff: 20, expiresAt: "2026-01-01T00:00:00.000Z" },
    { code: "CAP", kind: "fixed", amountCents: 99999 },
  ],
  taxRatesBps: { CA: 725, OR: 0 },
  shippingTiers: [
    { minCents: 0, feeCents: 599 },
    { minCents: 2500, feeCents: 399 },
  ],
  freeShippingThresholdCents: 7500,
  refundShipping: false,
};

// 3 mugs (1899) + 2 sticker packs (499) = 6695 cents.
const LINES: OrderLine[] = [
  { productId: "sku-mug", name: "Enamel Mug", unitPriceCents: 1899, quantity: 3 },
  { productId: "sku-sticker-pack", name: "Sticker Pack", unitPriceCents: 499, quantity: 2 },
];

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function pricedPaidOrder(store: JsonStore, userId: string, config: PricingConfig = CONFIG): Order {
  const created = createCheckout(
    store,
    userId,
    [
      { productId: "sku-mug", quantity: 3 },
      { productId: "sku-sticker-pack", quantity: 2 },
    ],
    "pricing-setup",
    T0,
    { promoCode: "TEN", region: "CA", pricing: config },
  );
  if (!created.ok) throw new Error("setup failed");
  const body = JSON.stringify({ orderId: created.order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const captured = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!captured.ok) throw new Error("setup failed");
  return captured.order;
}

describe("priceOrder", () => {
  it("percent promo, tax on the discounted subtotal, and shipping tier reconcile to the cent", () => {
    const result = priceOrder(LINES, CONFIG, { promoCode: "ten", region: "CA" }, T0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // discount round-half-up(6695 * 10%) = 670; tax round-half-up(6025 * 7.25%) = 437;
    // discounted 6025 sits in the 399 shipping tier.
    expect(result.pricing).toMatchObject({
      promoCode: "TEN",
      region: "CA",
      taxRateBps: 725,
      subtotalCents: 6695,
      discountCents: 670,
      taxCents: 437,
      shippingCents: 399,
      totalCents: 6861,
    });
    const lines = result.pricing.lines;
    expect(lines.reduce((s, l) => s + l.discountCents, 0)).toBe(670);
    expect(lines.reduce((s, l) => s + l.taxCents, 0)).toBe(437);
    expect(lines.reduce((s, l) => s + l.shippingCents, 0)).toBe(399);
    expect(lines.reduce((s, l) => s + l.totalCents, 0)).toBe(6861);
    // Largest-remainder allocations, hand-computed.
    expect(lines[0]).toMatchObject({ discountCents: 570, taxCents: 372 });
    expect(lines[1]).toMatchObject({ discountCents: 100, taxCents: 65 });
  });

  it("fixed promo applies and free shipping triggers at the exact threshold", () => {
    const backpack: OrderLine[] = [{ productId: "sku-backpack", name: "Day Backpack", unitPriceCents: 8900, quantity: 1 }];
    const result = priceOrder(backpack, CONFIG, { promoCode: "FLAT500", region: "OR" }, T0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pricing).toMatchObject({ discountCents: 500, taxCents: 0, shippingCents: 0, totalCents: 8400 });

    const at = priceOrder([{ productId: "x", name: "X", unitPriceCents: 7500, quantity: 1 }], CONFIG, { region: "OR" }, T0);
    const below = priceOrder([{ productId: "x", name: "X", unitPriceCents: 7499, quantity: 1 }], CONFIG, { region: "OR" }, T0);
    expect(at.ok && at.pricing.shippingCents).toBe(0);
    expect(below.ok && below.pricing.shippingCents).toBe(399);
  });

  it("shipping tiers step at their exact boundaries", () => {
    const fee = (cents: number) => {
      const r = priceOrder([{ productId: "x", name: "X", unitPriceCents: cents, quantity: 1 }], CONFIG, { region: "OR" }, T0);
      return r.ok ? r.pricing.shippingCents : -1;
    };
    expect(fee(2499)).toBe(599);
    expect(fee(2500)).toBe(399);
  });

  it("rejects unknown, expired, and below-minimum promos and unknown regions by name", () => {
    expect(priceOrder(LINES, CONFIG, { promoCode: "NOPE" }, T0)).toEqual({ ok: false, error: "UNKNOWN_PROMO" });
    expect(priceOrder(LINES, CONFIG, { promoCode: "OLD" }, T0)).toEqual({ ok: false, error: "PROMO_EXPIRED" });
    const small: OrderLine[] = [{ productId: "sku-notebook", name: "Field Notebook", unitPriceCents: 1299, quantity: 1 }];
    expect(priceOrder(small, CONFIG, { promoCode: "TEN" }, T0)).toEqual({
      ok: false,
      error: "PROMO_MIN_SUBTOTAL",
      minSubtotalCents: 2000,
      subtotalCents: 1299,
    });
    expect(priceOrder(LINES, CONFIG, { region: "ZZ" }, T0)).toEqual({ ok: false, error: "UNKNOWN_REGION" });
  });

  it("caps a fixed discount at the subtotal and rounds tax half-up once per order", () => {
    const capped = priceOrder(
      [{ productId: "sku-notebook", name: "Field Notebook", unitPriceCents: 1299, quantity: 1 }],
      CONFIG,
      { promoCode: "CAP", region: "OR" },
      T0,
    );
    expect(capped.ok && capped.pricing.discountCents).toBe(1299);
    expect(capped.ok && capped.pricing.totalCents).toBe(599); // shipping only

    const halfUp: PricingConfig = { ...CONFIG, promos: [], taxRatesBps: { CA: 500 } };
    const taxed = priceOrder([{ productId: "x", name: "X", unitPriceCents: 1050, quantity: 1 }], halfUp, { region: "CA" }, T0);
    expect(taxed.ok && taxed.pricing.taxCents).toBe(53); // 52.5 rounds up
  });

  it("allocateCents splits by largest remainder and always sums to the whole", () => {
    expect(allocateCents(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateCents(0, [5, 7])).toEqual([0, 0]);
    const parts = allocateCents(670, [5697, 998]);
    expect(parts).toEqual([570, 100]);
  });

  it("rejects a malformed injected pricing config", () => {
    const duplicate: PricingConfig = {
      ...CONFIG,
      promos: [
        { code: "TEN", kind: "percent", percentOff: 10 },
        { code: "ten", kind: "percent", percentOff: 5 },
      ],
    };
    expect(() => priceOrder(LINES, duplicate, {}, T0)).toThrow(RangeError);
    const badPercent: PricingConfig = { ...CONFIG, promos: [{ code: "ZERO", kind: "percent", percentOff: 0 }] };
    expect(() => priceOrder(LINES, badPercent, {}, T0)).toThrow(RangeError);
  });
});

describe("checkout with pricing", () => {
  it("persists the breakdown on the order and charges its total", () => {
    const { store, userId } = setup();
    const order = pricedPaidOrder(store, userId);
    expect(order.totalCents).toBe(6861);
    expect(order.pricing.totalCents).toBe(6861);
    expect(order.pricing.promoCode).toBe("TEN");
  });

  it("without pricing options the legacy subtotal-only total is kept", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "legacy", T0);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.order.totalCents).toBe(3798);
    expect(created.order.pricing).toMatchObject({ discountCents: 0, taxCents: 0, shippingCents: 0, totalCents: 3798 });
  });

  it("single-use promo: second redemption by the same user is refused, another user may redeem", () => {
    const { store, userId } = setup();
    const items = [{ productId: "sku-mug", quantity: 2 }];
    const first = createCheckout(store, userId, items, "promo-1", T0, { promoCode: "TEN", region: "CA", pricing: CONFIG });
    expect(first.ok).toBe(true);
    // Idempotent replay of the same checkout returns its own order, not an error.
    const replay = createCheckout(store, userId, items, "promo-1", T0, { promoCode: "TEN", region: "CA", pricing: CONFIG });
    expect(replay.ok && replay.created).toBe(false);

    const second = createCheckout(store, userId, items, "promo-2", T0, { promoCode: "TEN", region: "CA", pricing: CONFIG });
    expect(second).toEqual({ ok: false, error: "PROMO_ALREADY_USED" });

    const other = registerUser(store, "other@example.com", "password-123");
    if (!other.ok) throw new Error("setup failed");
    const theirs = createCheckout(store, other.user.id, items, "promo-3", T0, { promoCode: "TEN", region: "CA", pricing: CONFIG });
    expect(theirs.ok).toBe(true);
  });

  it("an expired order frees its single-use promo code", () => {
    const { store, userId } = setup();
    const items = [{ productId: "sku-mug", quantity: 2 }];
    const first = createCheckout(store, userId, items, "promo-ttl", T0, {
      promoCode: "TEN",
      region: "CA",
      pricing: CONFIG,
      reservationTtlMs: 1000,
    });
    expect(first.ok).toBe(true);
    expireReservations(store, new Date(T0.getTime() + 1000));
    const retry = createCheckout(store, userId, items, "promo-ttl-2", new Date(T0.getTime() + 1000), {
      promoCode: "TEN",
      region: "CA",
      pricing: CONFIG,
    });
    expect(retry.ok).toBe(true);
  });
});

describe("refund allocation against the breakdown", () => {
  it("line refunds return the allocated discount/tax share; shipping stays unless configured", () => {
    const { store, userId } = setup();
    const order = pricedPaidOrder(store, userId);
    // Charged 6861 including 399 shipping; default keeps shipping.
    expect(refundableCapCents(order)).toBe(6462);
    expect(refundableCents(order)).toBe(6462);

    // Mug line refundable: 5697 - 570 discount + 372 tax = 5499; one of
    // three units is exactly 1833.
    const one = createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "pr-1" },
      T0,
    );
    expect(one.ok).toBe(true);
    if (!one.ok) return;
    expect(one.refund.amountCents).toBe(1833);
    expect(one.order.status).toBe("PARTIALLY_REFUNDED");

    const settled = refundOrder(store, userId, order.id, T0);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.refund.amountCents).toBe(6462 - 1833);
    expect(settled.refund.lines.reduce((s, l) => s + l.amountCents, 0)).toBe(6462 - 1833);
    expect(refundedCents(settled.order)).toBe(6462);
    expect(settled.order.status).toBe("REFUNDED");
  });

  it("returning units one by one sums exactly to the line refundable total", () => {
    const { store, userId } = setup();
    const order = pricedPaidOrder(store, userId);
    let sum = 0;
    for (let i = 0; i < 3; i++) {
      const r = createRefund(
        store,
        userId,
        order.id,
        { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: `pr-unit-${i}` },
        T0,
      );
      expect(r.ok).toBe(true);
      if (r.ok) sum += r.refund.amountCents;
    }
    expect(sum).toBe(5499);
  });

  it("with refundShipping configured, a full refund returns the charged total", () => {
    const { store, userId } = setup();
    const order = pricedPaidOrder(store, userId, { ...CONFIG, refundShipping: true });
    expect(refundableCapCents(order)).toBe(6861);
    const settled = refundOrder(store, userId, order.id, T0);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.refund.amountCents).toBe(6861);
    expect(settled.refund.lines.reduce((s, l) => s + l.amountCents, 0)).toBe(6861);
    expect(settled.order.status).toBe("REFUNDED");
  });

  it("amount refunds cannot exceed the shipping-excluded cap", () => {
    const { store, userId } = setup();
    const order = pricedPaidOrder(store, userId);
    const tooMuch = createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 6463, reason: "OTHER", idempotencyKey: "pr-cap" },
      T0,
    );
    expect(tooMuch).toEqual({ ok: false, error: "EXCEEDS_REFUNDABLE", requestedCents: 6463, refundableCents: 6462 });
  });
});

describe("store migration", () => {
  it("orders written before pricing existed load with a synthesized breakdown", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "checkout-pricing-"));
    const file = path.join(dir, "store.json");
    writeFileSync(
      file,
      JSON.stringify({
        users: [],
        sessions: [],
        orders: [
          {
            id: "ord_old",
            userId: "usr_1",
            lines: [{ productId: "sku-mug", name: "Enamel Mug", unitPriceCents: 1899, quantity: 2 }],
            totalCents: 3798,
            status: "PAID",
            idempotencyKey: "old",
            captureRef: "cap_old",
            refundRef: null,
            refunds: [],
            reservation: null,
            createdAt: T0.toISOString(),
            updatedAt: T0.toISOString(),
          },
        ],
        inventory: {},
      }),
    );
    const store = new JsonStore(file);
    const order = store.read().orders[0];
    expect(order.pricing).toMatchObject({ subtotalCents: 3798, discountCents: 0, taxCents: 0, shippingCents: 0, totalCents: 3798 });
    expect(refundableCapCents(order)).toBe(3798);
  });
});
