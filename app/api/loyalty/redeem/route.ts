import { currentUser, jsonError } from "@/lib/http";
import { redeemPoints } from "@/lib/loyalty";
import { getStore } from "@/lib/store";

/**
 * POST /api/loyalty/redeem — { points, idempotencyKey } redeems points
 * for discount value (1 point = 1 cent, minimum 100), consuming lots
 * FIFO by expiry. Replaying the key returns the original redemption.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { points?: number; idempotencyKey?: string } | null;
  if (!body || typeof body.points !== "number" || !body.idempotencyKey) return jsonError("MISSING_FIELDS", 400);
  const result = redeemPoints(getStore(), user.id, { points: body.points, idempotencyKey: body.idempotencyKey });
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({
    ok: true,
    outcome: result.outcome,
    points: result.points,
    discountCents: result.discountCents,
    account: result.account,
  });
}
