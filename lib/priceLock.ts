import { creditGiftCard } from "./giftCards";
import { PRODUCTS } from "./products";
import type { JsonStore } from "./store";
import type { Order, OrderLine, OrderPriceLock, PendingReprice, StoreData } from "./types";

/**
 * Checkout price locking and reprice consent.
 *
 * The prices shown when checkout starts are frozen for a short window
 * (5 minutes by default, inside the 10-minute inventory reservation, so
 * a reprice decision still has stock held while the customer decides).
 * At capture the catalog is re-read and compared with the lock:
 *
 * - Inside the window an increase is honored at the locked total and the
 *   absorbed difference is recorded; the customer is never charged more
 *   than the price they saw.
 * - A decrease always benefits the customer, inside or outside the
 *   window: the order total is reduced before capture.
 * - After expiry an increase parks the order in
 *   `REPRICE_CONFIRMATION_REQUIRED` — capture is refused, nothing is
 *   charged — until the customer explicitly confirms the new prices
 *   (which starts a fresh lock at those prices) or declines (order
 *   canceled, inventory hold and gift-card share released).
 *
 * Pinned semantics: the lock expires at its expiry instant (at or after
 * `expiresAt` it has lapsed, matching reservation/promo expiry); the
 * decision is on the net merchandise delta across lines, with every
 * line's locked vs current price named in the pending snapshot; promo
 * discount, tax, and shipping stay frozen at their locked amounts, only
 * the merchandise delta moves the total; an increase is charged to the
 * payment card (the gift-card share was already debited at checkout),
 * while a decrease first shrinks the card share and credits any excess
 * back to the gift card. The inventory reservation outranks the price
 * lock: if the hold lapses first the order expires and no reprice
 * consent can resurrect it.
 *
 * Honest boundary: the catalog is this repo's sample data and the mock
 * PSP moves no money. Current prices reach capture through an injected
 * price map (defaulting to the live catalog) so a deployment with a real
 * price feed — and tests simulating a catalog move — share one path.
 */

/** Default price-lock lifetime: 5 minutes. */
export const DEFAULT_PRICE_LOCK_TTL_MS = 5 * 60 * 1000;

/** Current catalog prices by product id, the default capture-time feed. */
export function catalogPrices(): Record<string, number> {
  return Object.fromEntries(PRODUCTS.map((p) => [p.id, p.priceCents]));
}

/** Freeze the checkout-start prices into a lock on the new order. */
export function createPriceLock(lines: readonly OrderLine[], totalCents: number, ttlMs: number, now: Date): OrderPriceLock {
  return {
    status: "ACTIVE",
    lockedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    ttlMs,
    lockedSubtotalCents: lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0),
    lockedTotalCents: totalCents,
    pendingReprice: null,
    absorbedIncreaseCents: 0,
    priceDropCents: 0,
    decidedAt: null,
  };
}

export type PriceLockVerdict =
  | { kind: "no_lock" }
  | { kind: "malformed" }
  | { kind: "honored"; absorbedIncreaseCents: number }
  | { kind: "price_drop"; pending: PendingReprice }
  | { kind: "confirmation_required"; pending: PendingReprice };

/**
 * Compare the order's locked line prices with the current price feed.
 * A feed missing a line, or carrying a non-integer/negative price, is
 * malformed and fails closed — capture must not guess a price.
 */
export function evaluatePriceLock(
  order: Order,
  currentPrices: Record<string, number>,
  now: Date,
): PriceLockVerdict {
  const lock = order.priceLock;
  if (!lock) return { kind: "no_lock" };
  const lines: PendingReprice["lines"] = [];
  let currentSubtotalCents = 0;
  for (const line of order.lines) {
    const current = currentPrices[line.productId];
    if (!Number.isInteger(current) || current < 0) return { kind: "malformed" };
    lines.push({
      productId: line.productId,
      quantity: line.quantity,
      lockedUnitPriceCents: line.unitPriceCents,
      currentUnitPriceCents: current,
    });
    currentSubtotalCents += current * line.quantity;
  }
  const lockedSubtotalCents = lines.reduce((sum, l) => sum + l.lockedUnitPriceCents * l.quantity, 0);
  const deltaCents = currentSubtotalCents - lockedSubtotalCents;
  const pending: PendingReprice = {
    lines,
    lockedSubtotalCents,
    currentSubtotalCents,
    deltaCents,
    evaluatedAt: now.toISOString(),
  };
  if (deltaCents < 0) return { kind: "price_drop", pending };
  if (deltaCents === 0) return { kind: "honored", absorbedIncreaseCents: 0 };
  // An increase inside the lock window (strictly before expiry) is the
  // merchant's to absorb; at or after expiry it needs explicit consent.
  if (now.getTime() < Date.parse(lock.expiresAt)) {
    return { kind: "honored", absorbedIncreaseCents: deltaCents };
  }
  return { kind: "confirmation_required", pending };
}

/**
 * Move the order to the snapshot's prices: line unit prices, pricing
 * subtotal/total, and the gift-card/card split all shift by the same
 * merchandise delta, so every breakdown identity still reconciles.
 * Promo discount, tax, and shipping allocations stay at their locked
 * amounts. A decrease that drops the total below the gift-card share
 * credits the excess back to the card in the same update.
 */
