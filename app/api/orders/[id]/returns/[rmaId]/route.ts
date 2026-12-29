import { currentUser, jsonError } from "@/lib/http";
import { advanceReturn, type AdvanceReturnInput } from "@/lib/returns";
import { getStore } from "@/lib/store";

/**
 * POST /api/orders/:id/returns/:rmaId — advance an RMA one legal step:
 * `{ to: "APPROVED" | "REJECTED", note? }`,
 * `{ to: "IN_TRANSIT", carrier?, trackingNumber? }`,
 * `{ to: "INSPECTED", outcome: "RESTOCK" | "SCRAP", note? }`, or settle
 * with `{ to: "REFUNDED" | "SCRAPPED" }` matching the inspection verdict.
 * Settlement issues the refund through the order's refund ledger.
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string; rmaId: string }> },
): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id, rmaId } = await params;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError("MALFORMED", 400);
  }
  const to = body.to;
  if (
    to !== "APPROVED" &&
    to !== "REJECTED" &&
    to !== "IN_TRANSIT" &&
    to !== "INSPECTED" &&
    to !== "REFUNDED" &&
    to !== "SCRAPPED"
  ) {
    return jsonError("INVALID_TRANSITION", 400);
  }
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const input: AdvanceReturnInput =
    to === "IN_TRANSIT"
      ? { to, carrier: str(body.carrier), trackingNumber: str(body.trackingNumber) }
      : to === "INSPECTED"
        ? { to, outcome: body.outcome as "RESTOCK" | "SCRAP", note: str(body.note) }
        : to === "APPROVED" || to === "REJECTED"
          ? { to, note: str(body.note) }
          : { to };

  const result = advanceReturn(getStore(), user.id, id, rmaId, input);
  if (!result.ok) {
    const status =
      result.error === "UNKNOWN_ORDER" || result.error === "UNKNOWN_RETURN"
        ? 404
        : result.error === "INVALID_TRANSITION" ||
            result.error === "NOT_OWNED" ||
            result.error === "INSPECTION_OUTCOME_MISMATCH" ||
            result.error === "REFUND_FAILED"
          ? 409
          : 400;
    return Response.json(result, { status });
  }
  return Response.json({
    ok: true,
    returnRequest: result.returnRequest,
    refund: result.refund,
    replayed: result.replayed,
  });
}
