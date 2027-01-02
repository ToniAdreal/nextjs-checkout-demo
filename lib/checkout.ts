import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { initialFulfillment, refundRequiresReturn } from "./fulfillment";
import {
  attemptSignalHashes,
  evaluateVelocity,
  recordAttempt,
  validateFraudSignals,
  type FraudSignals,
  type VelocityRule,
} from "./fraudVelocity";
import { creditGiftCard, debitGiftCard, spendableGiftCard, type GiftCardError } from "./giftCards";
import {
  applyReprice,
  catalogPrices,
  createPriceLock,
  DEFAULT_PRICE_LOCK_TTL_MS,
  evaluatePriceLock,
} from "./priceLock";
import { DEFAULT_PRICING, priceOrder, unpricedBreakdown, type PricingConfig } from "./pricing";
import { PRODUCTS, findProduct } from "./products";
import type { JsonStore } from "./store";
import type { CartItem, FraudHit, Order, OrderFraud, OrderLine, OrderPricing, PendingReprice, RefundEntry, RefundLine, RefundReason, StoreData } from "./types";

/**
 * Order lifecycle:
 *   PENDING --(PSP capture callback)--> PAID --(partial refund)--> PARTIALLY_REFUNDED
 *   PARTIALLY_REFUNDED --(refund reaches the captured total)--> REFUNDED
 *   PENDING --(reservation TTL passes)--> EXPIRED
 * The mock PSP never moves real money; capture/refund references are local
 * identifiers standing in for a provider's transaction ids.
 *
 * Refunds are ledger entries, not a single status flip: each partial refund
 * appends a `RefundEntry` (lines returned, integer-cent amount, reason,
 * mock-PSP reference, idempotency key), and refunded totals, per-line
 * returned quantities, and the PARTIALLY_REFUNDED/REFUNDED status are all
 * derived from the ledger. Cumulative refunds can never exceed the captured
 * total, and a line can never return more units than were bought.
 *
 * Inventory: checkout atomically reserves stock inside the same synchronous
 * `store.update` critical section that creates the order, so concurrent
 * checkouts in this single-process demo can never oversell. Capture converts
 * the hold into a real deduction, refund restocks, and a hold that outlives
 * its TTL is released and the order expires. This mirrors a database
 * `SELECT ... FOR UPDATE` + reservation row, without pretending to be one:
 * the store is single-process (see lib/store.ts).
 */
export const TRANSITIONS: Record<Order["status"], Order["status"][]> = {
  PENDING: ["PAID", "EXPIRED", "CANCELED"],
  PAID: ["PARTIALLY_REFUNDED", "REFUNDED"],
  PARTIALLY_REFUNDED: ["PARTIALLY_REFUNDED", "REFUNDED"],
  REFUNDED: [],
  EXPIRED: [],
  CANCELED: [],
};

/** Default inventory hold lifetime: 10 minutes. */
export const DEFAULT_RESERVATION_TTL_MS = 10 * 60 * 1000;

export interface InventoryLevel {
  productId: string;
  /** Physical units not yet captured (sold). */
  onHand: number;
  /** Units held by ACTIVE, unexpired reservations. */
  reserved: number;
  /** onHand - reserved: what a new checkout may claim. */
  available: number;
}

function reservedFor(data: StoreData, productId: string, now: Date): number {
  let total = 0;
  for (const order of data.orders) {
    if (order.status !== "PENDING" || order.reservation?.status !== "ACTIVE") continue;
    if (Date.parse(order.reservation.expiresAt) <= now.getTime()) continue;
    for (const line of order.lines) {
      if (line.productId === productId) total += line.quantity;
    }
  }
  return total;
}

function levelFor(data: StoreData, productId: string, now: Date): InventoryLevel {
  const onHand = data.inventory[productId] ?? 0;
  const reserved = reservedFor(data, productId, now);
  return { productId, onHand, reserved, available: onHand - reserved };
}

/** Live inventory snapshot for every catalog product. */
export function inventorySnapshot(store: JsonStore, now = new Date()): InventoryLevel[] {
  const data = store.read();
  return PRODUCTS.map((p) => levelFor(data, p.id, now));
}

