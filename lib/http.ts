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

/**
 * Wishlist owner for a request: the signed-in account when there is a
 * session, otherwise the caller-presented guest id (a bearer identifier
 * minted client-side for anonymous shoppers). Null when neither exists;
 * the wishlist module still validates the id and fails closed.
 */
export async function wishlistOwner(guestId: string | null | undefined): Promise<string | null> {
  const user = await currentUser();
  if (user) return user.id;
  return typeof guestId === "string" && guestId.trim() ? guestId.trim() : null;
}
