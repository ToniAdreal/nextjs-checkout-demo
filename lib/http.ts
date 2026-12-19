import { cookies } from "next/headers";
import { SESSION_COOKIE, userForSession } from "./auth";
import { getStore } from "./store";
import type { User } from "./types";

/** Current user from the httpOnly session cookie, or null when signed out. */
export async function currentUser(): Promise<User | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return userForSession(getStore(), token);
}

export function jsonError(error: string, status: number): Response {
  return Response.json({ ok: false, error }, { status });
}
