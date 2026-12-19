import { describe, expect, it } from "vitest";
import { registerUser } from "@/lib/auth";
import {
  applyPspCallback,
  createCheckout,
  ordersForUser,
  refundOrder,
  signCallback,
  verifyCallbackSignature,
} from "@/lib/checkout";
import { JsonStore } from "@/lib/store";

const SECRET = "test-psp-secret";

function setup() {
  const store = new JsonStore(null);
  const registered = registerUser(store, "buyer@example.com", "password-123");
  if (!registered.ok) throw new Error("setup failed");
  return { store, userId: registered.user.id };
}

function captureBody(orderId: string, captureRef = "cap_123") {
  return JSON.stringify({ orderId, event: "capture.succeeded", captureRef });
}

describe("createCheckout", () => {
  it("prices lines from the server catalog and totals in cents", () => {
    const { store, userId } = setup();
    const result = createCheckout(
      store,
      userId,
      [
        { productId: "sku-mug", quantity: 2 },
        { productId: "sku-sticker-pack", quantity: 1 },
      ],
      "key-1",
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(true);
    expect(result.order.status).toBe("PENDING");
    expect(result.order.totalCents).toBe(1899 * 2 + 499);
    expect(result.order.lines[0].unitPriceCents).toBe(1899);
  });

  it("is idempotent: replaying the same key returns the same order", () => {
    const { store, userId } = setup();
    const first = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "key-dup");
    const second = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "key-dup");
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.created).toBe(false);
    expect(second.order.id).toBe(first.order.id);
    expect(ordersForUser(store, userId)).toHaveLength(1);
  });

  it("rejects empty carts, unknown products, bad quantities, and missing keys", () => {
    const { store, userId } = setup();
    expect(createCheckout(store, userId, [], "k")).toEqual({ ok: false, error: "EMPTY_CART" });
    expect(createCheckout(store, userId, [{ productId: "nope", quantity: 1 }], "k")).toEqual({
      ok: false,
      error: "UNKNOWN_PRODUCT",
    });
    expect(createCheckout(store, userId, [{ productId: "sku-mug", quantity: 0 }], "k")).toEqual({
      ok: false,
      error: "INVALID_QUANTITY",
    });
    expect(createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1.5 }], "k")).toEqual({
      ok: false,
      error: "INVALID_QUANTITY",
    });
    expect(createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "")).toEqual({
      ok: false,
      error: "MISSING_IDEMPOTENCY_KEY",
    });
  });
});

describe("PSP capture callback", () => {
  it("moves PENDING → PAID and records the capture reference", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-notebook", quantity: 1 }], "key-2");
    if (!created.ok) throw new Error("setup failed");
    const body = captureBody(created.order.id);
    const result = applyPspCallback(store, body, signCallback(body, SECRET), SECRET);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.applied).toBe(true);
    expect(result.order.status).toBe("PAID");
    expect(result.order.captureRef).toBe("cap_123");
  });

  it("acknowledges duplicate callbacks without re-applying", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-notebook", quantity: 1 }], "key-3");
    if (!created.ok) throw new Error("setup failed");
    const body = captureBody(created.order.id);
    const sig = signCallback(body, SECRET);
    expect(applyPspCallback(store, body, sig, SECRET).ok).toBe(true);
    const dup = applyPspCallback(store, body, sig, SECRET);
    expect(dup.ok).toBe(true);
    if (!dup.ok) return;
    expect(dup.applied).toBe(false);
    expect(dup.order.status).toBe("PAID");
  });

  it("rejects tampered bodies, wrong secrets, and missing signatures", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-notebook", quantity: 1 }], "key-4");
    if (!created.ok) throw new Error("setup failed");
    const body = captureBody(created.order.id);
    const sig = signCallback(body, SECRET);
    const tampered = captureBody(created.order.id, "cap_forged");
    expect(applyPspCallback(store, tampered, sig, SECRET)).toEqual({ ok: false, error: "BAD_SIGNATURE" });
    expect(applyPspCallback(store, body, signCallback(body, "other-secret"), SECRET)).toEqual({
      ok: false,
      error: "BAD_SIGNATURE",
    });
    expect(applyPspCallback(store, body, null, SECRET)).toEqual({ ok: false, error: "BAD_SIGNATURE" });
    expect(verifyCallbackSignature(body, sig, SECRET)).toBe(true);
    // The order must still be PENDING after every rejected callback.
    expect(ordersForUser(store, userId)[0].status).toBe("PENDING");
  });

  it("rejects unknown orders and malformed payloads", () => {
    const { store } = setup();
    const unknown = captureBody("ord_missing");
    expect(applyPspCallback(store, unknown, signCallback(unknown, SECRET), SECRET)).toEqual({
      ok: false,
      error: "UNKNOWN_ORDER",
    });
    const malformed = "{not json";
    expect(applyPspCallback(store, malformed, signCallback(malformed, SECRET), SECRET)).toEqual({
      ok: false,
      error: "MALFORMED",
    });
  });
});

describe("refunds", () => {
  it("moves PAID → REFUNDED with a refund reference", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-backpack", quantity: 1 }], "key-5");
    if (!created.ok) throw new Error("setup failed");
    const body = captureBody(created.order.id);
    applyPspCallback(store, body, signCallback(body, SECRET), SECRET);
    const refunded = refundOrder(store, userId, created.order.id);
    expect(refunded.ok).toBe(true);
    if (!refunded.ok) return;
    expect(refunded.order.status).toBe("REFUNDED");
    expect(refunded.order.refundRef).toMatch(/^re_/);
  });

  it("refuses to refund PENDING orders, other users' orders, and double refunds", () => {
    const { store, userId } = setup();
    const created = createCheckout(store, userId, [{ productId: "sku-mug", quantity: 1 }], "key-6");
    if (!created.ok) throw new Error("setup failed");
    expect(refundOrder(store, userId, created.order.id)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    expect(refundOrder(store, "usr_someone_else", created.order.id)).toEqual({ ok: false, error: "NOT_OWNED" });
    expect(refundOrder(store, userId, "ord_missing")).toEqual({ ok: false, error: "UNKNOWN_ORDER" });

    const body = captureBody(created.order.id);
    applyPspCallback(store, body, signCallback(body, SECRET), SECRET);
    expect(refundOrder(store, userId, created.order.id).ok).toBe(true);
    expect(refundOrder(store, userId, created.order.id)).toEqual({ ok: false, error: "INVALID_TRANSITION" });
    // A late capture callback must not resurrect a refunded order.
    expect(applyPspCallback(store, body, signCallback(body, SECRET), SECRET)).toEqual({
      ok: false,
      error: "INVALID_TRANSITION",
    });
  });
});
