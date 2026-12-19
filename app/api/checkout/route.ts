import { createCheckout } from "@/lib/checkout";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";
import type { CartItem } from "@/lib/types";

export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { items?: CartItem[]; idempotencyKey?: string } | null;
  if (!body || !Array.isArray(body.items)) return jsonError("MISSING_FIELDS", 400);
  const result = createCheckout(getStore(), user.id, body.items, body.idempotencyKey ?? "");
  if (!result.ok) return jsonError(result.error, 400);
  return Response.json({ ok: true, order: result.order, created: result.created }, { status: result.created ? 201 : 200 });
}
