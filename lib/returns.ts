import { randomBytes } from "node:crypto";
import { createRefund, refundedQuantity } from "./checkout";
import type { JsonStore } from "./store";
import type {
  Order,
  RefundEntry,
  RefundReason,
  ReturnLine,
  ReturnReasonCode,
  ReturnRequest,
  ReturnStatus,
} from "./types";

/**
 * Returns (RMA) workflow, the operational loop behind a return-path refund:
 *
 *   REQUESTED --(approve)--> APPROVED --(customer ships)--> IN_TRANSIT
 *   REQUESTED --(reject)---> REJECTED
 *   IN_TRANSIT --(inspect)--> INSPECTED --(settle)--> REFUNDED (restock)
 *                                                \-> SCRAPPED (no restock)
 *
 * Rules: only a DELIVERED order can be returned, and only inside the
 * return window (delivered-at + N days; a request exactly at the window
 * end is still accepted). Returnable quantity per line is purchased minus
 * already-refunded (refund ledger) minus units claimed by other active
 * RMAs, so two open requests can never claim the same unit twice; a
 * rejected RMA releases its claim. Inspection records a RESTOCK or SCRAP
 * verdict for the parcel; settlement must match it (RESTOCK settles to
 * REFUNDED, SCRAP to SCRAPPED) and issues the money through the existing
 * refund ledger under the deterministic idempotency key `rma:<id>` — a
 * scrapped parcel still refunds the customer, its units simply never go
 * back on the shelf (`restockedQuantity: 0` on the ledger lines).
 * Settling an already-settled RMA replays the original ledger entry.
 *
 * Honest boundary: mock PSP and no real carrier integration — return
 * tracking numbers are recorded, never validated against a carrier, and
 * no shipping label is generated.
 */
export const RETURN_TRANSITIONS: Record<ReturnStatus, ReturnStatus[]> = {
  REQUESTED: ["APPROVED", "REJECTED"],
  APPROVED: ["IN_TRANSIT"],
  REJECTED: [],
  IN_TRANSIT: ["INSPECTED"],
  INSPECTED: ["REFUNDED", "SCRAPPED"],
  REFUNDED: [],
  SCRAPPED: [],
};

/** Statuses that still claim their units against the returnable cap. */
export const ACTIVE_RETURN_STATUSES: readonly ReturnStatus[] = [
  "REQUESTED",
  "APPROVED",
  "IN_TRANSIT",
  "INSPECTED",
];

export const RETURN_REASON_CODES: readonly ReturnReasonCode[] = [
  "CHANGED_MIND",
  "WRONG_SIZE",
  "DEFECTIVE",
  "DAMAGED_IN_TRANSIT",
  "OTHER",
];

/** Default return window: 30 days after delivery. */
export const DEFAULT_RETURN_WINDOW_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const TRACKING_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/;

/** Window end for an order, or null when it has not been delivered. */
export function returnWindowEndsAt(order: Order, windowDays = DEFAULT_RETURN_WINDOW_DAYS): string | null {
  const deliveredAt = order.fulfillment?.deliveredAt;
  if (!deliveredAt) return null;
  return new Date(Date.parse(deliveredAt) + windowDays * DAY_MS).toISOString();
}

/**
 * Units of one product that can still be claimed by a new RMA: purchased
 * minus refunded (ledger) minus units held by other active RMAs.
 */
export function returnableQuantity(
  order: Order,
  allReturns: readonly ReturnRequest[],
  productId: string,
): number {
  const line = order.lines.find((l) => l.productId === productId);
  if (!line) return 0;
  let claimed = 0;
  for (const rma of allReturns) {
    if (rma.orderId !== order.id || !ACTIVE_RETURN_STATUSES.includes(rma.status)) continue;
    for (const rmaLine of rma.lines) {
      if (rmaLine.productId === productId) claimed += rmaLine.quantity;
    }
  }
  return line.quantity - refundedQuantity(order, productId) - claimed;
}

