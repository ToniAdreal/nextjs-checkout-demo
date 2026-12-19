import { cookies } from "next/headers";
import { SESSION_COOKIE, logoutUser } from "@/lib/auth";
import { getStore } from "@/lib/store";

export async function POST(): Promise<Response> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  logoutUser(getStore(), token);
  return Response.json(
    { ok: true },
    { headers: { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` } },
  );
}
