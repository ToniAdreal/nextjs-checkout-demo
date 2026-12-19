import type { CartItem } from "./types";

export function addToCart(items: CartItem[], productId: string): CartItem[] {
  const existing = items.find((i) => i.productId === productId);
  if (existing) {
    return items.map((i) => (i.productId === productId ? { ...i, quantity: i.quantity + 1 } : i));
  }
  return [...items, { productId, quantity: 1 }];
}

export function setQuantity(items: CartItem[], productId: string, quantity: number): CartItem[] {
  if (quantity <= 0) return items.filter((i) => i.productId !== productId);
  return items.map((i) => (i.productId === productId ? { ...i, quantity } : i));
}

export function cartCount(items: CartItem[]): number {
  return items.reduce((sum, i) => sum + i.quantity, 0);
}
