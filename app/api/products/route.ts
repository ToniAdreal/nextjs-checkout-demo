import { inventorySnapshot } from "@/lib/checkout";
import { PRODUCTS } from "@/lib/products";
import { getStore } from "@/lib/store";

/** Catalog with live availability (onHand minus active reservations). */
export async function GET(): Promise<Response> {
  const levels = new Map(inventorySnapshot(getStore()).map((l) => [l.productId, l]));
  return Response.json({
    ok: true,
    products: PRODUCTS.map((p) => ({ ...p, availability: levels.get(p.id) ?? null })),
  });
}
