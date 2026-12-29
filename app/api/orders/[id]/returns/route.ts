import { currentUser, jsonError } from "@/lib/http";
import { createReturn, returnsForOrder } from "@/lib/returns";
import { getStore } from "@/lib/store";
import type { ReturnReasonCode } from "@/lib/types";

/**
 * GET /api/orders/:id/returns — RMAs opened against this order.
 * POST /api/orders/:id/returns — open an RMA:
 * `{ lines: [{ productId, quantity }], reasonCode, idempotencyKey }`.
 * Only delivered orders inside the return window qualify; quantities are
 * capped by purchased minus refunded minus other active RMAs.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await params;
  return Response.json({ ok: true, returns: returnsForOrder(getStore(), user.id, id) });
}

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

  const result = createReturn(getStore(), user.id, id, {
    lines: Array.isArray(body.lines) ? (body.lines as { productId: string; quantity: number }[]) : [],
    reasonCode: body.reasonCode as ReturnReasonCode,
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : "",
  });
  if (!result.ok) {
    const status =
      result.error === "UNKNOWN_ORDER"
        ? 404
        : result.error === "EXCEEDS_RETURNABLE_QUANTITY" || result.error === "RETURN_WINDOW_EXPIRED"
          ? 422
          : result.error === "NOT_OWNED" ||
              result.error === "IDEMPOTENCY_KEY_REUSED" ||
              result.error === "ORDER_NOT_DELIVERED" ||
              result.error === "ORDER_NOT_REFUNDABLE"
            ? 409
            : 400;
    return Response.json(result, { status });
  }
  return Response.json(
    { ok: true, returnRequest: result.returnRequest, replayed: result.replayed },
    { status: result.replayed ? 200 : 201 },
  );
}