/**
 * Set the on-hand level for one product (demo restocking / test setup).
 * Refuses levels below the currently reserved quantity: physical stock
 * already promised to pending orders cannot be silently un-promised.
 */
export function setInventoryLevel(
  store: JsonStore,
  productId: string,
  onHand: number,
  now = new Date(),
): { ok: true; level: InventoryLevel } | { ok: false; error: "UNKNOWN_PRODUCT" | "INVALID_LEVEL" | "BELOW_RESERVED" } {
  if (!findProduct(productId)) return { ok: false, error: "UNKNOWN_PRODUCT" };
  if (!Number.isInteger(onHand) || onHand < 0) return { ok: false, error: "INVALID_LEVEL" };
  return store.update((data) => {
    if (onHand < reservedFor(data, productId, now)) return { ok: false, error: "BELOW_RESERVED" } as const;
    data.inventory[productId] = onHand;
    return { ok: true, level: levelFor(data, productId, now) } as const;
  });
}

function sweepExpired(data: StoreData, now: Date): string[] {
  const expired: string[] = [];
  for (const order of data.orders) {
    if (order.status !== "PENDING" || order.reservation?.status !== "ACTIVE") continue;
    if (Date.parse(order.reservation.expiresAt) <= now.getTime()) {
      order.reservation = { ...order.reservation, status: "EXPIRED" };
      order.status = "EXPIRED";
      // The gift-card share was debited at checkout; an order that never
      // captures releases it back to the card ledger in the same sweep.
      if (order.giftCardId && order.pricing.giftCardCents > 0) {
        const card = data.giftCards.find((c) => c.id === order.giftCardId);
        if (card) creditGiftCard(card, order.pricing.giftCardCents, "RELEASE", order.id, now);
      }
      order.updatedAt = now.toISOString();
      expired.push(order.id);
    }
  }
  return expired;
}

/**
 * Release every hold whose TTL has passed (expiry instant inclusive) and
 * expire its order. Returns the ids of orders expired by this sweep.
 * Idempotent; called lazily by checkout/capture/order listing so an expired
 * hold never blocks stock or captures late.
 */
export function expireReservations(store: JsonStore, now = new Date()): string[] {
  return store.update((data) => sweepExpired(data, now));
}

export interface StockShortage {
  productId: string;
  requested: number;
  available: number;
}

export type CheckoutResult =
  | { ok: true; order: Order; created: boolean }
  | { ok: false; error: "EMPTY_CART" | "UNKNOWN_PRODUCT" | "INVALID_QUANTITY" | "MISSING_IDEMPOTENCY_KEY" }
  | { ok: false; error: "UNKNOWN_PROMO" | "PROMO_EXPIRED" | "PROMO_ALREADY_USED" | "UNKNOWN_REGION" }
  | { ok: false; error: "PROMO_MIN_SUBTOTAL"; minSubtotalCents: number; subtotalCents: number }
  | { ok: false; error: "INSUFFICIENT_STOCK"; shortages: StockShortage[] }
  | { ok: false; error: "FRAUD_BLOCKED"; hits: FraudHit[] }
  | { ok: false; error: "FRAUD_SIGNAL_MALFORMED" }
  | { ok: false; error: GiftCardError };

