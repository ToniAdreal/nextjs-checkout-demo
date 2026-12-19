import { applyPspCallback, pspSecret } from "@/lib/checkout";
import { jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/** Mock PSP capture callback. Signature is checked over the raw body bytes. */
export async function POST(req: Request): Promise<Response> {
  const rawBody = await req.text();
  const result = applyPspCallback(getStore(), rawBody, req.headers.get("x-psp-signature"), pspSecret());
  if (!result.ok) return jsonError(result.error, result.error === "BAD_SIGNATURE" ? 401 : 400);
  return Response.json({ ok: true, orderId: result.order.id, status: result.order.status, applied: result.applied });
}
