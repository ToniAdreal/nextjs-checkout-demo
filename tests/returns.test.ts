import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  createRefund,
  inventorySnapshot,
  refundedQuantity,
  signCallback,
} from "@/lib/checkout";
import { advanceFulfillment } from "@/lib/fulfillment";
import {
  advanceReturn,
  createReturn,
  returnableQuantity,
  returnsForOrder,
  returnsForUser,
} from "@/lib/returns";
import { JsonStore } from "@/lib/store";
import type { Order, ReturnRequest } from "@/lib/types";

const SECRET = "test-psp-secret";
const T0 = new Date("2026-12-24T12:00:00.000Z");
const DELIVERED = new Date("2026-12-27T15:30:00.000Z");
const WINDOW_END = new Date("2027-01-26T15:30:00.000Z"); // delivered + 30 days

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function paidOrder(store: JsonStore, userId: string, quantity = 3, key = "rma-setup"): Order {
  const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity }], key, T0);
  if (!created.ok) throw new Error("setup failed");
  const body = JSON.stringify({ orderId: created.order.id, event: "capture.succeeded", captureRef: "cap_1" });
  const captured = applyPspCallback(store, body, signCallback(body, SECRET), SECRET, T0);
  if (!captured.ok) throw new Error("setup failed");
  return captured.order;
}

function deliveredOrder(store: JsonStore, userId: string, quantity = 3, key = "rma-setup"): Order {
  const order = paidOrder(store, userId, quantity, key);
  advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T0);
  advanceFulfillment(
    store,
    userId,
    order.id,
    { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-123456" },
    T0,
  );
  const delivered = advanceFulfillment(store, userId, order.id, { to: "DELIVERED" }, DELIVERED);
  if (!delivered.ok) throw new Error("setup failed");
  return delivered.order;
}

function openReturn(
  store: JsonStore,
  userId: string,
  orderId: string,
  quantity = 1,
  key = "rma-key-1",
): ReturnRequest {
  const created = createReturn(
    store,
    userId,
    orderId,
    { lines: [{ productId: "sku-mug", quantity }], reasonCode: "CHANGED_MIND", idempotencyKey: key },
    DELIVERED,
  );
  if (!created.ok) throw new Error(`setup failed: ${created.error}`);
  return created.returnRequest;
}

function mugOnHand(store: JsonStore): number {
  return inventorySnapshot(store, DELIVERED).find((l) => l.productId === "sku-mug")!.onHand;
}

function walkToInspected(
  store: JsonStore,
  userId: string,
  orderId: string,
  rmaId: string,
  outcome: "RESTOCK" | "SCRAP",
) {
  advanceReturn(store, userId, orderId, rmaId, { to: "APPROVED" }, DELIVERED);
  advanceReturn(
    store,
    userId,
    orderId,
    rmaId,
    { to: "IN_TRANSIT", carrier: "DemoPost", trackingNumber: "RT-9999" },
    DELIVERED,
  );
  const inspected = advanceReturn(store, userId, orderId, rmaId, { to: "INSPECTED", outcome }, DELIVERED);
  if (!inspected.ok) throw new Error("setup failed");
  return inspected.returnRequest;
}

