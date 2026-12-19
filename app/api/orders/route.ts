import { ordersForUser } from "@/lib/checkout";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

export async function GET(): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  return Response.json({ ok: true, orders: ordersForUser(getStore(), user.id) });
}
