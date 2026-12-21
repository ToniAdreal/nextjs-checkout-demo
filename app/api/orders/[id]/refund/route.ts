import { createRefund, refundOrder, type RefundInput } from "@/lib/checkout";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";
import type { RefundReason } from "@/lib/types";

/**
 * POST /api/orders/:id/refund
 * - No body (or `{}`): refund everything still refundable (one-click path).
 * - `{ lines: [{ productId, quantity }], reason, idempotencyKey }`: partial
 *   line refund; returned units restock.
 * - `{ amountCents, reason, idempotencyKey }`: partial amount refund; no
 *   goods returned, nothing restocks.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await params;

  const raw = await req.text().catch(() => "");
  let body: Record<string, unknown> = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return jsonError("MALFORMED", 400);
    }
  }

  const store = getStore();
  const hasLines = Array.isArray(body.lines);
  const hasAmount = typeof body.amountCents === "number";
  if (!hasLines && !hasAmount) {
    const result = refundOrder(store, user.id, id);
    if (!result.ok) return jsonError(result.error, result.error === "UNKNOWN_ORDER" ? 404 : 409);
    return Response.json({ ok: true, order: result.order, refund: result.refund, replayed: result.replayed });
  }
  if (hasLines && hasAmount) return jsonError("AMBIGUOUS_REFUND", 400);

  const input: RefundInput = hasLines
    ? {
        kind: "lines",
        lines: body.lines as { productId: string; quantity: number }[],
        reason: body.reason as RefundReason,
        idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : "",
      }
    : {
        kind: "amount",
        amountCents: body.amountCents as number,
        reason: body.reason as RefundReason,
        idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : "",
      };

  const result = createRefund(store, user.id, id, input);
  if (!result.ok) {
    const status =
      result.error === "UNKNOWN_ORDER"
        ? 404
        : result.error === "EXCEEDS_REFUNDABLE" || result.error === "EXCEEDS_LINE_QUANTITY"
          ? 422
          : result.error === "INVALID_TRANSITION" || result.error === "NOT_OWNED" || result.error === "IDEMPOTENCY_KEY_REUSED"
            ? 409
            : 400;
    return Response.json(result, { status });
  }
  return Response.json({ ok: true, order: result.order, refund: result.refund, replayed: result.replayed });
}
