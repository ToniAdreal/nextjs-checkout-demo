import { currentUser, jsonError } from "@/lib/http";
import { createSubscription, listSubscriptions, SUBSCRIPTION_PLANS } from "@/lib/subscriptions";
import { getStore } from "@/lib/store";

/**
 * GET /api/subscriptions — the signed-in shopper's subscriptions with
 * plan, status, entitlement, next billing instant, dunning state, and
 * the full billing ledger, plus the plan catalog.
 */
export async function GET(): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const result = listSubscriptions(getStore(), user.id);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, plans: SUBSCRIPTION_PLANS, subscriptions: result.subscriptions });
}

/**
 * POST /api/subscriptions — { planId, trialDays?, idempotencyKey,
 * chargeSucceeds? } starts a subscription. `chargeSucceeds: false`
 * simulates a declined first charge (mock PSP) and lands in dunning.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as {
    planId?: string;
    trialDays?: number;
    idempotencyKey?: string;
    chargeSucceeds?: boolean;
  } | null;
  if (!body || !body.planId || !body.idempotencyKey) return jsonError("MISSING_FIELDS", 400);
  const result = createSubscription(
    getStore(),
    user.id,
    { planId: body.planId, trialDays: body.trialDays, idempotencyKey: body.idempotencyKey },
    { chargeSucceeds: body.chargeSucceeds },
  );
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, outcome: result.outcome, subscription: result.subscription });
}
