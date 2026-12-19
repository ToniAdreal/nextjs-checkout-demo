import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { findProduct } from "./products";
import type { JsonStore } from "./store";
import type { CartItem, Order, OrderLine } from "./types";

/**
 * Order lifecycle: PENDING --(PSP capture callback)--> PAID --(refund)--> REFUNDED.
 * The mock PSP never moves real money; capture/refund references are local
 * identifiers standing in for a provider's transaction ids.
 */
export const TRANSITIONS: Record<Order["status"], Order["status"][]> = {
  PENDING: ["PAID"],
  PAID: ["REFUNDED"],
  REFUNDED: [],
};

export type CheckoutResult =
  | { ok: true; order: Order; created: boolean }
  | { ok: false; error: "EMPTY_CART" | "UNKNOWN_PRODUCT" | "INVALID_QUANTITY" | "MISSING_IDEMPOTENCY_KEY" };

/**
 * Create a PENDING order from cart items. Prices are always taken from the
 * server-side catalog — client-supplied prices are never trusted. Replaying
 * the same idempotency key returns the existing order instead of duplicating.
 */
export function createCheckout(
  store: JsonStore,
  userId: string,
  items: CartItem[],
  idempotencyKey: string,
  now = new Date(),
): CheckoutResult {
  if (!idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!items.length) return { ok: false, error: "EMPTY_CART" };

  const existing = store.read().orders.find((o) => o.userId === userId && o.idempotencyKey === idempotencyKey);
  if (existing) return { ok: true, order: existing, created: false };

  const lines: OrderLine[] = [];
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      return { ok: false, error: "INVALID_QUANTITY" };
    }
    const product = findProduct(item.productId);
    if (!product) return { ok: false, error: "UNKNOWN_PRODUCT" };
    lines.push({ productId: product.id, name: product.name, unitPriceCents: product.priceCents, quantity: item.quantity });
  }

  const order: Order = {
    id: `ord_${randomBytes(8).toString("hex")}`,
    userId,
    lines,
    totalCents: lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0),
    status: "PENDING",
    idempotencyKey,
    captureRef: null,
    refundRef: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  store.update((data) => {
    data.orders.push(order);
  });
  return { ok: true, order, created: true };
}

export interface PspCallback {
  orderId: string;
  event: "capture.succeeded";
  captureRef: string;
}

/** HMAC-SHA256 signature over the raw callback body, `sha256=<hex>` form. */
export function signCallback(rawBody: string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

export function verifyCallbackSignature(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(signCallback(rawBody, secret));
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export type CallbackResult =
  | { ok: true; order: Order; applied: boolean }
  | { ok: false; error: "BAD_SIGNATURE" | "UNKNOWN_ORDER" | "INVALID_TRANSITION" | "MALFORMED" };

/**
 * Apply a signed PSP capture callback: PENDING → PAID. A duplicate callback
 * for an already-PAID order is acknowledged without re-applying (PSPs retry).
 */
export function applyPspCallback(
  store: JsonStore,
  rawBody: string,
  signature: string | null,
  secret: string,
  now = new Date(),
): CallbackResult {
  if (!verifyCallbackSignature(rawBody, signature, secret)) return { ok: false, error: "BAD_SIGNATURE" };
  let payload: PspCallback;
  try {
    payload = JSON.parse(rawBody) as PspCallback;
  } catch {
    return { ok: false, error: "MALFORMED" };
  }
  if (payload.event !== "capture.succeeded" || !payload.orderId || !payload.captureRef) {
    return { ok: false, error: "MALFORMED" };
  }
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === payload.orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.status === "PAID") return { ok: true, order, applied: false } as const;
    if (!TRANSITIONS[order.status].includes("PAID")) return { ok: false, error: "INVALID_TRANSITION" } as const;
    order.status = "PAID";
    order.captureRef = payload.captureRef;
    order.updatedAt = now.toISOString();
    return { ok: true, order, applied: true } as const;
  });
}

export type RefundResult =
  | { ok: true; order: Order }
  | { ok: false; error: "UNKNOWN_ORDER" | "NOT_OWNED" | "INVALID_TRANSITION" };

/** PAID → REFUNDED with a fresh mock-PSP refund reference. */
export function refundOrder(store: JsonStore, userId: string, orderId: string, now = new Date()): RefundResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    if (!TRANSITIONS[order.status].includes("REFUNDED")) return { ok: false, error: "INVALID_TRANSITION" } as const;
    order.status = "REFUNDED";
    order.refundRef = `re_${randomBytes(8).toString("hex")}`;
    order.updatedAt = now.toISOString();
    return { ok: true, order } as const;
  });
}

export function ordersForUser(store: JsonStore, userId: string): Order[] {
  return store
    .read()
    .orders.filter((o) => o.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Demo secret for PSP callbacks; override via env outside local demos. */
export function pspSecret(): string {
  return process.env.PSP_WEBHOOK_SECRET ?? "demo-psp-secret-change-me";
}