describe("returns RMA workflow", () => {
  it("walks REQUESTED -> APPROVED -> IN_TRANSIT -> INSPECTED -> REFUNDED and restocks", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    expect(mugOnHand(store)).toBe(9); // 12 seeded - 3 captured

    const rma = openReturn(store, userId, order.id, 1);
    expect(rma).toMatchObject({ status: "REQUESTED", windowEndsAt: WINDOW_END.toISOString() });
    walkToInspected(store, userId, order.id, rma.id, "RESTOCK");

    const settled = advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.returnRequest.status).toBe("REFUNDED");
    expect(settled.returnRequest.history.map((h) => h.status)).toEqual([
      "REQUESTED",
      "APPROVED",
      "IN_TRANSIT",
      "INSPECTED",
      "REFUNDED",
    ]);
    expect(settled.returnRequest.trackingNumber).toBe("RT-9999");
    expect(settled.refund).toMatchObject({
      amountCents: 1899,
      reason: "RETURN",
      returnPath: true,
      idempotencyKey: `rma:${rma.id}`,
    });
    expect(settled.refund!.lines).toEqual([
      { productId: "sku-mug", quantity: 1, amountCents: 1899 },
    ]);
    expect(settled.returnRequest.refundId).toBe(settled.refund!.id);
    expect(mugOnHand(store)).toBe(10);
    const after = store.read().orders.find((o) => o.id === order.id)!;
    expect(after.status).toBe("PARTIALLY_REFUNDED");
    expect(after.refunds).toHaveLength(1);
  });

  it("scraps damaged units: refund still issued, inventory never restocks", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 2);
    expect(mugOnHand(store)).toBe(10);

    const rma = openReturn(store, userId, order.id, 2);
    walkToInspected(store, userId, order.id, rma.id, "SCRAP");
    const settled = advanceReturn(store, userId, order.id, rma.id, { to: "SCRAPPED" }, DELIVERED);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.returnRequest.status).toBe("SCRAPPED");
    expect(settled.refund!.amountCents).toBe(3798);
    expect(settled.refund!.lines).toEqual([
      { productId: "sku-mug", quantity: 2, amountCents: 3798, restockedQuantity: 0 },
    ]);
    expect(mugOnHand(store)).toBe(10); // scrapped, not restocked
    const after = store.read().orders.find((o) => o.id === order.id)!;
    expect(after.status).toBe("REFUNDED");
    // Ledger still counts the units as returned for future quantity caps.
    expect(refundedQuantity(after, "sku-mug")).toBe(2);
    expect(returnableQuantity(after, store.read().returns, "sku-mug")).toBe(0);
  });

  it("accepts a request exactly at the window end and refuses one millisecond later", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    const atEnd = createReturn(
      store,
      userId,
      order.id,
      { lines: [{ productId: "sku-mug", quantity: 1 }], reasonCode: "WRONG_SIZE", idempotencyKey: "edge-1" },
      WINDOW_END,
    );
    expect(atEnd.ok).toBe(true);

    const late = createReturn(
      store,
      userId,
      order.id,
      { lines: [{ productId: "sku-mug", quantity: 1 }], reasonCode: "WRONG_SIZE", idempotencyKey: "edge-2" },
      new Date(WINDOW_END.getTime() + 1),
    );
    expect(late).toEqual({
      ok: false,
      error: "RETURN_WINDOW_EXPIRED",
      windowEndsAt: WINDOW_END.toISOString(),
    });
  });

  it("refuses returns before delivery and on non-refundable orders by name", () => {
    const { store, userId } = setup();
    const order = paidOrder(store, userId, 1);
    const input = {
      lines: [{ productId: "sku-mug", quantity: 1 }],
      reasonCode: "OTHER" as const,
      idempotencyKey: "early-1",
    };
    expect(createReturn(store, userId, order.id, input, DELIVERED)).toEqual({
      ok: false,
      error: "ORDER_NOT_DELIVERED",
      fulfillmentStatus: "UNFULFILLED",
    });
    advanceFulfillment(store, userId, order.id, { to: "FULFILLING" }, T0);
    advanceFulfillment(
      store,
      userId,
      order.id,
      { to: "SHIPPED", carrier: "DemoPost", trackingNumber: "DP-123456" },
      T0,
    );
    expect(createReturn(store, userId, order.id, input, DELIVERED)).toMatchObject({
      ok: false,
      error: "ORDER_NOT_DELIVERED",
      fulfillmentStatus: "SHIPPED",
    });
  });

  it("caps requested quantity at purchased minus refunded, merging duplicate lines", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    expect(
      createReturn(
        store,
        userId,
        order.id,
        {
          lines: [
            { productId: "sku-mug", quantity: 2 },
            { productId: "sku-mug", quantity: 2 },
          ],
          reasonCode: "OTHER",
          idempotencyKey: "over-1",
        },
        DELIVERED,
      ),
    ).toEqual({
      ok: false,
      error: "EXCEEDS_RETURNABLE_QUANTITY",
      productId: "sku-mug",
      requested: 4,
      returnableQuantity: 3,
    });

    // A direct line refund already returned one unit: only two remain.
    const refund = createRefund(
      store,
      userId,
      order.id,
      { kind: "lines", lines: [{ productId: "sku-mug", quantity: 1 }], reason: "RETURN", idempotencyKey: "direct-1" },
      DELIVERED,
    );
    expect(refund.ok).toBe(true);
    expect(
      createReturn(
        store,
        userId,
        order.id,
        { lines: [{ productId: "sku-mug", quantity: 3 }], reasonCode: "OTHER", idempotencyKey: "over-2" },
        DELIVERED,
      ),
    ).toMatchObject({ ok: false, error: "EXCEEDS_RETURNABLE_QUANTITY", returnableQuantity: 2 });
  });

  it("active RMAs claim their units; a rejected RMA releases the claim", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    const first = openReturn(store, userId, order.id, 2, "claim-1");

    expect(
      createReturn(
        store,
        userId,
        order.id,
        { lines: [{ productId: "sku-mug", quantity: 2 }], reasonCode: "OTHER", idempotencyKey: "claim-2" },
        DELIVERED,
      ),
    ).toMatchObject({ ok: false, error: "EXCEEDS_RETURNABLE_QUANTITY", returnableQuantity: 1 });

    const rejected = advanceReturn(store, userId, order.id, first.id, { to: "REJECTED", note: "no receipt" }, DELIVERED);
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejected.returnRequest).toMatchObject({ status: "REJECTED", decisionNote: "no receipt" });

    const second = createReturn(
      store,
      userId,
      order.id,
      { lines: [{ productId: "sku-mug", quantity: 3 }], reasonCode: "OTHER", idempotencyKey: "claim-3" },
      DELIVERED,
    );
    expect(second.ok).toBe(true);
  });

  it("rejects skip-level, repeat, and backwards transitions by name", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 1);
    const rma = openReturn(store, userId, order.id, 1);
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "IN_TRANSIT" }, DELIVERED)).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "REQUESTED",
      to: "IN_TRANSIT",
    });
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED)).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "REQUESTED",
    });
    advanceReturn(store, userId, order.id, rma.id, { to: "APPROVED" }, DELIVERED);
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "APPROVED" }, DELIVERED)).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "APPROVED",
      to: "APPROVED",
    });
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "REJECTED" }, DELIVERED)).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "APPROVED",
    });
  });

  it("settlement must match the inspection verdict", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 1);
    const rma = openReturn(store, userId, order.id, 1);
    advanceReturn(store, userId, order.id, rma.id, { to: "APPROVED" }, DELIVERED);
    advanceReturn(store, userId, order.id, rma.id, { to: "IN_TRANSIT" }, DELIVERED);
    expect(
      advanceReturn(
        store,
        userId,
        order.id,
        rma.id,
        { to: "INSPECTED", outcome: "MAYBE" as "RESTOCK" },
        DELIVERED,
      ),
    ).toEqual({ ok: false, error: "INVALID_INSPECTION_OUTCOME" });
    advanceReturn(store, userId, order.id, rma.id, { to: "INSPECTED", outcome: "SCRAP", note: "cracked" }, DELIVERED);
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED)).toEqual({
      ok: false,
      error: "INSPECTION_OUTCOME_MISMATCH",
      outcome: "SCRAP",
      to: "REFUNDED",
    });
    const settled = advanceReturn(store, userId, order.id, rma.id, { to: "SCRAPPED" }, DELIVERED);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.returnRequest.inspection).toMatchObject({ outcome: "SCRAP", note: "cracked" });
  });

  it("create is idempotent on the client key and rejects key reuse for a different request", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    const first = openReturn(store, userId, order.id, 1, "same-key");
    const replay = createReturn(
      store,
      userId,
      order.id,
      { lines: [{ productId: "sku-mug", quantity: 1 }], reasonCode: "CHANGED_MIND", idempotencyKey: "same-key" },
      DELIVERED,
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.replayed).toBe(true);
    expect(replay.returnRequest.id).toBe(first.id);
    expect(store.read().returns).toHaveLength(1);

    expect(
      createReturn(
        store,
        userId,
        order.id,
        { lines: [{ productId: "sku-mug", quantity: 2 }], reasonCode: "CHANGED_MIND", idempotencyKey: "same-key" },
        DELIVERED,
      ),
    ).toEqual({ ok: false, error: "IDEMPOTENCY_KEY_REUSED" });
  });

  it("settling twice refunds and restocks exactly once", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 2);
    const rma = openReturn(store, userId, order.id, 1);
    walkToInspected(store, userId, order.id, rma.id, "RESTOCK");
    const first = advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED);
    expect(first.ok).toBe(true);
    expect(mugOnHand(store)).toBe(11);

    const replay = advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED);
    expect(replay.ok).toBe(true);
    if (!replay.ok || !first.ok) return;
    expect(replay.replayed).toBe(true);
    expect(replay.refund!.id).toBe(first.refund!.id);
    expect(mugOnHand(store)).toBe(11);
    expect(store.read().orders.find((o) => o.id === order.id)!.refunds).toHaveLength(1);
    // The other terminal state is not a replay.
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "SCRAPPED" }, DELIVERED)).toMatchObject({
      ok: false,
      error: "INVALID_TRANSITION",
      from: "REFUNDED",
    });
  });

  it("a refused ledger settlement leaves the RMA INSPECTED and retryable", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 2); // 3798 captured
    // An amount refund consumes most of the money without returning goods.
    const amount = createRefund(
      store,
      userId,
      order.id,
      { kind: "amount", amountCents: 3000, reason: "PRICE_ADJUSTMENT", idempotencyKey: "amt-1" },
      DELIVERED,
    );
    expect(amount.ok).toBe(true);
    const rma = openReturn(store, userId, order.id, 1); // worth 1899 > 798 left
    walkToInspected(store, userId, order.id, rma.id, "RESTOCK");
    expect(advanceReturn(store, userId, order.id, rma.id, { to: "REFUNDED" }, DELIVERED)).toEqual({
      ok: false,
      error: "REFUND_FAILED",
      refundError: "EXCEEDS_REFUNDABLE",
    });
    const after = store.read().returns.find((r) => r.id === rma.id)!;
    expect(after.status).toBe("INSPECTED");
    expect(after.refundId).toBeNull();
    expect(store.read().orders.find((o) => o.id === order.id)!.refunds).toHaveLength(1);
  });

  it("maps defective returns to a DAMAGED ledger reason", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 1);
    const created = createReturn(
      store,
      userId,
      order.id,
      { lines: [{ productId: "sku-mug", quantity: 1 }], reasonCode: "DEFECTIVE", idempotencyKey: "def-1" },
      DELIVERED,
    );
    if (!created.ok) throw new Error("setup failed");
    walkToInspected(store, userId, order.id, created.returnRequest.id, "SCRAP");
    const settled = advanceReturn(store, userId, order.id, created.returnRequest.id, { to: "SCRAPPED" }, DELIVERED);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.refund!.reason).toBe("DAMAGED");
  });

  it("validates return shipping tracking as a carrier/tracking pair", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 1);
    const rma = openReturn(store, userId, order.id, 1);
    advanceReturn(store, userId, order.id, rma.id, { to: "APPROVED" }, DELIVERED);
    expect(
      advanceReturn(store, userId, order.id, rma.id, { to: "IN_TRANSIT", trackingNumber: "RT-1" }, DELIVERED),
    ).toEqual({ ok: false, error: "MISSING_CARRIER" });
    expect(
      advanceReturn(store, userId, order.id, rma.id, { to: "IN_TRANSIT", carrier: "DemoPost" }, DELIVERED),
    ).toEqual({ ok: false, error: "MISSING_TRACKING_NUMBER" });
    expect(
      advanceReturn(
        store,
        userId,
        order.id,
        rma.id,
        { to: "IN_TRANSIT", carrier: "DemoPost", trackingNumber: "x" },
        DELIVERED,
      ),
    ).toEqual({ ok: false, error: "INVALID_TRACKING_NUMBER" });
    // No tracking at all is allowed (drop-off returns).
    const shipped = advanceReturn(store, userId, order.id, rma.id, { to: "IN_TRANSIT" }, DELIVERED);
    expect(shipped.ok).toBe(true);
  });

  it("fails closed on malformed requests and foreign orders", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 2);
    const base = { lines: [{ productId: "sku-mug", quantity: 1 }], reasonCode: "OTHER" as const, idempotencyKey: "v-1" };
    expect(createReturn(store, userId, "ord_nope", base, DELIVERED)).toEqual({
      ok: false,
      error: "UNKNOWN_ORDER",
    });
    expect(createReturn(store, "usr_someone_else", order.id, base, DELIVERED)).toEqual({
      ok: false,
      error: "NOT_OWNED",
    });
    expect(createReturn(store, userId, order.id, { ...base, idempotencyKey: "" }, DELIVERED)).toEqual({
      ok: false,
      error: "MISSING_IDEMPOTENCY_KEY",
    });
    expect(createReturn(store, userId, order.id, { ...base, lines: [] }, DELIVERED)).toEqual({
      ok: false,
      error: "EMPTY_RETURN",
    });
    expect(
      createReturn(store, userId, order.id, { ...base, lines: [{ productId: "sku-backpack", quantity: 1 }] }, DELIVERED),
    ).toEqual({ ok: false, error: "UNKNOWN_LINE" });
    expect(
      createReturn(store, userId, order.id, { ...base, lines: [{ productId: "sku-mug", quantity: 0 }] }, DELIVERED),
    ).toEqual({ ok: false, error: "INVALID_QUANTITY" });
    expect(
      createReturn(
        store,
        userId,
        order.id,
        { ...base, reasonCode: "BORED" as "OTHER" },
        DELIVERED,
      ),
    ).toEqual({ ok: false, error: "INVALID_RETURN_REASON" });
    expect(advanceReturn(store, userId, order.id, "rma_nope", { to: "APPROVED" }, DELIVERED)).toEqual({
      ok: false,
      error: "UNKNOWN_RETURN",
    });
    expect(store.read().returns).toHaveLength(0);
  });

  it("lists returns per order and per user with owner isolation", () => {
    const { store, userId } = setup();
    const order = deliveredOrder(store, userId, 3);
    openReturn(store, userId, order.id, 1, "list-1");
    openReturn(store, userId, order.id, 1, "list-2");
    expect(returnsForOrder(store, userId, order.id)).toHaveLength(2);
    expect(returnsForOrder(store, "usr_someone_else", order.id)).toEqual([]);
    expect(returnsForUser(store, userId)).toHaveLength(2);
    expect(returnsForUser(store, "usr_someone_else")).toEqual([]);
  });

  it("stores written before returns existed load with an empty RMA list", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "checkout-returns-"));
    const file = path.join(dir, "store.json");
    writeFileSync(file, JSON.stringify({ users: [], sessions: [], orders: [], giftCards: [], inventory: {}, wishlists: {} }));
    const store = new JsonStore(file);
    expect(store.read().returns).toEqual([]);
  });
});
