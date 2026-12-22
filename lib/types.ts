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
  /** Integer minor units (cents) to avoid float drift in money math. */
  priceCents: number;
  /** Seed on-hand inventory for a fresh store; live levels live in StoreData. */
  stock: number;
}

export interface CartItem {
  productId: string;
  quantity: number;
}

export type OrderStatus = "PENDING" | "PAID" | "PARTIALLY_REFUNDED" | "REFUNDED" | "EXPIRED";

/** Why a refund was issued; recorded on every ledger entry. */
export type RefundReason = "RETURN" | "DAMAGED" | "DUPLICATE_CHARGE" | "PRICE_ADJUSTMENT" | "OTHER";

/** One order line's share of a refund: returned quantity and its money value. */
export interface RefundLine {
  productId: string;
  /** Units returned by this refund (restocked); 0 for amount-only refunds. */
  quantity: number;
  /** Integer cents attributed to this line; lines of an entry sum to its amount. */
  amountCents: number;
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
  createdAt: string;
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
  createdAt: string;
  updatedAt: string;
}

export interface StoreData {
  users: User[];
  sessions: Session[];
  orders: Order[];
  /** Live on-hand units per product id (physical stock not yet captured). */
  inventory: Record<string, number>;
}
