import { refundOrder } from "@/lib/checkout";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const { id } = await params;
  const result = refundOrder(getStore(), user.id, id);
  if (!result.ok) return jsonError(result.error, result.error === "UNKNOWN_ORDER" ? 404 : 409);
  return Response.json({ ok: true, order: result.order });
}