export interface CheckoutOptions {
  /** Inventory hold lifetime in ms (default 10 minutes). Must be positive and finite. */
  reservationTtlMs?: number;
  /** At most one promo code per order; codes never stack. */
  promoCode?: string;
  /** Tax region code, looked up in the pricing config's rate table. */
  region?: string;
  /**
   * Pricing rules (promos, tax rates, shipping tiers). Supplying a config,
   * a promo code, or a region prices the order with it (defaulting to
   * DEFAULT_PRICING); with none of the three the order keeps the legacy
   * subtotal-only total and a zeroed breakdown.
   */
  pricing?: PricingConfig;
  /**
   * Gift-card / store-credit code to spend first: the balance covers as
   * much of the total as it can and the payment card is charged the rest
   * (`pricing.giftCardCents` + `pricing.cardCents` = `pricing.totalCents`).
   * The debit lands with order creation; if the order expires uncaptured
   * the share is released back to the card.
   */
  giftCardCode?: string;
  /**
   * Version seen at balance lookup. A mismatch means the balance moved
   * since (another checkout spent it) and checkout is refused with
   * GIFT_CARD_VERSION_CONFLICT instead of double-spending.
   */
  giftCardExpectedVersion?: number;
  /**
   * Fraud-velocity signals (card fingerprint, shipping-address key,
   * device id). When supplied, the attempt is counted across account /
   * card / address / device — plus gift-card and promo dimensions when
   * those are used — and scored allow / review / block: block refuses
   * checkout, review creates the order held for manual release (capture
   * refused while held). Malformed signals fail closed. Omit to skip
   * screening (legacy callers).
   */
  fraudSignals?: FraudSignals;
  /** Velocity policy override; defaults to DEFAULT_VELOCITY_POLICY. */
  fraudPolicy?: readonly VelocityRule[];
  /**
   * Price-lock lifetime in ms (default 5 minutes, inside the default
   * reservation). Must be positive and finite. Inside the window a
   * catalog increase is honored at the locked total; after it, an
   * increase needs explicit customer confirmation before capture.
   */
  priceLockTtlMs?: number;
}

/**
 * Create a PENDING order from cart items and atomically reserve its stock.
 * Prices are always taken from the server-side catalog. Replaying the same
 * idempotency key returns the existing order instead of duplicating (and
 * never double-reserves). The availability check and the reservation happen
 * inside one synchronous `store.update`, so no other checkout can interleave
 * between them: N concurrent checkouts racing for the last unit produce
 * exactly one order.
 */