export interface CreateReturnInput {
  lines: readonly ReturnLine[];
  reasonCode: ReturnReasonCode;
  idempotencyKey: string;
}

export type CreateReturnResult =
  | { ok: true; returnRequest: ReturnRequest; replayed: boolean }
  | { ok: false; error: "UNKNOWN_ORDER" | "NOT_OWNED" }
  | { ok: false; error: "MISSING_IDEMPOTENCY_KEY" | "IDEMPOTENCY_KEY_REUSED" | "INVALID_RETURN_REASON" }
  | { ok: false; error: "EMPTY_RETURN" | "UNKNOWN_LINE" | "INVALID_QUANTITY" | "INVALID_WINDOW" }
  | { ok: false; error: "ORDER_NOT_DELIVERED"; fulfillmentStatus: string }
  | { ok: false; error: "ORDER_NOT_REFUNDABLE"; paymentStatus: Order["status"] }
  | { ok: false; error: "RETURN_WINDOW_EXPIRED"; windowEndsAt: string }
  | {
      ok: false;
      error: "EXCEEDS_RETURNABLE_QUANTITY";
      productId: string;
      requested: number;
      returnableQuantity: number;
    };

function createFingerprint(input: CreateReturnInput): string {
  const merged = new Map<string, number>();
  for (const line of input.lines ?? []) {
    merged.set(line.productId, (merged.get(line.productId) ?? 0) + line.quantity);
  }
  const lines = [...merged.entries()].sort(([a], [b]) => a.localeCompare(b));
  return `return:${lines.map(([id, qty]) => `${id}x${qty}`).join(",")}:${input.reasonCode}`;
}

function requestFingerprint(rma: ReturnRequest): string {
  return createFingerprint({ lines: rma.lines, reasonCode: rma.reasonCode, idempotencyKey: rma.idempotencyKey });
}

/**
 * Open an RMA against a delivered order. Idempotent on the client key:
 * replaying the same request returns the original RMA (even after it has
 * advanced), reusing the key for a different request is rejected.
 */
export function createReturn(
  store: JsonStore,
  userId: string,
  orderId: string,
  input: CreateReturnInput,
  now = new Date(),
  windowDays = DEFAULT_RETURN_WINDOW_DAYS,
): CreateReturnResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    if (!input.idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" } as const;

    const prior = data.returns.find((r) => r.orderId === orderId && r.idempotencyKey === input.idempotencyKey);
    if (prior) {
      if (requestFingerprint(prior) === createFingerprint(input)) {
        return { ok: true, returnRequest: prior, replayed: true } as const;
      }
      return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    }

    if (!Number.isInteger(windowDays) || windowDays < 1) {
      return { ok: false, error: "INVALID_WINDOW" } as const;
    }
    if (!RETURN_REASON_CODES.includes(input.reasonCode)) {
      return { ok: false, error: "INVALID_RETURN_REASON" } as const;
    }
    if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      return { ok: false, error: "ORDER_NOT_REFUNDABLE", paymentStatus: order.status } as const;
    }
    const fulfillmentStatus = order.fulfillment?.status ?? "UNFULFILLED";
    const windowEndsAt = returnWindowEndsAt(order, windowDays);
    if (fulfillmentStatus !== "DELIVERED" || !windowEndsAt) {
      return { ok: false, error: "ORDER_NOT_DELIVERED", fulfillmentStatus } as const;
    }
    // Exactly at the window end is still inside the window.
    if (now.getTime() > Date.parse(windowEndsAt)) {
      return { ok: false, error: "RETURN_WINDOW_EXPIRED", windowEndsAt } as const;
    }
    if (!input.lines?.length) return { ok: false, error: "EMPTY_RETURN" } as const;

    const merged = new Map<string, number>();
    for (const line of input.lines) {
      if (!Number.isInteger(line.quantity) || line.quantity < 1) {
        return { ok: false, error: "INVALID_QUANTITY" } as const;
      }
      if (!order.lines.some((l) => l.productId === line.productId)) {
        return { ok: false, error: "UNKNOWN_LINE" } as const;
      }
      merged.set(line.productId, (merged.get(line.productId) ?? 0) + line.quantity);
    }
    const lines: ReturnLine[] = [];
    for (const [productId, quantity] of merged) {
      const returnable = returnableQuantity(order, data.returns, productId);
      if (quantity > returnable) {
        return {
          ok: false,
          error: "EXCEEDS_RETURNABLE_QUANTITY",
          productId,
          requested: quantity,
          returnableQuantity: returnable,
        } as const;
      }
      lines.push({ productId, quantity });
    }

    const rma: ReturnRequest = {
      id: `rma_${randomBytes(8).toString("hex")}`,
      orderId,
      userId,
      lines,
      reasonCode: input.reasonCode,
      status: "REQUESTED",
      idempotencyKey: input.idempotencyKey,
      windowEndsAt,
      carrier: null,
      trackingNumber: null,
      inspection: null,
      decisionNote: null,
      refundId: null,
      history: [{ status: "REQUESTED", at: now.toISOString() }],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    data.returns.push(rma);
    return { ok: true, returnRequest: rma, replayed: false } as const;
  });
}

