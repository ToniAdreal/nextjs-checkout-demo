export interface User {
  id: string;
  email: string;
  /** scrypt hash in `saltHex:hashHex` form — never a plaintext password. */
  passwordHash: string;
  createdAt: string;
}

export interface Session {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

export interface Product {
  id: string;
  name: string;
  description: string;
  /** Catalog category, used by search facets. */
  category: string;
  /** Integer minor units (cents) to avoid float drift in money math. */
  priceCents: number;
  /** Seed on-hand inventory for a fresh store; live levels live in StoreData. */
  stock: number;
  /** Discontinued products stay in saved wishlists but cannot be bought. */
  discontinued?: boolean;
}

/**
 * One saved wishlist item. The price is snapshotted at save time (integer
 * cents) so a later catalog price can be compared against what the shopper
 * saw when they saved it; that comparison drives the price-drop flag.
 */
export interface WishlistEntry {
  productId: string;
  /** Catalog price when the item was saved, integer cents. */
  priceAtSaveCents: number;
  /** ISO timestamp of the save; merge conflicts keep the earlier entry. */
  savedAt: string;
}

export interface CartItem {
  productId: string;
  quantity: number;
}

export type OrderStatus = "PENDING" | "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "EXPIRED" | "CANCELED";

/** Velocity dimensions a checkout attempt is counted on. */
export type FraudSignalKind = "account" | "cardFingerprint" | "shippingAddress" | "device" | "giftCard" | "promoCode";

export type FraudDecision = "allow" | "review" | "block";

/** One velocity rule that fired: the signal, its window, and the count that crossed. */
export interface FraudHit {
  signal: FraudSignalKind;
  windowMs: number;
  /** Attempts on this signal inside the window, including the current one. */
  count: number;
  level: "review" | "block";
  /** Threshold the count reached (review or block threshold of the rule). */
  threshold: number;
}

/**
 * One recorded checkout attempt for velocity counting. Signal values are
 * stored only as SHA-256 hashes (`signalHashes`), never raw: a card
 * fingerprint or address key is enough to count repeats without keeping
 * the identifier itself. Blocked and malformed attempts are recorded too,
 * so hammering past a block keeps counting.
 */
export interface FraudAttempt {
  id: string;
  userId: string;
  signalHashes: Partial<Record<FraudSignalKind, string>>;
  decision: FraudDecision;
  hits: FraudHit[];
  /** Order the attempt created, or null when blocked/malformed/refused later. */
  orderId: string | null;
  /** True when the supplied signals were malformed and the attempt failed closed. */
  malformed: boolean;
  createdAt: string;
}

/**
 * Fraud-velocity verdict frozen on an order at checkout: the decision, the
 * named hits behind it, and the manual-review disposition when the order
 * was held. A PENDING review blocks capture; RELEASE lets it proceed,
 * REJECT cancels the order and releases its holds.
 */
export interface OrderFraud {
  attemptId: string;
  decision: FraudDecision;
  hits: FraudHit[];
  review: {
    status: "PENDING" | "RELEASED" | "REJECTED";
    decidedBy: string | null;
    decidedAt: string | null;
    note: string | null;
  } | null;
}

export type PriceLockStatus =
  | "ACTIVE"
  | "AWAITING_CONFIRMATION"
  | "CONFIRMED"
  | "HONORED"
  | "PRICE_DROP_APPLIED"
  | "DECLINED";

/** One line of a pending reprice: what was locked vs what the catalog now says. */
export interface PendingRepriceLine {
  productId: string;
  quantity: number;
  lockedUnitPriceCents: number;
  currentUnitPriceCents: number;
}

/**
 * A price increase discovered after the lock expired, held for explicit
 * customer confirmation. Capture is refused while this is pending; the
 * snapshot is refreshed if prices move again before the customer decides,
 * and accepting a larger increase than the one shown requires a fresh
 * confirmation of the new amount.
 */
export interface PendingReprice {
  lines: PendingRepriceLine[];
  lockedSubtotalCents: number;
  currentSubtotalCents: number;
  /** currentSubtotalCents - lockedSubtotalCents; positive while pending. */
  deltaCents: number;
  evaluatedAt: string;
}

/**
 * Checkout price lock: the merchandise prices shown at checkout start are
 * frozen until `expiresAt` (at or after that instant the lock has lapsed).
 * Inside the window a catalog increase is absorbed by the merchant
 * (`absorbedIncreaseCents`) and capture proceeds at the locked total;
 * a decrease always benefits the customer (`priceDropCents`, applied to
 * the order total before capture). After expiry an increase never charges
 * silently: it parks in `pendingReprice` until the customer confirms
 * (fresh lock at the new prices) or declines (order canceled, holds and
 * gift-card share released).
 */
export interface OrderPriceLock {
  status: PriceLockStatus;
  lockedAt: string;
  expiresAt: string;
  /** Lock lifetime, reused to renew the lock when a reprice is confirmed. */
  ttlMs: number;
  lockedSubtotalCents: number;
  lockedTotalCents: number;
  pendingReprice: PendingReprice | null;
  absorbedIncreaseCents: number;
  priceDropCents: number;
  decidedAt: string | null;
}

/** Why a refund was issued; recorded on every ledger entry. */
export type RefundReason = "RETURN" | "DAMAGED" | "DUPLICATE_CHARGE" | "PRICE_ADJUSTMENT" | "OTHER";

/** One order line's share of a refund: returned quantity and its money value. */
export interface RefundLine {
  productId: string;
  /** Units returned by this refund (restocked); 0 for amount-only refunds. */
  quantity: number;
  /** Integer cents attributed to this line; lines of an entry sum to its amount. */
  amountCents: number;
  /**
   * Units that went back on the shelf. Defaults to `quantity`; an inspected
   * return that is scrapped records 0 here while `quantity` still counts
   * the unit as returned for quantity caps and money reconciliation.
   */
  restockedQuantity?: number;
}

/**
 * One entry in an order's refund ledger. The ledger is the source of truth:
 * refunded totals, per-line returned quantities, and the order's refund
 * status (PAID → PARTIALLY_REFUNDED → REFUNDED) are all derived from it.
 */
export interface RefundEntry {
  id: string;
  /** Lines this refund returned; empty for amount-only refunds (no goods returned). */
  lines: RefundLine[];
  /** Total refunded by this entry, integer cents. */
  amountCents: number;
  reason: RefundReason;
  /** Mock PSP refund reference for this entry. */
  refundRef: string;
  /** Client-supplied key: replaying it returns this entry instead of double-refunding. */
  idempotencyKey: string;
  /** Share of this refund credited back to the gift card (0 when none was used). */
  giftCardCents: number;
  /** Share returned to the payment card; giftCardCents + cardCents = amountCents. */
  cardCents: number;
  /**
   * True when the parcel had already shipped at refund time: the refund is
   * tied to a goods return. False for direct pre-shipment refunds.
   */
  returnPath: boolean;
  createdAt: string;
}

export type FulfillmentStatus = "UNFULFILLED" | "FULFILLING" | "SHIPPED" | "DELIVERED";

export interface FulfillmentEvent {
  status: FulfillmentStatus;
  at: string;
}

/**
 * Fulfillment axis of an order, independent of the payment status:
 * UNFULFILLED -> FULFILLING -> SHIPPED -> DELIVERED. Carrier and tracking
 * number are recorded at shipping; history is the audit trail.
 */
export interface Fulfillment {
  status: FulfillmentStatus;
  carrier: string | null;
  trackingNumber: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
  history: FulfillmentEvent[];
}

export type ReservationStatus = "ACTIVE" | "CONSUMED" | "EXPIRED";

/**
 * Inventory hold placed atomically at checkout. ACTIVE holds subtract from
 * availability until `expiresAt`; capture converts the hold to a real stock
 * deduction (CONSUMED), expiry releases it and expires the order.
 */
export interface Reservation {
  status: ReservationStatus;
  /** ISO timestamp; at or after this instant the hold no longer counts. */
  expiresAt: string;
}

export interface OrderLine {
  productId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
}

/** One line's allocated share of an order's discount, tax, and shipping. */
export interface PricedLine {
  productId: string;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  shippingCents: number;
  /** subtotal - discount + tax + shipping; lines sum to the order total. */
  totalCents: number;
}

/**
 * Persisted order total breakdown: subtotal - discount + tax + shipping =
 * total, each component also allocated per line so refunds reconcile to
 * the cent against what was actually charged.
 */
export interface OrderPricing {
  promoCode: string | null;
  region: string | null;
  taxRateBps: number;
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
  /** Whether line refunds return the allocated shipping share. */
  refundShipping: boolean;
  /** Prepaid gift-card/store-credit share of the total (balance spent first). */
  giftCardCents: number;
  /** Remainder charged to the payment card; giftCardCents + cardCents = totalCents. */
  cardCents: number;
  lines: PricedLine[];
}

export interface Order {
  id: string;
  userId: string;
  lines: OrderLine[];
  /** Charged total; always equals pricing.totalCents. */
  totalCents: number;
  pricing: OrderPricing;
  status: OrderStatus;
  /** Client-supplied key making checkout retries safe (same key → same order). */
  idempotencyKey: string;
  /** Mock PSP capture reference, set when the order becomes PAID. */
  captureRef: string | null;
  /** Mock PSP refund reference of the most recent refund, or null before any refund. */
  refundRef: string | null;
  /** Refund ledger entries in issue order; totals and refund status derive from it. */
  refunds: RefundEntry[];
  /** Inventory hold for this order; null only for orders predating reservations. */
  reservation: Reservation | null;
  /** Gift card that funded part of this order, or null. Code is never stored. */
  giftCardId: string | null;
  giftCardLast4: string | null;
  /** Fulfillment lifecycle (separate axis from the payment status). */
  fulfillment: Fulfillment;
  /** Fraud-velocity verdict when checkout supplied signals, else null. */
  fraud: OrderFraud | null;
  /** Checkout price lock; null only for orders predating price locking. */
  priceLock: OrderPriceLock | null;
  createdAt: string;
  updatedAt: string;
}

export type GiftCardStatus = "active" | "redeemed" | "expired" | "void";

export interface GiftCardLedgerEntry {
  id: string;
  kind: "ISSUE" | "REDEEM" | "REFUND" | "RELEASE" | "VOID";
  /** Signed cents: credits positive, debits negative. Entries sum to the balance. */
  amountCents: number;
  balanceAfterCents: number;
  orderId: string | null;
  refundId: string | null;
  createdAt: string;
}

/**
 * Prepaid gift card / store credit. Only the SHA-256 fingerprint of the
 * code is persisted; status is derived (voidedAt / expiresAt / balance).
 * `version` increments on every ledger entry and guards redemption
 * against double-spend (optimistic concurrency).
 */
export interface GiftCard {
  id: string;
  codeFingerprint: string;
  last4: string;
  initialCents: number;
  balanceCents: number;
  version: number;
  expiresAt: string;
  voidedAt: string | null;
  createdAt: string;
  ledger: GiftCardLedgerEntry[];
}

export type ReturnStatus =
  | "REQUESTED"
  | "APPROVED"
  | "REJECTED"
  | "IN_TRANSIT"
  | "INSPECTED"
  | "REFUNDED"
  | "SCRAPPED";

/** Why the customer is sending goods back; recorded on the RMA request. */
export type ReturnReasonCode = "CHANGED_MIND" | "WRONG_SIZE" | "DEFECTIVE" | "DAMAGED_IN_TRANSIT" | "OTHER";

export interface ReturnLine {
  productId: string;
  quantity: number;
}

export interface ReturnHistoryEvent {
  status: ReturnStatus;
  at: string;
}

/**
 * One returns (RMA) request against a delivered order:
 * REQUESTED -> APPROVED/REJECTED -> IN_TRANSIT -> INSPECTED ->
 * REFUNDED (inspection passed, units restock) or SCRAPPED (inspection
 * failed, refund still issued, units never restock). Settlement appends
 * to the order's refund ledger under a deterministic idempotency key
 * derived from this RMA's id, so settling twice refunds once.
 */
export interface ReturnRequest {
  id: string;
  orderId: string;
  userId: string;
  lines: ReturnLine[];
  reasonCode: ReturnReasonCode;
  status: ReturnStatus;
  /** Client-supplied key: replaying it returns this RMA, never a duplicate. */
  idempotencyKey: string;
  /** Delivered-at plus the return window; requests after this are refused. */
  windowEndsAt: string;
  carrier: string | null;
  trackingNumber: string | null;
  /** Inspection verdict recorded at INSPECTED; decides restock vs scrap. */
  inspection: { outcome: "RESTOCK" | "SCRAP"; note: string | null; at: string } | null;
  /** Operator note on approval/rejection, when given. */
  decisionNote: string | null;
  /** Refund ledger entry id issued at settlement, or null before it. */
  refundId: string | null;
  history: ReturnHistoryEvent[];
  createdAt: string;
  updatedAt: string;
}

export type LoyaltyTier = "bronze" | "silver" | "gold";

/**
 * One grant of loyalty points. Points are spent FIFO by expiry (earliest
 * `expiresAt` first), so each grant keeps its own remaining balance and
 * expiry instead of collapsing into a single number. At or after
 * `expiresAt` the remaining points are expired and unspendable.
 */
export interface LoyaltyLot {
  id: string;
  /** Order that earned these points, or null for a manual grant. */
  sourceOrderId: string | null;
  pointsGranted: number;
  pointsRemaining: number;
  earnedAt: string;
  expiresAt: string;
}

export interface LoyaltyAllocation {
  lotId: string;
  points: number;
}

/**
 * One entry in a loyalty account's ledger. `points` is signed (earn
 * positive, redeem/expire/clawback negative) and entries sum to the
 * available balance; `allocations` records exactly which lots a debit
 * consumed, so a redemption can be audited lot by lot.
 */
export interface LoyaltyLedgerEntry {
  id: string;
  kind: "EARN" | "REDEEM" | "EXPIRE" | "CLAWBACK";
  points: number;
  balanceAfter: number;
  orderId: string | null;
  /** Client/operator key: replaying it returns this entry, never a double-apply. */
  idempotencyKey: string;
  /** Canonical request shape the key was first used with; reuse with a different shape conflicts. */
  requestFingerprint: string;
  allocations: LoyaltyAllocation[];
  /** Redeem only: discount value of the points, integer cents (1 point = 1 cent). */
  discountCents: number;
  /** Clawback only: points that could not be taken back because they were already spent/expired. */
  shortfallPoints: number;
  createdAt: string;
}

export interface LoyaltyAccount {
  userId: string;
  lots: LoyaltyLot[];
  ledger: LoyaltyLedgerEntry[];
}

export type SubscriptionPlanId = "basic" | "pro" | "team";

export type SubscriptionStatus = "trialing" | "active" | "past_due" | "canceled";

/**
 * One entry in a subscription's billing ledger. `amountCents` is what the
 * mock PSP was asked to collect for this entry (0 for trials, scheduled
 * downgrades, and cancellations); successful CHARGE / PRORATION entries
 * sum to everything the subscriber has paid.
 */
export interface BillingLedgerEntry {
  id: string;
  kind:
    | "TRIAL_START"
    | "CHARGE"
    | "CHARGE_FAILED"
    | "PRORATION"
    | "PLAN_CHANGE"
    | "PLAN_CHANGE_SCHEDULED"
    | "CANCEL"
    | "DUNNING_EXHAUSTED";
  amountCents: number;
  planId: SubscriptionPlanId;
  /** Billing period this entry pays for, when it pays for one. */
  periodStart: string | null;
  periodEnd: string | null;
  createdAt: string;
}

/** Dunning state while a renewal charge is failing; null when paid up. */
export interface DunningState {
  /** Amount of the failed renewal charge, integer cents. */
  failedAmountCents: number;
  /** Charge attempts so far for this renewal, including the first failure. */
  attempts: number;
  /** When the next retry may run; retries land at due+1d, due+3d, due+7d. */
  nextRetryAt: string;
  /** Entitlement is retained through the grace period; at this instant it ends. */
  graceEndsAt: string;
}

/**
 * One recurring subscription: trialing -> active -> (past_due -> active |
 * canceled), with cancellation either immediate (status flips now,
 * entitlement runs to `entitlementEndsAt`, the paid-through date) or at
 * period end (`cancelAtPeriodEnd`, status flips when the period closes).
 * `anchorDay` is the billing day-of-month, clamped to month end for short
 * months and restored afterwards (Jan 31 -> Feb 28 -> Mar 31).
 */
export interface Subscription {
  id: string;
  userId: string;
  planId: SubscriptionPlanId;
  /** Downgrade target taking effect at the next cycle, or null. */
  pendingPlanId: SubscriptionPlanId | null;
  status: SubscriptionStatus;
  anchorDay: number;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  trialEndsAt: string | null;
  /** End of the last period actually paid for (trial end while trialing). */
  paidThrough: string | null;
  cancelAtPeriodEnd: boolean;
  canceledAt: string | null;
  /** When entitlement actually stops; set on cancellation / dunning exhaustion. */
  entitlementEndsAt: string | null;
  dunning: DunningState | null;
  /** Client-supplied key: replaying it returns this subscription, never a duplicate. */
  idempotencyKey: string;
  requestFingerprint: string;
  ledger: BillingLedgerEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface StoreData {
  users: User[];
  sessions: Session[];
  orders: Order[];
  giftCards: GiftCard[];
  /** Live on-hand units per product id (physical stock not yet captured). */
  inventory: Record<string, number>;
  /** Wishlist entries keyed by owner id (`guest_…` anonymous or `usr_…` account). */
  wishlists: Record<string, WishlistEntry[]>;
  /** Returns (RMA) requests across all orders, in creation order. */
  returns: ReturnRequest[];
  /** Loyalty points accounts keyed by user id. */
  loyalty: Record<string, LoyaltyAccount>;
  /** Recurring subscriptions across all users, in creation order. */
  subscriptions: Subscription[];
  /** Checkout attempts recorded for fraud-velocity counting, in order. */
  fraudAttempts: FraudAttempt[];
}
