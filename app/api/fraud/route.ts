import { attemptsForUser } from "@/lib/fraudVelocity";
import { currentUser, jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

/**
 * GET /api/fraud — the signed-in shopper's own recorded checkout
 * attempts (velocity audit): decision, named hits, and the order each
 * attempt created. Signal values are hashes only, never raw identifiers.
 */
export async function GET(): Promise<Response> {
  const user = await currentUser();
  if (!user) return jsonError("UNAUTHENTICATED", 401);
  return Response.json({ ok: true, attempts: attemptsForUser(getStore(), user.id) });
}
