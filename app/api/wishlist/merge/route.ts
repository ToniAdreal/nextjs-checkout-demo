import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";
import { mergeWishlist } from "@/lib/wishlist";

/**
 * POST /api/wishlist/merge — { guestId } folds the guest wishlist into
 * the signed-in account's list on login (union by product, earlier save
 * wins conflicts, guest list cleared). Requires a session: the account
 * side always comes from the session cookie, never from the body, so a
 * guest list can only be merged into the caller's own account.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { guestId?: string } | null;
  if (!body?.guestId) return jsonError("MISSING_FIELDS", 400);
  const result = mergeWishlist(getStore(), body.guestId, user.id);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({
    ok: true,
    added: result.added,
    kept: result.kept,
    total: result.total,
    items: result.items,
  });
}