export function createCheckout(
  store: JsonStore,
  userId: string,
  items: CartItem[],
  idempotencyKey: string,
  now = new Date(),
  options: CheckoutOptions = {},
): CheckoutResult {
  const ttlMs = options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new RangeError(`reservationTtlMs must be a positive finite number, got ${ttlMs}`);
  }
  const priceLockTtlMs = options.priceLockTtlMs ?? DEFAULT_PRICE_LOCK_TTL_MS;
  if (!Number.isFinite(priceLockTtlMs) || priceLockTtlMs <= 0) {
    throw new RangeError(`priceLockTtlMs must be a positive finite number, got ${priceLockTtlMs}`);
  }
  if (!idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" };
  if (!items.length) return { ok: false, error: "EMPTY_CART" };

  const merged = new Map<string, number>();
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 99) {
      return { ok: false, error: "INVALID_QUANTITY" };
    }
    if (!findProduct(item.productId)) return { ok: false, error: "UNKNOWN_PRODUCT" };
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + item.quantity);
  }

  return store.update((data) => {
    sweepExpired(data, now);
    const existing = data.orders.find((o) => o.userId === userId && o.idempotencyKey === idempotencyKey);
    if (existing) return { ok: true, order: existing, created: false } as const;

    // Fraud-velocity screening runs before stock/pricing so a blocked
    // attempt creates nothing and debits nothing; the attempt itself is
    // still recorded, so repeated blocks keep counting. An idempotent
    // replay above never re-counts.
    let fraud: OrderFraud | null = null;
    let fraudAttemptId: string | null = null;
    if (options.fraudSignals !== undefined) {
      if (!validateFraudSignals(options.fraudSignals)) {
        recordAttempt(data, userId, {}, { decision: "block", hits: [] }, true, now);
        return { ok: false, error: "FRAUD_SIGNAL_MALFORMED" } as const;
      }
      const hashes = attemptSignalHashes(userId, options.fraudSignals, {
        giftCardCode: options.giftCardCode,
        promoCode: options.promoCode,
      });
      const verdict = evaluateVelocity(data.fraudAttempts, hashes, now, options.fraudPolicy);
      const attempt = recordAttempt(data, userId, hashes, verdict, false, now);
      if (verdict.decision === "block") {
        return { ok: false, error: "FRAUD_BLOCKED", hits: verdict.hits } as const;
      }
      fraudAttemptId = attempt.id;
      fraud = {
        attemptId: attempt.id,
        decision: verdict.decision,
        hits: verdict.hits,
        review:
          verdict.decision === "review"
            ? { status: "PENDING", decidedBy: null, decidedAt: null, note: null }
            : null,
      };
    }

    const shortages: StockShortage[] = [];
    for (const [productId, quantity] of merged) {
      const { available } = levelFor(data, productId, now);
      if (quantity > available) shortages.push({ productId, requested: quantity, available });
    }
    if (shortages.length) return { ok: false, error: "INSUFFICIENT_STOCK", shortages } as const;

    const lines: OrderLine[] = [...merged.entries()].map(([productId, quantity]) => {
      const product = findProduct(productId)!;
      return { productId: product.id, name: product.name, unitPriceCents: product.priceCents, quantity };
    });

    let pendingGiftDebit: { card: import("./types").GiftCard; amountCents: number } | null = null;
    const pricingConfig = options.pricing ?? DEFAULT_PRICING;
    let pricing: OrderPricing;
    if (options.pricing || options.promoCode || options.region) {
      const priced = priceOrder(lines, pricingConfig, { promoCode: options.promoCode, region: options.region }, now);
      if (!priced.ok) return priced;
      pricing = priced.pricing;
      // Single-use codes: one live order per user. An expired order never
      // captured, so it frees the code; the idempotent-replay check above
      // already returned this checkout's own order before this point.
      const promo = pricingConfig.promos.find((p) => p.code.toUpperCase() === pricing.promoCode);
      if (promo?.singleUsePerUser) {
        const used = data.orders.some(
          (o) => o.userId === userId && o.status !== "EXPIRED" && o.pricing?.promoCode === pricing.promoCode,
        );
        if (used) return { ok: false, error: "PROMO_ALREADY_USED" } as const;
      }
    } else {
      pricing = unpricedBreakdown(lines);
    }

    // Gift-card split: balance first, payment card for the remainder. The
    // card is validated and debited inside this same store update, so a
    // refused card creates no order and a created order is always funded.
    let giftCardId: string | null = null;
    let giftCardLast4: string | null = null;
    if (options.giftCardCode?.trim()) {
      const spendable = spendableGiftCard(data, options.giftCardCode, options.giftCardExpectedVersion, now);
      if (!spendable.ok) return spendable;
      const applied = Math.min(spendable.card.balanceCents, pricing.totalCents);
      pricing = { ...pricing, giftCardCents: applied, cardCents: pricing.totalCents - applied };
      giftCardId = spendable.card.id;
      giftCardLast4 = spendable.card.last4;
      // Debit after the order id exists below via a pending reference:
      // record the card now, debit once the order is built.
      pendingGiftDebit = { card: spendable.card, amountCents: applied };
    }

    const order: Order = {
      id: `ord_${randomBytes(8).toString("hex")}`,
      userId,
      lines,
      totalCents: pricing.totalCents,
      pricing,
      status: "PENDING",
      idempotencyKey,
      captureRef: null,
      refundRef: null,
      refunds: [],
      reservation: { status: "ACTIVE", expiresAt: new Date(now.getTime() + ttlMs).toISOString() },
      giftCardId,
      giftCardLast4,
      fulfillment: initialFulfillment(),
      fraud,
      priceLock: createPriceLock(lines, pricing.totalCents, priceLockTtlMs, now),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    if (pendingGiftDebit) debitGiftCard(pendingGiftDebit.card, pendingGiftDebit.amountCents, order.id, now);
    if (fraudAttemptId) {
      const attempt = data.fraudAttempts.find((a) => a.id === fraudAttemptId);
      if (attempt) attempt.orderId = order.id;
    }
    data.orders.push(order);
    return { ok: true, order, created: true } as const;
  });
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
  | { ok: false; error: "BAD_SIGNATURE" | "UNKNOWN_ORDER" | "INVALID_TRANSITION" | "MALFORMED" | "FRAUD_REVIEW_PENDING" | "PRICE_FEED_MALFORMED" }
  | { ok: false; error: "REPRICE_CONFIRMATION_REQUIRED"; pendingReprice: PendingReprice };

/**
 * Apply a signed PSP capture callback: PENDING → PAID, converting the
 * inventory hold into a real stock deduction in the same critical section.
 * A duplicate callback for an already-PAID order is acknowledged without
 * re-applying (PSPs retry). A capture arriving after the hold expired finds
 * the order EXPIRED and is rejected — the stock may already be re-sold.
 */
export function applyPspCallback(
  store: JsonStore,
  rawBody: string,
  signature: string | null,
  secret: string,
  now = new Date(),
  options: { currentPrices?: Record<string, number> } = {},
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
    // A capture retry after capture already landed (even if refunds have
    // since started) is acknowledged without re-applying.
    if (order.status === "PAID" || order.status === "PARTIALLY_REFUNDED") {
      return { ok: true, order, applied: false } as const;
    }
    sweepExpired(data, now);
    if (!TRANSITIONS[order.status].includes("PAID")) return { ok: false, error: "INVALID_TRANSITION" } as const;
    // A fraud-review hold refuses capture until an operator releases it;
    // the reservation TTL still applies, so a hold nobody decides expires.
    // The fraud gate runs before price-lock evaluation: a held order is
    // not repriced, parked, or charged until an operator releases it.
    if (order.fraud?.review?.status === "PENDING") return { ok: false, error: "FRAUD_REVIEW_PENDING" } as const;
    // Price lock: inside the window an increase is honored at the locked
    // total, a decrease is applied before capture, and an increase after
    // expiry refuses capture until the customer confirms the new prices.
    const verdict = evaluatePriceLock(order, options.currentPrices ?? catalogPrices(), now);
    if (verdict.kind === "malformed") return { ok: false, error: "PRICE_FEED_MALFORMED" } as const;
    if (verdict.kind === "confirmation_required") {
      if (order.priceLock) {
        order.priceLock.status = "AWAITING_CONFIRMATION";
        order.priceLock.pendingReprice = verdict.pending;
      }
      order.updatedAt = now.toISOString();
      return { ok: false, error: "REPRICE_CONFIRMATION_REQUIRED", pendingReprice: verdict.pending } as const;
    }
    if (order.priceLock) {
      if (verdict.kind === "price_drop") {
        order.priceLock.priceDropCents += -verdict.pending.deltaCents;
        applyReprice(data, order, verdict.pending, now);
        order.priceLock.status = "PRICE_DROP_APPLIED";
      } else if (verdict.kind === "honored") {
        order.priceLock.absorbedIncreaseCents += verdict.absorbedIncreaseCents;
        order.priceLock.status = "HONORED";
        order.priceLock.pendingReprice = null;
      }
    }
    order.status = "PAID";
    order.captureRef = payload.captureRef;
    order.updatedAt = now.toISOString();
    if (order.reservation?.status === "ACTIVE") {
      order.reservation = { ...order.reservation, status: "CONSUMED" };
      for (const line of order.lines) {
        data.inventory[line.productId] = (data.inventory[line.productId] ?? 0) - line.quantity;
      }
    }
    return { ok: true, order, applied: true } as const;
  });
}