export function applyReprice(data: StoreData, order: Order, pending: PendingReprice, now: Date): void {
  for (const pendingLine of pending.lines) {
    const line = order.lines.find((l) => l.productId === pendingLine.productId);
    if (line) line.unitPriceCents = pendingLine.currentUnitPriceCents;
    const priced = order.pricing.lines.find((l) => l.productId === pendingLine.productId);
    if (priced) {
      const lineDelta = (pendingLine.currentUnitPriceCents - pendingLine.lockedUnitPriceCents) * pendingLine.quantity;
      priced.subtotalCents += lineDelta;
      priced.totalCents += lineDelta;
    }
  }
  order.pricing.subtotalCents += pending.deltaCents;
  order.pricing.totalCents += pending.deltaCents;
  order.totalCents = order.pricing.totalCents;
  const giftShare = Math.min(order.pricing.giftCardCents, order.pricing.totalCents);
  const giftExcess = order.pricing.giftCardCents - giftShare;
  order.pricing.giftCardCents = giftShare;
  order.pricing.cardCents = order.pricing.totalCents - giftShare;
  if (giftExcess > 0 && order.giftCardId) {
    const card = data.giftCards.find((c) => c.id === order.giftCardId);
    if (card) creditGiftCard(card, giftExcess, "RELEASE", order.id, now);
  }
  if (order.priceLock) {
    order.priceLock.lockedSubtotalCents = pending.currentSubtotalCents;
    order.priceLock.lockedTotalCents = order.pricing.totalCents;
    order.priceLock.pendingReprice = null;
  }
  order.updatedAt = now.toISOString();
}

export type RepriceDecisionResult =
  | { ok: true; order: Order }
  | { ok: false; error: "UNKNOWN_ORDER" | "NOT_OWNED" | "NO_REPRICE_PENDING" | "ORDER_EXPIRED" | "PRICE_FEED_MALFORMED" }
  | { ok: false; error: "REPRICE_CONFIRMATION_REQUIRED"; pendingReprice: PendingReprice };

/**
 * The customer's answer to a pending reprice. Accepting applies the
 * current prices — but only up to the increase that was shown: if the
 * catalog rose again past the pending snapshot, the snapshot refreshes
 * and a fresh confirmation of the larger amount is required instead of
 * charging the difference silently. Accepting starts a fresh lock at
 * the confirmed prices. Declining cancels the order and releases its
 * inventory hold and gift-card share, the same unwinding as a fraud
 * rejection. A reservation that lapses first expires the order and
 * consent is refused: stock outranks price.
 */
export function decideReprice(
  store: JsonStore,
  userId: string,
  orderId: string,
  decision: "accept" | "decline",
  now = new Date(),
  currentPrices: Record<string, number> = catalogPrices(),
): RepriceDecisionResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    const lock = order.priceLock;
    if (!lock || lock.status !== "AWAITING_CONFIRMATION" || !lock.pendingReprice) {
      return { ok: false, error: "NO_REPRICE_PENDING" } as const;
    }
    if (order.status !== "PENDING") return { ok: false, error: "NO_REPRICE_PENDING" } as const;
    // Reservation expiry outranks the price decision.
    if (order.reservation?.status === "ACTIVE" && Date.parse(order.reservation.expiresAt) <= now.getTime()) {
      order.reservation = { ...order.reservation, status: "EXPIRED" };
      order.status = "EXPIRED";
      if (order.giftCardId && order.pricing.giftCardCents > 0) {
        const card = data.giftCards.find((c) => c.id === order.giftCardId);
        if (card) creditGiftCard(card, order.pricing.giftCardCents, "RELEASE", order.id, now);
      }
      order.updatedAt = now.toISOString();
      return { ok: false, error: "ORDER_EXPIRED" } as const;
    }

    if (decision === "decline") {
      lock.status = "DECLINED";
      lock.decidedAt = now.toISOString();
      order.status = "CANCELED";
      if (order.reservation?.status === "ACTIVE") {
        order.reservation = { ...order.reservation, status: "EXPIRED" };
      }
      if (order.giftCardId && order.pricing.giftCardCents > 0) {
        const card = data.giftCards.find((c) => c.id === order.giftCardId);
        if (card) creditGiftCard(card, order.pricing.giftCardCents, "RELEASE", order.id, now);
      }
      order.updatedAt = now.toISOString();
      return { ok: true, order } as const;
    }

    const shown = lock.pendingReprice;
    const verdict = evaluatePriceLock(order, currentPrices, now);
    if (verdict.kind === "malformed") return { ok: false, error: "PRICE_FEED_MALFORMED" } as const;
    if (verdict.kind === "confirmation_required" && verdict.pending.deltaCents > shown.deltaCents) {
      // Prices rose past what the customer was shown: refresh the
      // snapshot and require a fresh confirmation of the new amount.
      lock.pendingReprice = verdict.pending;
      order.updatedAt = now.toISOString();
      return { ok: false, error: "REPRICE_CONFIRMATION_REQUIRED", pendingReprice: verdict.pending } as const;
    }
    if (verdict.kind === "price_drop" || verdict.kind === "confirmation_required") {
      if (verdict.pending.deltaCents < 0) lock.priceDropCents += -verdict.pending.deltaCents;
      applyReprice(data, order, verdict.pending, now);
    }
    lock.status = "CONFIRMED";
    lock.decidedAt = now.toISOString();
    lock.lockedAt = now.toISOString();
    lock.expiresAt = new Date(now.getTime() + lock.ttlMs).toISOString();
    lock.pendingReprice = null;
    order.updatedAt = now.toISOString();
    return { ok: true, order } as const;
  });
}
