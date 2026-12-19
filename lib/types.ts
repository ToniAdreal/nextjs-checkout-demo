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
}

export interface CartItem {
  productId: string;
  quantity: number;
}

export type OrderStatus = "PENDING" | "PAID" | "REFUNDED";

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
  createdAt: string;
  updatedAt: string;
}

export interface StoreData {
  users: User[];
  sessions: Session[];
  orders: Order[];
}