export const REFUND_REASONS: readonly RefundReason[] = [
  "RETURN",
  "DAMAGED",
  "DUPLICATE_CHARGE",
  "PRICE_ADJUSTMENT",
  "OTHER",
];

/** Total refunded so far, derived from the ledger (integer cents). */
export function refundedCents(order: Order): number {
  return order.refunds.reduce((sum, r) => sum + r.amountCents, 0);
}

/**
 * Most that can ever be refunded: the charged total minus shipping when
 * the order's pricing keeps shipping non-refundable (the default).
 */
export function refundableCapCents(order: Order): number {
  const shipping = order.pricing && !order.pricing.refundShipping ? order.pricing.shippingCents : 0;
  return order.totalCents - shipping;
}

/** Captured money still refundable: the refundable cap minus the ledger sum. */
export function refundableCents(order: Order): number {
  return refundableCapCents(order) - refundedCents(order);
}

/**
 * What one order line can return in total: its subtotal with the allocated
 * discount removed and allocated tax added back (plus allocated shipping
 * when the pricing refunds shipping). Legacy orders without a breakdown
 * fall back to the plain line subtotal.
 */
function lineRefundableCents(order: Order, productId: string): number {
  const priced = order.pricing?.lines.find((l) => l.productId === productId);
  if (!priced) {
    const line = order.lines.find((l) => l.productId === productId)!;
    return line.unitPriceCents * line.quantity;
  }
  return (
    priced.subtotalCents -
    priced.discountCents +
    priced.taxCents +
    (order.pricing.refundShipping ? priced.shippingCents : 0)
  );
}

