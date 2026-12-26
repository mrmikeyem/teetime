import "server-only";
import { cache } from "react";
import type { Session } from "next-auth";
import { auth as jwtAuth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

/**
 * Is this JWT session still good? False once the user is deleted or their
 * sessionVersion has moved on (a password reset bumps it).
 */
export async function isSessionCurrent(session: Session): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { sessionVersion: true },
  });
  return !!user && user.sessionVersion === session.user.sessionVersion;
}

/**
 * The session for pages and API routes: the JWT, checked against the DB.
 * Middleware can't do this (edge, no Prisma), so it only filters out visitors
 * with no valid JWT. Deduped per render by React's cache().
 */
export const auth = cache(async (): Promise<Session | null> => {
  const session = await jwtAuth();
  if (!session?.user?.id) return null;
  return (await isSessionCurrent(session)) ? session : null;
});
