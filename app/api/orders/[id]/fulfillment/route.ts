import { advanceFulfillment, type FulfillmentInput } from "@/lib/fulfillment";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * POST /api/orders/:id/fulfillment
 * Body: `{ to: "FULFILLING" }`, `{ to: "SHIPPED", carrier, trackingNumber }`,
 * or `{ to: "DELIVERED" }`. Exactly one legal step per call; skip-level,
 * repeat, and backwards moves are rejected with the from/to pair.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await params;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError("MALFORMED", 400);
  }
  const to = body.to;
  if (to !== "FULFILLING" && to !== "SHIPPED" && to !== "DELIVERED") {
    return jsonError("INVALID_TRANSITION", 400);
  }
  const input: FulfillmentInput =
    to === "SHIPPED"
      ? {
          to,
          carrier: typeof body.carrier === "string" ? body.carrier : "",
          trackingNumber: typeof body.trackingNumber === "string" ? body.trackingNumber : "",
        }
      : { to };

  const result = advanceFulfillment(getStore(), user.id, id, input);
  if (!result.ok) {
    const status =
      result.error === "UNKNOWN_ORDER"
        ? 404
        : result.error === "INVALID_TRANSITION" || result.error === "NOT_OWNED" ||
            result.error === "ORDER_NOT_PAID" || result.error === "ORDER_REFUNDED"
          ? 409
          : 400;
    return Response.json(result, { status });
  }
  return Response.json({ ok: true, order: result.order, progress: result.progress });
}
