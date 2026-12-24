import type { JsonStore } from "./store";
import type { Fulfillment, FulfillmentStatus, Order } from "./types";

/**
 * Order fulfillment lifecycle, deliberately separate from the payment
 * status: an order can be PARTIALLY_REFUNDED and SHIPPED at the same time,
 * and neither axis overwrites the other.
 *
 *   UNFULFILLED --(start picking)--> FULFILLING --(carrier + tracking)-->
 *   SHIPPED --(delivery confirmed)--> DELIVERED
 *
 * Rules: fulfillment only starts on a captured order (PAID or
 * PARTIALLY_REFUNDED); shipping requires a carrier and a tracking number;
 * a fully refunded order can no longer ship (nothing should leave the
 * warehouse), but a parcel already shipped can still be marked delivered
 * after a refund. Every transition appends a timestamped history event.
 *
 * Refund interplay: refunds issued before shipping are direct refunds;
 * refunds issued once the parcel has shipped (SHIPPED or DELIVERED) are
 * flagged `returnPath` on the ledger entry, because the goods are with the
 * carrier/customer and the money movement is tied to a return. The flag is
 * derived at refund time from this state (see lib/checkout.ts).
 *
 * Honest boundary: in-memory/JSON demo state with no real carrier
 * integration — tracking numbers are recorded, never validated against a
 * carrier API.
 */
export const FULFILLMENT_TRANSITIONS: Record<FulfillmentStatus, FulfillmentStatus[]> = {
  UNFULFILLED: ["FULFILLING"],
  FULFILLING: ["SHIPPED"],
  SHIPPED: ["DELIVERED"],
  DELIVERED: [],
};

/** Ordered progress stages shown to the customer (UNFULFILLED is step 0). */
export const FULFILLMENT_STAGES: readonly FulfillmentStatus[] = ["FULFILLING", "SHIPPED", "DELIVERED"];

export function initialFulfillment(): Fulfillment {
  return { status: "UNFULFILLED", carrier: null, trackingNumber: null, shippedAt: null, deliveredAt: null, history: [] };
}

/** Whether a refund issued right now goes through the return path. */
export function refundRequiresReturn(order: Order): boolean {
  const status = order.fulfillment?.status ?? "UNFULFILLED";
  return status === "SHIPPED" || status === "DELIVERED";
}

export interface FulfillmentProgress {
  status: FulfillmentStatus;
  /** Completed stages, 0..3 (FULFILLING=1, SHIPPED=2, DELIVERED=3). */
  step: number;
  totalSteps: number;
  carrier: string | null;
  trackingNumber: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
}

/** Customer-facing progress derived from the fulfillment record. */
export function fulfillmentProgress(order: Order): FulfillmentProgress {
  const f = order.fulfillment ?? initialFulfillment();
  const step = f.status === "UNFULFILLED" ? 0 : FULFILLMENT_STAGES.indexOf(f.status) + 1;
  return {
    status: f.status,
    step,
    totalSteps: FULFILLMENT_STAGES.length,
    carrier: f.carrier,
    trackingNumber: f.trackingNumber,
    shippedAt: f.shippedAt,
    deliveredAt: f.deliveredAt,
  };
}

export type FulfillmentInput =
  | { to: "FULFILLING" }
  | { to: "SHIPPED"; carrier: string; trackingNumber: string }
  | { to: "DELIVERED" };

export type FulfillmentResult =
  | { ok: true; order: Order; progress: FulfillmentProgress }
  | { ok: false; error: "UNKNOWN_ORDER" | "NOT_OWNED" }
  | { ok: false; error: "INVALID_TRANSITION"; from: FulfillmentStatus; to: string }
  | { ok: false; error: "ORDER_NOT_PAID" | "ORDER_REFUNDED"; paymentStatus: Order["status"] }
  | { ok: false; error: "MISSING_CARRIER" | "MISSING_TRACKING_NUMBER" | "INVALID_TRACKING_NUMBER" };

const TRACKING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/;

/**
 * Advance one order's fulfillment by exactly one legal step. Skip-level
 * jumps (UNFULFILLED → SHIPPED, FULFILLING → DELIVERED), repeats, and
 * backwards moves are rejected by name with the from/to pair.
 */
export function advanceFulfillment(
  store: JsonStore,
  userId: string,
  orderId: string,
  input: FulfillmentInput,
  now = new Date(),
): FulfillmentResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    if (!order.fulfillment) order.fulfillment = initialFulfillment();
    const from = order.fulfillment.status;
    if (!FULFILLMENT_TRANSITIONS[from].includes(input.to)) {
      return { ok: false, error: "INVALID_TRANSITION", from, to: input.to } as const;
    }
    if (input.to === "FULFILLING" && order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      return { ok: false, error: "ORDER_NOT_PAID", paymentStatus: order.status } as const;
    }
    if (input.to === "SHIPPED") {
      if (order.status === "REFUNDED") {
        return { ok: false, error: "ORDER_REFUNDED", paymentStatus: order.status } as const;
      }
      const carrier = input.carrier?.trim() ?? "";
      if (!carrier) return { ok: false, error: "MISSING_CARRIER" } as const;
      const trackingNumber = input.trackingNumber?.trim() ?? "";
      if (!trackingNumber) return { ok: false, error: "MISSING_TRACKING_NUMBER" } as const;
      if (!TRACKING_PATTERN.test(trackingNumber)) {
        return { ok: false, error: "INVALID_TRACKING_NUMBER" } as const;
      }
      order.fulfillment.carrier = carrier;
      order.fulfillment.trackingNumber = trackingNumber;
      order.fulfillment.shippedAt = now.toISOString();
    }
    if (input.to === "DELIVERED") order.fulfillment.deliveredAt = now.toISOString();
    order.fulfillment.status = input.to;
    order.fulfillment.history.push({ status: input.to, at: now.toISOString() });
    order.updatedAt = now.toISOString();
    return { ok: true, order, progress: fulfillmentProgress(order) } as const;
  });
}
