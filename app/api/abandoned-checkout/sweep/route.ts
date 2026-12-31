import {
  funnelStats,
  sweepSessions,
  type CheckoutSessionSnapshot,
} from "@/lib/abandonedCheckout";
import { jsonError } from "@/lib/http";

/**
 * POST /api/abandoned-checkout/sweep — { sessions, now?, optedOutEmails? }
 * runs one recovery scheduler pass over caller-supplied session snapshots
 * and returns the updated sessions, every send/skip decision with its named
 * reason, the reminders due now, and the funnel rollup. Stateless demo
 * surface: persistence and actual mail delivery belong to the caller.
 */
export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as {
    sessions?: CheckoutSessionSnapshot[];
    now?: string;
    optedOutEmails?: string[];
  } | null;
  if (!body || !Array.isArray(body.sessions)) return jsonError("MISSING_FIELDS", 400);
  const now = body.now ? new Date(body.now) : new Date();
  if (Number.isNaN(now.getTime())) return jsonError("INVALID_NOW", 400);
  const result = sweepSessions(body.sessions, now, undefined, {
    optedOutEmails: Array.isArray(body.optedOutEmails) ? body.optedOutEmails : [],
  });
  return Response.json({
    ok: true,
    sessions: result.sessions,
    decisions: result.decisions,
    dueReminders: result.dueReminders,
    funnel: funnelStats(result.sessions),
  });
}
