import { createCheckout } from "@/lib/checkout";
import type { FraudSignals } from "@/lib/fraudVelocity";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";
import type { CartItem } from "@/lib/types";

/**
 * POST /api/checkout — { items, idempotencyKey, promoCode?, region?,
 * giftCardCode?, giftCardExpectedVersion?, fraudSignals? }. A gift card spends first;
 * the payment card is charged the remainder (see pricing split).
 * At most one promo code per order: a `promoCodes` array with more than
 * one entry is rejected instead of silently stacking or picking one.
 * The created order carries the full pricing breakdown.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as {
    items?: CartItem[];
    idempotencyKey?: string;
    promoCode?: string;
    promoCodes?: string[];
    region?: string;
    giftCardCode?: string;
    giftCardExpectedVersion?: number;
    fraudSignals?: FraudSignals;
  } | null;
  if (!body || !Array.isArray(body.items)) return jsonError("MISSING_FIELDS", 400);
  if (Array.isArray(body.promoCodes) && body.promoCodes.length > 1) {
    return jsonError("MULTIPLE_PROMOS", 400);
  }
  const promoCode =
    typeof body.promoCode === "string" && body.promoCode.trim()
      ? body.promoCode
      : Array.isArray(body.promoCodes) && body.promoCodes.length === 1
        ? body.promoCodes[0]
        : undefined;
  const result = createCheckout(getStore(), user.id, body.items, body.idempotencyKey ?? "", new Date(), {
    promoCode,
    region: typeof body.region === "string" && body.region.trim() ? body.region : undefined,
    giftCardCode: typeof body.giftCardCode === "string" && body.giftCardCode.trim() ? body.giftCardCode : undefined,
    giftCardExpectedVersion:
      typeof body.giftCardExpectedVersion === "number" ? body.giftCardExpectedVersion : undefined,
    // Passed through unvalidated on purpose: malformed signals must reach
    // the velocity check and fail closed there, not be silently dropped.
    fraudSignals: body.fraudSignals,
  });
  if (!result.ok) {
    if (result.error === "INSUFFICIENT_STOCK") {
      return Response.json({ ok: false, error: result.error, shortages: result.shortages }, { status: 409 });
    }
    return Response.json(result, { status: 400 });
  }
  return Response.json({ ok: true, order: result.order, created: result.created }, { status: result.created ? 201 : 200 });
}
