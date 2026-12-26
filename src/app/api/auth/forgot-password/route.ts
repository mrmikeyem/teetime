import { NextResponse } from "next/server";
import { randomBytes, createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { sendMail } from "@/lib/mailer";
import { passwordResetEmail } from "@/lib/email-templates";

// Never derive this from the request (Origin/Host): the link carries a live
// reset token, so a forged header would mail the user a link to another site.
const APP_URL = process.env.AUTH_URL ?? "https://tee3golf.com";
const TOKEN_TTL_MS = 60 * 60 * 1000;

export async function POST(req: Request) {
  const { email } = await req.json();
  const emailClean = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!emailClean) {
    return NextResponse.json({ error: "Email required" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { email: emailClean } });

  if (user) {
    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);

    await prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt },
    });

    const resetUrl = `${APP_URL}/reset-password?token=${rawToken}`;

    const { subject, text, html } = passwordResetEmail({
      name: user.name,
      resetUrl,
    });
    await sendMail({ to: emailClean, subject, text, html, kind: "password-reset" });
  }

  return NextResponse.json({ ok: true });
}
