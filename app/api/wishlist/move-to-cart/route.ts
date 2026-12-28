import { jsonError, wishlistOwner } from "@/lib/http";
import { getStore } from "@/lib/store";
import type { CartItem } from "@/lib/types";
import { moveWishlistToCart } from "@/lib/wishlist";

/**
 * POST /api/wishlist/move-to-cart — { productId, cart, guestId? } moves
 * one saved item into the caller's cart (the cart itself is client-held,
 * so the updated cart comes back in the response). Out-of-stock,
 * discontinued, or removed products are refused by name (409) and the
 * wishlist entry is kept.
 */
export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    productId?: string;
    cart?: CartItem[];
    guestId?: string;
  } | null;
  if (!body?.productId || !Array.isArray(body.cart)) return jsonError("MISSING_FIELDS", 400);
  const owner = await wishlistOwner(body.guestId);
  if (!owner) return jsonError("UNAUTHENTICATED", 401);
  const result = moveWishlistToCart(getStore(), owner, body.productId, body.cart);
  if (!result.ok) {
    const status = result.error === "NOT_IN_WISHLIST" ? 404 : 409;
    return Response.json(result, { status });
  }
  return Response.json({ ok: true, cart: result.cart, entry: result.entry });
}
