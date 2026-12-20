import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  expireReservations,
  inventorySnapshot,
  ordersForUser,
  refundOrder,
  setInventoryLevel,
  signCallback,
} from "@/lib/checkout";
import { JsonStore } from "@/lib/store";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-20T12:00:00.000Z");

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function level(store: JsonStore, productId: string, now = T0) {
  const found = inventorySnapshot(store, now).find((l) => l.productId === productId);
  if (!found) throw new Error("missing level");
  return found;
}

function capture(store: JsonStore, orderId: string, now = T0) {
  const body = JSON.stringify({ orderId, event: "capture.succeeded", captureRef: "cap_1" });
  return applyPspCallback(store, body, signCallback(body, SECRET), SECRET, now);
}

describe("inventory reservations", () => {
  it("reserves stock at checkout and reports onHand/reserved/available", () => {
    const { store, userId } = setup();
    expect(level(store, "sku-mug")).toEqual({ productId: "sku-mug", onHand: 12, reserved: 0, available: 12 });
    const result = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 3 }], "inv-1", T0);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.order.reservation).toEqual({
      status: "ACTIVE",
      expiresAt: "2026-12-20T12:10:00.000Z",
    });
    expect(level(store, "sku-mug")).toEqual({ productId: "sku-mug", onHand: 12, reserved: 3, available: 9 });
  });

  it("rejects checkout beyond availability with named shortages and creates no order", () => {
    const { store, userId } = setup();
    setInventoryLevel(store, "sku-backpack", 2, T0);
    const result = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 3 }], "inv-2", T0);
    expect(result).toEqual({
      ok: false,
      error: "INSUFFICIENT_STOCK",
      shortages: [{ productId: "sku-backpack", requested: 3, available: 2 }],
    });
    expect(ordersForUser(store, userId, T0)).toHaveLength(0);
    expect(level(store, "sku-backpack", T0).reserved).toBe(0);
  });

  it("merges duplicate cart lines before the availability check", () => {
    const { store, userId } = setup();
    setInventoryLevel(store, "sku-mug", 3, T0);
    const result = createCheckout(
      store,
      userId,
      [
        { productId: "sku-mug", quantity: 2 },
        { productId: "sku-mug", quantity: 2 },
      ],
      "inv-3",
      T0,
    );
    expect(result.ok).toBe(false);
    if (result.ok || result.error !== "INSUFFICIENT_STOCK") return;
    expect(result.shortages).toEqual([{ productId: "sku-mug", requested: 4, available: 3 }]);
  });

  it("idempotent replay never double-reserves", () => {
    const { store, userId } = setup();
    const first = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "inv-4", T0);
    const second = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "inv-4", T0);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.created).toBe(false);
    expect(level(store, "sku-mug", T0).reserved).toBe(2);
  });

  it("expires the hold at the exact TTL instant, releasing stock and expiring the order", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "inv-5", T0, {
      reservationTtlMs: 60_000,
    });
    if (!created.ok) throw new Error("setup failed");
    const justBefore = new Date(T0.getTime() + 59_999);
    expect(expireReservations(store, justBefore)).toEqual([]);
    expect(level(store, "sku-mug", justBefore).reserved).toBe(2);

    const atExpiry = new Date(T0.getTime() + 60_000);
    expect(expireReservations(store, atExpiry)).toEqual([created.order.id]);
    expect(level(store, "sku-mug", atExpiry)).toEqual({ productId: "sku-mug", onHand: 12, reserved: 0, available: 12 });
    const [order] = ordersForUser(store, userId, atExpiry);
    expect(order.status).toBe("EXPIRED");
    expect(order.reservation?.status).toBe("EXPIRED");
    // Sweep is idempotent.
    expect(expireReservations(store, atExpiry)).toEqual([]);
  });

  it("released stock can be claimed by a later checkout in the same instant", () => {
    const { store, userId } = setup();
    setInventoryLevel(store, "sku-backpack", 1, T0);
    const first = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], "inv-6a", T0, {
      reservationTtlMs: 1000,
    });
    expect(first.ok).toBe(true);
    const blocked = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], "inv-6b", T0);
    expect(blocked.ok).toBe(false);
    const later = new Date(T0.getTime() + 1000);
    const claimed = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], "inv-6c", later);
    expect(claimed.ok).toBe(true);
  });

  it("capture converts the hold to a real deduction; duplicate capture does not double-deduct", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 3 }], "inv-7", T0);
    if (!created.ok) throw new Error("setup failed");
    expect(capture(store, created.order.id).ok).toBe(true);
    expect(level(store, "sku-mug", T0)).toEqual({ productId: "sku-mug", onHand: 9, reserved: 0, available: 9 });
    expect(ordersForUser(store, userId, T0)[0].reservation?.status).toBe("CONSUMED");
    const dup = capture(store, created.order.id);
    expect(dup.ok && !dup.applied).toBe(true);
    expect(level(store, "sku-mug", T0).onHand).toBe(9);
  });

  it("a capture arriving after expiry is rejected and deducts nothing", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "inv-8", T0, {
      reservationTtlMs: 5000,
    });
    if (!created.ok) throw new Error("setup failed");
    const late = new Date(T0.getTime() + 5000);
    expect(capture(store, created.order.id, late)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    expect(level(store, "sku-mug", late)).toEqual({ productId: "sku-mug", onHand: 12, reserved: 0, available: 12 });
    expect(ordersForUser(store, userId, late)[0].status).toBe("EXPIRED");
  });

  it("refund restocks exactly once", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 4 }], "inv-9", T0);
    if (!created.ok) throw new Error("setup failed");
    capture(store, created.order.id);
    expect(level(store, "sku-mug", T0).onHand).toBe(8);
    expect(refundOrder(store, userId, created.order.id, T0).ok).toBe(true);
    expect(level(store, "sku-mug", T0)).toEqual({ productId: "sku-mug", onHand: 12, reserved: 0, available: 12 });
    expect(refundOrder(store, userId, created.order.id, T0)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    expect(level(store, "sku-mug", T0).onHand).toBe(12);
  });

  it("N concurrent checkouts racing for the last unit produce exactly one order", async () => {
    const { store, userId } = setup();
    setInventoryLevel(store, "sku-backpack", 1, T0);
    // Each checkout runs through an async boundary first, so all ten are in
    // flight together; the synchronous critical section must still serialize
    // the check-and-reserve so only the first one claims the unit.
    const attempts = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        Promise.resolve().then(() =>
          createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], `race-${i}`, T0),
        ),
      ),
    );
    const winners = attempts.filter((r) => r.ok);
    const losers = attempts.filter((r) => !r.ok && r.error === "INSUFFICIENT_STOCK");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    expect(level(store, "sku-backpack", T0)).toEqual({ productId: "sku-backpack", onHand: 1, reserved: 1, available: 0 });
    expect(ordersForUser(store, userId, T0)).toHaveLength(1);
  });

  it("concurrent multi-unit races never oversell in aggregate", async () => {
    const { store, userId } = setup();
    setInventoryLevel(store, "sku-mug", 5, T0);
    const attempts = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        Promise.resolve().then(() =>
          createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], `bulk-${i}`, T0),
        ),
      ),
    );
    const winners = attempts.filter((r) => r.ok);
    expect(winners).toHaveLength(2); // 2+2 reserved, the fifth unit cannot cover a third pair
    const lvl = level(store, "sku-mug", T0);
    expect(lvl.reserved).toBe(4);
    expect(lvl.available).toBe(1);
    expect(lvl.reserved).toBeLessThanOrEqual(lvl.onHand);
  });

  it("setInventoryLevel refuses unknown products, bad levels, and levels below reserved", () => {
    const { store, userId } = setup();
    expect(setInventoryLevel(store, "nope", 1, T0)).toEqual({ ok: false, error: "UNKNOWN_PRODUCT" });
    expect(setInventoryLevel(store, "sku-mug", -1, T0)).toEqual({ ok: false, error: "INVALID_LEVEL" });
    expect(setInventoryLevel(store, "sku-mug", 1.5, T0)).toEqual({ ok: false, error: "INVALID_LEVEL" });
    createCheckout(store, userId, [{ productId: "sku-mug", quantity: 3 }], "inv-10", T0);
    expect(setInventoryLevel(store, "sku-mug", 2, T0)).toEqual({ ok: false, error: "BELOW_RESERVED" });
    expect(setInventoryLevel(store, "sku-mug", 3, T0).ok).toBe(true);
  });

  it("rejects a non-positive reservation TTL as a programmer error", () => {
    const { store, userId } = setup();
    expect(() =>
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "inv-11", T0, { reservationTtlMs: 0 }),
    ).toThrow(RangeError);
    expect(() =>
      createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "inv-11", T0, {
        reservationTtlMs: Number.NaN,
      }),
    ).toThrow(RangeError);
  });

  it("inventory persists across store reloads", () => {
    const { store, userId } = setup();
    createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "inv-12", T0);
    // Simulate persistence by round-tripping through JSON like the file store does.
    const raw = JSON.parse(JSON.stringify(store.read())) as { inventory: Record<string, number> };
    expect(raw.inventory["sku-mug"]).toBe(12);
  });
});
