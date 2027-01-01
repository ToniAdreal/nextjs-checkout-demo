import { decideFraudReview } from "@/lib/fraudVelocity";
import { jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * POST /api/fraud/review — operator disposition of a fraud-held order:
 * { orderId, decision: "RELEASE" | "REJECT", operatorId, note? }.
 * Guarded by the `x-operator-token` header against FRAUD_OPERATOR_TOKEN
 * (demo default when unset): shoppers cannot release their own holds.
 * RELEASE lets capture proceed; REJECT cancels the order and releases
 * its inventory hold and gift-card share.
 */
export async function POST(req: Request): Promise<Response> {
  const expected = process.env.FRAUD_OPERATOR_TOKEN ?? "demo-operator-token";
  if (req.headers.get("x-operator-token") !== expected) return jsonError("FORBIDDEN", 403);
  const body = (await req.json().catch(() => null)) as {
    orderId?: string;
    decision?: string;
    operatorId?: string;
    note?: string;
  } | null;
  if (!body?.orderId || (body.decision !== "RELEASE" && body.decision !== "REJECT")) {
    return jsonError("MISSING_FIELDS", 400);
  }
  const result = decideFraudReview(
    getStore(),
    body.orderId,
    body.decision,
    body.operatorId ?? "",
    typeof body.note === "string" ? body.note : undefined,
  );
  if (!result.ok) return Response.json(result, { status: result.error === "UNKNOWN_ORDER" ? 404 : 409 });
  return Response.json({ ok: true, order: result.order });
}