/**
 * Value of the first `returned` units of a line, cumulative-rounded half-up
 * so per-unit refunds differ by at most a cent and returning every unit
 * returns exactly the line's refundable total.
 */
function lineReturnedValueCents(order: Order, productId: string, returned: number): number {
  const line = order.lines.find((l) => l.productId === productId)!;
  const total = lineRefundableCents(order, productId);
  return Math.floor((total * returned * 2 + line.quantity) / (line.quantity * 2));
}

/** Units of one product already returned across all ledger entries. */
export function refundedQuantity(order: Order, productId: string): number {
  let total = 0;
  for (const entry of order.refunds) {
    for (const line of entry.lines) {
      if (line.productId === productId) total += line.quantity;
    }
  }
  return total;
}

export interface RefundRequestLine {
  productId: string;
  quantity: number;
}

/**
 * A refund request is either line-based (return these units; the amount is
 * priced from the order's own lines) or amount-based (refund these cents
 * with no goods returned, e.g. a price adjustment). Exactly one form.
 */
export type RefundInput =
  | {
      kind: "lines";
      lines: readonly RefundRequestLine[];
      reason: RefundReason;
      idempotencyKey: string;
      /**
       * Whether returned units go back on the shelf (default true). An
       * inspected-and-scrapped RMA settles with `restock: false`: the
       * ledger still counts the units as returned, inventory does not move.
       */
      restock?: boolean;
    }
  | { kind: "amount"; amountCents: number; reason: RefundReason; idempotencyKey: string };

export type RefundResult =
  | { ok: true; order: Order; refund: RefundEntry; replayed: boolean }
  | { ok: false; error: "UNKNOWN_ORDER" | "NOT_OWNED" | "INVALID_TRANSITION" }
  | { ok: false; error: "MISSING_IDEMPOTENCY_KEY" | "IDEMPOTENCY_KEY_REUSED" | "INVALID_REASON" }
  | { ok: false; error: "EMPTY_REFUND" | "INVALID_AMOUNT" | "UNKNOWN_LINE" | "INVALID_QUANTITY" }
  | {
      ok: false;
      error: "EXCEEDS_LINE_QUANTITY";
      productId: string;
      requested: number;
      refundableQuantity: number;
    }
  | { ok: false; error: "EXCEEDS_REFUNDABLE"; requestedCents: number; refundableCents: number };

/** Canonical fingerprint of a refund request, for idempotent-replay matching. */
function refundFingerprint(input: RefundInput): string {
  if (input.kind === "amount") return `amount:${input.amountCents}:${input.reason}`;
  const merged = new Map<string, number>();
  for (const line of input.lines ?? []) {
    merged.set(line.productId, (merged.get(line.productId) ?? 0) + line.quantity);
  }
  const lines = [...merged.entries()].sort(([a], [b]) => a.localeCompare(b));
  return `lines:${lines.map(([id, qty]) => `${id}x${qty}`).join(",")}:${input.reason}:${input.restock === false ? "scrap" : "restock"}`;
}

function entryFingerprint(entry: RefundEntry): string {
  if (!entry.lines.length) return `amount:${entry.amountCents}:${entry.reason}`;
  const lines = entry.lines
    .map((l) => [l.productId, l.quantity] as const)
    .sort(([a], [b]) => a.localeCompare(b));
  const scrapped = entry.lines.every((l) => (l.restockedQuantity ?? l.quantity) === 0);
  return `lines:${lines.map(([id, qty]) => `${id}x${qty}`).join(",")}:${entry.reason}:${scrapped ? "scrap" : "restock"}`;
}

