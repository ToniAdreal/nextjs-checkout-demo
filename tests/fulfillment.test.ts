import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import { applyPspCallback, createCheckout, createRefund, refundOrder, signCallback } from "@/lib/checkout";
import { advanceFulfillment, fulfillmentProgress, refundRequiresReturn } from "@/lib/fulfillment";
import { JsonStore } from "@/lib/store";
import type { Order } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-24T12:00:00.000Z");
const T1 = new Date("2026-12-24T13:00:00.000Z");
const T2 = new Date("2026-12-25T09:00:00.000Z");
const T3 = new Date("2026-12-27T15:30:00.000Z");

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function pendingOrder(store: JsonStore, userId: string): Order {
  const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 2 }], "fulfill-setup", T0);
  if (!created.ok) throw new Error("setup failed");
  return created.order;
}

function paidOrder(store: JsonStore, userId: string): Order {
  const order = pendingOrder(store, userId);
  const body = JSON.stringify({ orderId: order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const captured = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!captured.ok) throw new Error("setup failed");
  return captured.order;
}

function shippedOrder(store: JsonStore, userId: string): Order {
  const order = paidOrder(store, userId);
  const picking = advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
  if (!picking.ok) throw new Error("setup failed");
  const shipped = advanceFulfillment(
    store,
    userId,
    order.id,
    { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-123456" },
    T2,
  );
  if (!shipped.ok) throw new Error("setup failed");
  return shipped.order;
}

describe("order fulfillment lifecycle", () => {
  it("walks PAID -> FULFILLING -> SHIPPED -> DELIVERED with tracking and timestamps", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    expect(order.fulfillment.status).toBe("UNFULFILLED");
    expect(fulfillmentProgress(order)).toMatchObject({ status: "UNFULFILLED", step: 0, totalSteps: 3 });

    const picking = advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
    expect(picking.ok).toBe(true);
    if (!picking.ok) return;
    expect(picking.progress).toMatchObject({ status: "FULFILLING", step: 1 });
    // Payment axis is untouched by fulfillment moves.
    expect(picking.order.status).toBe("PAID");

    const shipped = advanceFulfillment(
      store,
      userId,
      order.id,
      { to: "SHIPPED", carrier: " DemoPost ", trackingNumber: " DP-123456 " },
      T2,
    );
    expect(shipped.ok).toBe(true);
    if (!shipped.ok) return;
    expect(shipped.progress).toMatchObject({
      status: "SHIPPED",
      step: 2,
      carrier: "DemoPost",
      trackingNumber: "DP-123456",
      shippedAt: T2.toISOString(),
      deliveredAt: null,
    });

    const delivered = advanceFulfillment(store, userId, order.id, { to: "DELIVERED" }, T3);
    expect(delivered.ok).toBe(true);
    if (!delivered.ok) return;
    expect(delivered.progress).toMatchObject({ status: "DELIVERED", step: 3, deliveredAt: T3.toISOString() });
    expect(delivered.order.fulfillment.history).toEqual([
      { status: "FULFILLING", at: T1.toISOString() },
      { status: "SHIPPED", at: T2.toISOString() },
      { status: "DELIVERED", at: T3.toISOString() },
    ]);
  });

  it("rejects skip-level, repeat, and backwards transitions by name", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    expect(
      advanceFulfillment(store, userId, order.id, { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-1" }, T1),
    ).toEqual({ ok: false, error: "INVALID_TRANSITION", from: "UNFULFILLED", to: "SHIPPED" });
    expect(advanceFulfillment(store, userId, order.id, { to: "DELIVERED" }, T1)).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "UNFULFILLED",
      to: "DELIVERED",
    });

    advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
    expect(advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1)).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "FULFILLING",
      to: "FULFILLING",
    });
    expect(advanceFulfillment(store, userId, order.id, { to: "DELIVERED" }, T1)).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "FULFILLING",
      to: "DELIVERED",
    });
  });

  it("refuses to start fulfillment before capture", () => {
    const { store, userId } = setup();
    const order = pendingOrder(store, userId);
    expect(advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1)).toEqual({
      ok: false,
      error: "ORDER_NOT_PAID",
      paymentStatus: "PENDING",
    });
  });

  it("requires carrier and a well-formed tracking number to ship", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
    expect(
      advanceFulfillment(store, userId, order.id, { to: "SHIPPED", carrier: "  ", trackingNumber: "DP-123456" }, T2),
    ).toEqual({ ok: false, error: "MISSING_CARRIER" });
    expect(
      advanceFulfillment(store, userId, order.id, { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "" }, T2),
    ).toEqual({ ok: false, error: "MISSING_TRACKING_NUMBER" });
    expect(
      advanceFulfillment(store, userId, order.id, { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "x!" }, T2),
    ).toEqual({ ok: false, error: "INVALID_TRACKING_NUMBER" });
    // Failed attempts leave the order FULFILLING with no tracking recorded.
    const stored = store.read().orders.find((o) => o.id === order.id)!;
    expect(stored.fulfillment).toMatchObject({ status: "FULFILLING", carrier: null, trackingNumber: null });
  });

  it("checks ownership and existence", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    expect(advanceFulfillment(store, "usr_someone_else", order.id, { to: "FULFILLING" }, T1)).toEqual({
      ok: false,
      error: "NOT_OWNED",
    });
    expect(advanceFulfillment(store, userId, "ord_missing", { to: "FULFILLING" }, T1)).toEqual({
      ok: false,
      error: "UNKNOWN_ORDER",
    });
  });

  it("marks pre-shipment refunds direct and post-shipment refunds as return-path", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    expect(refundRequiresReturn(order)).toBe(false);
    const direct = createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 500, reason: "PRICE_ADJUSTMENT", idempotencyKey: "rf-direct" },
      T1,
    );
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(direct.refund.returnPath).toBe(false);

    advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
    advanceFulfillment(
      store,
      userId,
      order.id,
      { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-123456" },
      T2,
    );
    const shipped = store.read().orders.find((o) => o.id === order.id)!;
    expect(refundRequiresReturn(shipped)).toBe(true);
    const returned = createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "rf-return" },
      T3,
    );
    expect(returned.ok).toBe(true);
    if (!returned.ok) return;
    expect(returned.refund.returnPath).toBe(true);
    // The earlier direct entry is not rewritten by the later shipment.
    expect(returned.order.refunds[0].returnPath).toBe(false);
  });

  it("blocks shipping a fully refunded order but still allows delivery after a post-shipment refund", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId);
    advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T1);
    const refunded = refundOrder(store, userId, order.id, T1);
    expect(refunded.ok).toBe(true);
    expect(
      advanceFulfillment(store, userId, order.id, { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-123456" }, T2),
    ).toEqual({ ok: false, error: "ORDER_REFUNDED", paymentStatus: "REFUNDED" });

    const second = setup();
    const shipped = shippedOrder(second.store, second.userId);
    const full = refundOrder(second.store, second.userId, shipped.id, T2);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.refund.returnPath).toBe(true);
    const delivered = advanceFulfillment(second.store, second.userId, shipped.id, { to: "DELIVERED" }, T3);
    expect(delivered.ok).toBe(true);
    if (!delivered.ok) return;
    expect(delivered.order.status).toBe("REFUNDED");
    expect(delivered.progress.status).toBe("DELIVERED");
  });

  it("derives progress consistently at every stage", () => {
    const { store, userId } = setup();
    const order = shippedOrder(store, userId);
    const progress = fulfillmentProgress(order);
    expect(progress.step).toBe(2);
    expect(progress.totalSteps).toBe(3);
    expect(progress.carrier).toBe("DemoPost");
    expect(progress.trackingNumber).toBe("DP-123456");
  });
});
