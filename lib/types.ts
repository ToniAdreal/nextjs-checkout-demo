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

export type OrderStatus = "PENDING" | "PAID" | "REFUNDED" | "EXPIRED";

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

export interface Order {
  id: string;
  userId: string;
  lines: OrderLine[];
  totalCents: number;
  status: OrderStatus;
  /** Client-supplied key making checkout retries safe (same key → same order). */
  idempotencyKey: string;
  /** Mock PSP capture reference, set when the order becomes PAID. */
  captureRef: string | null;
  /** Mock PSP refund reference, set when the order becomes REFUNDED. */
  refundRef: string | null;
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