/**
 * Append one validated refund to the ledger: restock returned units, point
 * `refundRef` at the new entry, and derive the order status from the ledger
 * sum (full total → REFUNDED, otherwise PARTIALLY_REFUNDED). Callers must
 * have enforced the caps; this helper only records.
 */
function appendRefund(
  data: StoreData,
  order: Order,
  lines: RefundLine[],
  amountCents: number,
  reason: RefundReason,
  idempotencyKey: string,
  now: Date,
): RefundEntry {
  // Split the refund between its funding sources. The gift-card share is
  // proportional to how much of the order total the card funded, computed
  // cumulatively (half-up) so partial refunds reconcile to the cent and a
  // full refund returns exactly the gift share (less any non-refundable
  // shipping share when shipping is kept). The rest returns to the card.
  const giftTotal = order.pricing?.giftCardCents ?? 0;
  const priorGiftRefunded = order.refunds.reduce((sum, r) => sum + (r.giftCardCents ?? 0), 0);
  const cumulativeAfter = refundedCents(order) + amountCents;
  const giftTarget =
    giftTotal > 0 && order.totalCents > 0
      ? Math.min(giftTotal, Math.floor((giftTotal * cumulativeAfter * 2 + order.totalCents) / (order.totalCents * 2)))
      : 0;
  const giftCardCents = Math.max(0, Math.min(amountCents, giftTarget - priorGiftRefunded));
  const entry: RefundEntry = {
    id: `rfd_${randomBytes(8).toString("hex")}`,
    lines,
    amountCents,
    giftCardCents,
    cardCents: amountCents - giftCardCents,
    // Shipped/delivered parcels refund through the return path; anything
    // not yet shipped is a direct refund. Derived at issue time and frozen
    // on the entry, so later fulfillment moves never rewrite history.
    returnPath: refundRequiresReturn(order),
    reason,
    refundRef: `re_${randomBytes(8).toString("hex")}`,
    idempotencyKey,
    createdAt: now.toISOString(),
  };
  order.refunds.push(entry);
  if (giftCardCents > 0 && order.giftCardId) {
    const card = data.giftCards.find((c) => c.id === order.giftCardId);
    if (card) creditGiftCard(card, giftCardCents, "REFUND", order.id, now, entry.id);
  }
  order.refundRef = entry.refundRef;
  order.updatedAt = now.toISOString();
  order.status = refundedCents(order) >= refundableCapCents(order) ? "REFUNDED" : "PARTIALLY_REFUNDED";
  if (order.reservation?.status === "CONSUMED") {
    for (const line of lines) {
      const restocked = line.restockedQuantity ?? line.quantity;
      if (restocked > 0) {
        data.inventory[line.productId] = (data.inventory[line.productId] ?? 0) + restocked;
      }
    }
  }
  return entry;
}

/**
 * Issue a partial (or completing) refund against a PAID / PARTIALLY_REFUNDED
 * order. Caps are cumulative and derived from the ledger: total refunds
 * never exceed the captured total, and a line never returns more units than
 * were bought. Replaying the same idempotency key with the same request
 * returns the original entry without double-refunding (or double-restocking);
 * reusing the key for a different request is rejected. Line refunds restock
 * the returned units; amount-only refunds return no goods and restock
 * nothing. All money stays in integer cents.
 */
