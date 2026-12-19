import { currentUser } from "@/lib/http";

export async function GET(): Promise<Response> {
  const user = await currentUser();
  if (!user) return Response.json({ ok: false, error: "UNAUTHENTICATED" }, { status: 401 });
  return Response.json({ ok: true, user: { id: user.id, email: user.email } });
}
