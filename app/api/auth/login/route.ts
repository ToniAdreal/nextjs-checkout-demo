import { LoginRateLimiter, loginUser, sessionCookie } from "@/lib/auth";
import { jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

const limiter = new LoginRateLimiter();

export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { email?: string; password?: string } | null;
  if (!body?.email || !body?.password) return jsonError("MISSING_FIELDS", 400);
  const result = loginUser(getStore(), limiter, body.email, body.password);
  if (!result.ok) return jsonError(result.error, result.error === "RATE_LIMITED" ? 429 : 401);
  return Response.json({ ok: true }, { headers: { "Set-Cookie": sessionCookie(result.session) } });
}
