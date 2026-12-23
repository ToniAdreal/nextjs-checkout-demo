import { giftCardBalance } from "@/lib/giftCards";
import { jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * POST /api/gift-cards/balance — { code } returns the card's balance,
 * status, and version. The version is what checkout presents back as
 * `giftCardExpectedVersion` so a balance that moved in between is refused
 * instead of double-spent. POST (not GET) keeps codes out of URLs/logs.
 */
export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { code?: string } | null;
  if (!body || typeof body.code !== "string" || !body.code.trim()) return jsonError("MISSING_FIELDS", 400);
  const result = giftCardBalance(getStore(), body.code);
  if (!result.ok) return Response.json(result, { status: 404 });
  return Response.json({ ok: true, card: result.card });
}
