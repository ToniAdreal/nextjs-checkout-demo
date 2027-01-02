import { currentUser, jsonError } from "@/lib/http";
import { decideReprice } from "@/lib/priceLock";
import { getStore } from "@/lib/store";

/**
 * POST /api/orders/:id/reprice — { decision: "accept" | "decline" }.
 * The customer's answer when a catalog increase after the price lock
 * expired parked the order in REPRICE_CONFIRMATION_REQUIRED. Accept
 * applies the confirmed prices under a fresh lock (a further increase
 * past the amount shown answers 409 with the refreshed snapshot);
 * decline cancels the order and releases its holds. Session required;
 * only the order's owner may decide.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as { decision?: string } | null;
  if (body?.decision !== "accept" && body?.decision !== "decline") {
    return jsonError("MISSING_FIELDS", 400);
  }
  const result = decideReprice(getStore(), user.id, id, body.decision);
  if (!result.ok) {
    return Response.json(result, { status: result.error === "UNKNOWN_ORDER" ? 404 : 409 });
  }
  return Response.json({ ok: true, order: result.order });
}
