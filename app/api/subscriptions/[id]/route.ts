import { currentUser, jsonError } from "@/lib/http";
import { cancelSubscription, changePlan, processDueBilling } from "@/lib/subscriptions";
import { getStore } from "@/lib/store";

/**
 * POST /api/subscriptions/:id — one billing action per call:
 * { action: "process_billing", chargeSucceeds? } runs the due renewal /
 * trial conversion / dunning retry; { action: "change_plan", planId,
 * chargeSucceeds? } upgrades now (prorated) or schedules a downgrade;
 * { action: "cancel", mode: "immediate" | "period_end" } cancels while
 * honoring the paid-through date. `chargeSucceeds: false` simulates a
 * declined mock-PSP charge.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => null)) as {
    action?: string;
    planId?: string;
    mode?: string;
    chargeSucceeds?: boolean;
  } | null;
  if (!body?.action) return jsonError("MISSING_FIELDS", 400);
  const store = getStore();
  const options = { chargeSucceeds: body.chargeSucceeds };
  const result =
    body.action === "process_billing"
      ? processDueBilling(store, user.id, id, options)
      : body.action === "change_plan" && body.planId
        ? changePlan(store, user.id, id, body.planId, options)
        : body.action === "cancel" && (body.mode === "immediate" || body.mode === "period_end")
          ? cancelSubscription(store, user.id, id, body.mode, options)
          : null;
  if (!result) return jsonError("UNKNOWN_ACTION", 400);
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json(result);
}
