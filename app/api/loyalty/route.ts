import { currentUser, jsonError } from "@/lib/http";
import { getLoyaltyAccount } from "@/lib/loyalty";
import { getStore } from "@/lib/store";

/**
 * GET /api/loyalty — the signed-in shopper's points account: spendable
 * balance, points expiring within 30 days, lifetime totals, tier, lots
 * in spend order, and the full ledger. Expiry is swept before reading,
 * so the balance never includes expired points.
 */
export async function GET(): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const result = getLoyaltyAccount(getStore(), user.id);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, account: result.account });
}
