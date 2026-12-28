import { jsonError, wishlistOwner } from "@/lib/http";
import { getStore } from "@/lib/store";
import { addToWishlist, listWishlist, removeFromWishlist } from "@/lib/wishlist";

/**
 * Wishlist for the signed-in account, or for a guest presenting their
 * `guestId` (query param on GET/DELETE, body field on POST). A session
 * always wins over a presented guest id, so a signed-in shopper can
 * never read or mutate a guest list by naming it.
 *
 * GET    /api/wishlist?guestId=…        list with price-drop flags
 * POST   /api/wishlist { productId, guestId? }   save (idempotent)
 * DELETE /api/wishlist?productId=…&guestId=…     remove
 */
export async function GET(req: Request): Promise<Response> {
  const owner = await wishlistOwner(new URL(req.url).searchParams.get("guestId"));
  if (!owner) return jsonError("UNAUTHENTICATED", 401);
  const result = listWishlist(getStore(), owner);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, items: result.items });
}

export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    productId?: string;
    guestId?: string;
  } | null;
  if (!body?.productId) return jsonError("MISSING_FIELDS", 400);
  const owner = await wishlistOwner(body.guestId);
  if (!owner) return jsonError("UNAUTHENTICATED", 401);
  const result = addToWishlist(getStore(), owner, body.productId);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json(
    { ok: true, outcome: result.outcome, entry: result.entry },
    { status: result.outcome === "added" ? 201 : 200 },
  );
}

export async function DELETE(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const productId = params.get("productId");
  if (!productId) return jsonError("MISSING_FIELDS", 400);
  const owner = await wishlistOwner(params.get("guestId"));
  if (!owner) return jsonError("UNAUTHENTICATED", 401);
  const result = removeFromWishlist(getStore(), owner, productId);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, outcome: result.outcome });
}
