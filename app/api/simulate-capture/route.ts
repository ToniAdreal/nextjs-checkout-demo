import { applyPspCallback, pspSecret, signCallback } from "@/lib/checkout";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * Demo-only stand-in for the PSP: builds a capture callback for one of the
 * signed-in user's own orders, signs it exactly like the provider would, and
 * feeds it through the same verification path as /api/webhooks/psp.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { orderId?: string } | null;
  if (!body?.orderId) return jsonError("MISSING_FIELDS", 400);
  const store = getStore();
  const order = store.read().orders.find((o) => o.id === body.orderId);
  if (!order || order.userId !== user.id) return jsonError("UNKNOWN_ORDER", 404);
  const rawBody = JSON.stringify({
    orderId: order.id,
    event: "capture.succeeded",
    captureRef: `cap_${order.id.slice(4)}`,
  });
  const result = applyPspCallback(store, rawBody, signCallback(rawBody, pspSecret()), pspSecret());
  if (!result.ok) return jsonError(result.error, 400);
  return Response.json({ ok: true, order: result.order, applied: result.applied });
}
