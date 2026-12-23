import { issueGiftCard } from "@/lib/giftCards";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * POST /api/gift-cards — { amountCents, expiresAt? } issues a demo gift
 * card for a signed-in user. The plaintext code is returned exactly once;
 * only its SHA-256 fingerprint is stored.
 */
export async function POST(req: Request): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  const body = (await req.json().catch(() => null)) as { amountCents?: number; expiresAt?: string } | null;
  if (!body || typeof body.amountCents !== "number") return jsonError("MISSING_FIELDS", 400);
  const result = issueGiftCard(getStore(), {
    amountCents: body.amountCents,
    expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : undefined,
  });
  if (!result.ok) return Response.json(result, { status: 400 });
  return Response.json({ ok: true, code: result.code, card: result.card }, { status: 201 });
}