export type AdvanceReturnInput =
  | { to: "APPROVED"; note?: string }
  | { to: "REJECTED"; note?: string }
  | { to: "IN_TRANSIT"; carrier?: string; trackingNumber?: string }
  | { to: "INSPECTED"; outcome: "RESTOCK" | "SCRAP"; note?: string }
  | { to: "REFUNDED" }
  | { to: "SCRAPPED" };

export type AdvanceReturnResult =
  | { ok: true; returnRequest: ReturnRequest; refund: RefundEntry | null; replayed: boolean }
  | { ok: false; error: "UNKNOWN_ORDER" | "UNKNOWN_RETURN" | "NOT_OWNED" }
  | { ok: false; error: "INVALID_TRANSITION"; from: ReturnStatus; to: string }
  | { ok: false; error: "INVALID_INSPECTION_OUTCOME" }
  | { ok: false; error: "MISSING_CARRIER" | "MISSING_TRACKING_NUMBER" | "INVALID_TRACKING_NUMBER" }
  | { ok: false; error: "INSPECTION_OUTCOME_MISMATCH"; outcome: "RESTOCK" | "SCRAP"; to: string }
  | { ok: false; error: "REFUND_FAILED"; refundError: string };

function refundReasonFor(rma: ReturnRequest): RefundReason {
  return rma.reasonCode === "DEFECTIVE" || rma.reasonCode === "DAMAGED_IN_TRANSIT" ? "DAMAGED" : "RETURN";
}

/**
 * Advance one RMA by exactly one legal step. Settlement (INSPECTED ->
 * REFUNDED/SCRAPPED) must match the inspection verdict and issues the
 * refund through the order's ledger first; if the ledger refuses (for
 * example an amount refund already consumed the money) the RMA stays
 * INSPECTED and the refusal is named, so settlement can be retried once
 * the money question is resolved instead of half-applying.
 */