export function createRefund(
  store: JsonStore,
  userId: string,
  orderId: string,
  input: RefundInput,
  now = new Date(),
): RefundResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    if (!input.idempotencyKey) return { ok: false, error: "MISSING_IDEMPOTENCY_KEY" } as const;

    // Idempotent replay is checked before the transition guard so a retry of
    // the refund that completed the order still replays instead of erroring.
    const prior = order.refunds.find((r) => r.idempotencyKey === input.idempotencyKey);
    if (prior) {
      if (entryFingerprint(prior) === refundFingerprint(input)) {
        return { ok: true, order, refund: prior, replayed: true } as const;
      }
      return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" } as const;
    }

    if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      return { ok: false, error: "INVALID_TRANSITION" } as const;
    }
    if (!REFUND_REASONS.includes(input.reason)) return { ok: false, error: "INVALID_REASON" } as const;

    const remaining = refundableCents(order);
    let lines: RefundLine[] = [];
    let amountCents: number;

    if (input.kind === "amount") {
      if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
        return { ok: false, error: "INVALID_AMOUNT" } as const;
      }
      amountCents = input.amountCents;
    } else {
      if (!input.lines?.length) return { ok: false, error: "EMPTY_REFUND" } as const;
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
      amountCents = 0;
      for (const [productId, quantity] of merged) {
        const orderLine = order.lines.find((l) => l.productId === productId)!;
        const refundableQuantity = orderLine.quantity - refundedQuantity(order, productId);
        if (quantity > refundableQuantity) {
          return {
            ok: false,
            error: "EXCEEDS_LINE_QUANTITY",
            productId,
            requested: quantity,
            refundableQuantity,
          } as const;
        }
        // Price returned units from the line's allocated share of the
        // charged total (discount removed, tax added back), not list price.
        const alreadyReturned = refundedQuantity(order, productId);
        const lineAmount =
          lineReturnedValueCents(order, productId, alreadyReturned + quantity) -
          lineReturnedValueCents(order, productId, alreadyReturned);
        // restockedQuantity is only recorded when it differs from quantity
        // (scrapped units), keeping ordinary ledger lines in their old shape.
        lines.push({
          productId,
          quantity,
          amountCents: lineAmount,
          ...(input.restock === false ? { restockedQuantity: 0 } : {}),
        });
        amountCents += lineAmount;
      }
    }

    if (amountCents > remaining) {
      return {
        ok: false,
        error: "EXCEEDS_REFUNDABLE",
        requestedCents: amountCents,
        refundableCents: remaining,
      } as const;
    }

    const refund = appendRefund(data, order, lines, amountCents, input.reason, input.idempotencyKey, now);
    return { ok: true, order, refund, replayed: false } as const;
  });
}

/**
 * Refund everything still refundable in one entry: the remaining cents, with
 * all not-yet-returned units restocked. When earlier amount-only refunds
 * already consumed part of the money, the remaining cents are allocated
 * across the remaining lines in order so the entry's lines still sum to its
 * amount. Kept as the one-click full-refund path; partial refunds go
 * through `createRefund`.
 */
export function refundOrder(
  store: JsonStore,
  userId: string,
  orderId: string,
  now = new Date(),
  reason: RefundReason = "RETURN",
): RefundResult {
  return store.update((data) => {
    const order = data.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, error: "UNKNOWN_ORDER" } as const;
    if (order.userId !== userId) return { ok: false, error: "NOT_OWNED" } as const;
    if (order.status !== "PAID" && order.status !== "PARTIALLY_REFUNDED") {
      return { ok: false, error: "INVALID_TRANSITION" } as const;
    }
    if (!REFUND_REASONS.includes(reason)) return { ok: false, error: "INVALID_REASON" } as const;

    const remaining = refundableCents(order);
    let unallocated = remaining;
    const lines: RefundLine[] = [];
    for (const orderLine of order.lines) {
      const quantity = orderLine.quantity - refundedQuantity(order, orderLine.productId);
      if (quantity <= 0) continue;
      const lineRemaining =
        lineRefundableCents(order, orderLine.productId) -
        lineReturnedValueCents(order, orderLine.productId, refundedQuantity(order, orderLine.productId));
      const allocated = Math.min(lineRemaining, unallocated);
      lines.push({ productId: orderLine.productId, quantity, amountCents: allocated });
      unallocated -= allocated;
    }
    const refund = appendRefund(
      data,
      order,
      lines,
      remaining,
      reason,
      `full:${order.id}:${order.refunds.length}`,
      now,
    );
    return { ok: true, order, refund, replayed: false } as const;
  });
}

export function ordersForUser(store: JsonStore, userId: string, now = new Date()): Order[] {
  expireReservations(store, now);
  return store
    .read()
    .orders.filter((o) => o.userId === userId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Demo secret for PSP callbacks; override via env outside local demos. */
export function pspSecret(): string {
  return process.env.PSP_WEBHOOK_SECRET ?? "demo-psp-secret-change-me";
}
