import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import type { UserRole } from "@prisma/client";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      email: string;
      name: string;
      role: UserRole;
      sessionVersion: number;
    };
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    id: string;
    role: UserRole;
    /** Missing on tokens issued before this field existed; treat as 0. */
    sessionVersion?: number;
  }
}

// This `auth` only proves the JWT is genuine; it can't see that the user was
// deleted or reset their password. Only middleware should use it directly.
// Pages and API routes import `auth` from "@/lib/session" instead.
export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.username || !credentials?.password) return null;

        const identifier = (credentials.username as string).trim().toLowerCase();
        const isEmail = identifier.includes("@");

        const user = await prisma.user.findUnique({
          where: isEmail ? { email: identifier } : { username: identifier },
        });

        if (!user || !user.passwordHash) return null;

        const valid = await bcrypt.compare(
          credentials.password as string,
          user.passwordHash
        );
        if (!valid) return null;

        await prisma.user.update({
          where: { id: user.id },
          data: { lastLoginAt: new Date() },
        });

        return {
          id: user.id,
          email: user.email ?? "",
          name: user.name,
          role: user.role,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
  session: { strategy: "jwt", maxAge: 30 * 24 * 60 * 60 },
  pages: {
    signIn: "/login",
  },
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.id = user.id as string;
        token.role = (user as { role: UserRole }).role;
        token.sessionVersion = (user as { sessionVersion: number }).sessionVersion;
      }
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        session.user.id = token.id;
        // Note: this is the role at LOGIN time. The session callback runs
        // inside middleware on the edge runtime, where Prisma can't run, so
        // we can't DB-lookup here. UI affordances (Admin button visibility)
        // will lag until the user signs in again; actual admin-gated
        // endpoints/pages re-check role from DB via requireAdmin/isAdmin
        // in src/lib/admin.ts. See [[feedback-jwt-role-drift]].
        session.user.role = token.role ?? "BASIC";
        session.user.sessionVersion = token.sessionVersion ?? 0;
      }
      return session;
    },
  },
});