export function advanceReturn(
  store: JsonStore,
  userId: string,
  orderId: string,
  returnId: string,
  input: AdvanceReturnInput,
  now = new Date(),
): AdvanceReturnResult {
  const snapshot = store.read();
  const order = snapshot.orders.find((o) => o.id === orderId);
  if (!order) return { ok: false, error: "UNKNOWN_ORDER" };
  if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" };
  const current = snapshot.returns.find((r) => r.id === returnId && r.orderId === orderId);
  if (!current) return { ok: false, error: "UNKNOWN_RETURN" };

  // Settling an already-settled RMA to the same terminal state replays the
  // original ledger entry; the money and the restock happen exactly once.
  if ((current.status === "REFUNDED" || current.status === "SCRAPPED") && input.to === current.status) {
    const refund = order.refunds.find((r) => r.id === current.refundId) ?? null;
    return { ok: true, returnRequest: current, refund, replayed: true };
  }
  if (!RETURN_TRANSITIONS[current.status].includes(input.to)) {
    return { ok: false, error: "INVALID_TRANSITION", from: current.status, to: input.to };
  }

  if (input.to === "INSPECTED" && input.outcome !== "RESTOCK" && input.outcome !== "SCRAP") {
    return { ok: false, error: "INVALID_INSPECTION_OUTCOME" };
  }
  if (input.to === "IN_TRANSIT") {
    const carrier = input.carrier?.trim() ?? "";
    const trackingNumber = input.trackingNumber?.trim() ?? "";
    if (trackingNumber && !carrier) return { ok: false, error: "MISSING_CARRIER" };
    if (carrier && !trackingNumber) return { ok: false, error: "MISSING_TRACKING_NUMBER" };
    if (trackingNumber && !TRACKING_PATTERN.test(trackingNumber)) {
      return { ok: false, error: "INVALID_TRACKING_NUMBER" };
    }
  }

  let refund: RefundEntry | null = null;
  if (input.to === "REFUNDED" || input.to === "SCRAPPED") {
    const outcome = current.inspection?.outcome;
    const expected = outcome === "SCRAP" ? "SCRAPPED" : "REFUNDED";
    if (!outcome || input.to !== expected) {
      return {
        ok: false,
        error: "INSPECTION_OUTCOME_MISMATCH",
        outcome: outcome ?? "RESTOCK",
        to: input.to,
      };
    }
    const settled = createRefund(
      store,
      userId,
      orderId,
      {
        kind: "lines",
        lines: current.lines,
        reason: refundReasonFor(current),
        idempotencyKey: `rma:${current.id}`,
        restock: outcome === "RESTOCK",
      },
      now,
    );
    if (!settled.ok) return { ok: false, error: "REFUND_FAILED", refundError: settled.error };
    refund = settled.refund;
  }

  return store.update((data) => {
    const rma = data.returns.find((r) => r.id === returnId && r.orderId === orderId)!;
    // Re-check inside the critical section: a concurrent advance may have
    // moved the RMA while the refund was being issued.
    if (rma.status !== current.status) {
      if ((rma.status === "REFUNDED" || rma.status === "SCRAPPED") && input.to === rma.status) {
        const existing = data.orders
          .find((o) => o.id === orderId)
          ?.refunds.find((r) => r.id === rma.refundId) ?? null;
        return { ok: true, returnRequest: rma, refund: existing, replayed: true } as const;
      }
      return { ok: false, error: "INVALID_TRANSITION", from: rma.status, to: input.to } as const;
    }
    if (input.to === "APPROVED" || input.to === "REJECTED") {
      rma.decisionNote = input.note?.trim() ? input.note.trim() : null;
    }
    if (input.to === "IN_TRANSIT") {
      rma.carrier = input.carrier?.trim() ? input.carrier.trim() : null;
      rma.trackingNumber = input.trackingNumber?.trim() ? input.trackingNumber.trim() : null;
    }
    if (input.to === "INSPECTED") {
      rma.inspection = {
        outcome: input.outcome,
        note: input.note?.trim() ? input.note.trim() : null,
        at: now.toISOString(),
      };
    }
    if (refund) rma.refundId = refund.id;
    rma.status = input.to;
    rma.history.push({ status: input.to, at: now.toISOString() });
    rma.updatedAt = now.toISOString();
    return { ok: true, returnRequest: rma, refund, replayed: false } as const;
  });
}

/** RMAs for one order, oldest first; empty when the order is not owned. */
export function returnsForOrder(store: JsonStore, userId: string, orderId: string): ReturnRequest[] {
  const data = store.read();
  const order = data.orders.find((o) => o.id === orderId);
  if (!order || order.userId !== userId) return [];
  return data.returns.filter((r) => r.orderId === orderId);
}

/** Every RMA the user owns, newest first (orders page). */
export function returnsForUser(store: JsonStore, userId: string): ReturnRequest[] {
  return store
    .read()
    .returns.filter((r) => r.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
