import { currentUser, jsonError } from "@/lib/http";
import { earnPointsForOrder } from "@/lib/loyalty";
import { getStore } from "@/lib/store";

/**
 * POST /api/loyalty/earn — { orderId } earns points for one of the
 * signed-in shopper's captured orders (1 point per whole dollar charged
 * to the payment card, tier-multiplied). Once per order: a replay
 * returns the original grant with outcome "replayed".
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { orderId?: string } | null;
  if (!body?.orderId) return jsonError("MISSING_FIELDS", 400);
  const result = earnPointsForOrder(getStore(), user.id, body.orderId);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json(
    { ok: true, outcome: result.outcome, points: result.points, tier: result.tier, account: result.account },
    { status: result.outcome === "earned" ? 201 : 200 },
  );
}
