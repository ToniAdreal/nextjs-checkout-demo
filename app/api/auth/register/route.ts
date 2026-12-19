import { LoginRateLimiter, loginUser, registerUser, sessionCookie } from "@/lib/auth";
import { jsonError } from "@/lib/http";
import { getStore } from "@/lib/store";

const limiter = new LoginRateLimiter();

export async function POST(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => null)) as { email?: string; password?: string } | null;
  if (!body?.email || !body?.password) return jsonError("MISSING_FIELDS", 400);
  const store = getStore();
  const registered = registerUser(store, body.email, body.password);
  if (!registered.ok) return jsonError(registered.error, registered.error === "EMAIL_TAKEN" ? 409 : 400);
  const login = loginUser(store, limiter, body.email, body.password);
  if (!login.ok) return jsonError(login.error, 500);
  return Response.json(
    { ok: true, user: { id: registered.user.id, email: registered.user.email } },
    { status: 201, headers: { "Set-Cookie": sessionCookie(login.session) } },
  );
}
