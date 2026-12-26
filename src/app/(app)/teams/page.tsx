import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/session";
import { prisma } from "@/lib/prisma";
import { isAdmin } from "@/lib/admin";
import { Logo } from "@/app/components/logo";
import { TeamGenerator } from "./team-generator";

export const dynamic = "force-dynamic";

export default async function TeamsPage({
  searchParams,
}: {
  searchParams: Promise<{ event?: string }>;
}) {
  const session = await auth();
  if (!session) redirect("/login");

  const { event: eventId } = await searchParams;

  const members = await prisma.user.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true },
  });

  // Arriving from an event hub (?event=<id>): preload the event's roster and
  // offer "save draw to event" (admins only — saving replaces the teams).
  let saveTarget: { eventId: string; eventName: string } | null = null;
  let initialMemberIds: string[] = [];
  if (eventId && (await isAdmin())) {
    const ev = await prisma.event.findUnique({
      where: { id: eventId },
      select: {
        id: true,
        name: true,
        participants: { select: { userId: true } },
      },
    });
    if (ev) {
      saveTarget = { eventId: ev.id, eventName: ev.name };
      initialMemberIds = ev.participants.map((p) => p.userId);
    }
  }

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-8 space-y-6">
      <header className="flex items-center gap-3">
        <Logo size={40} className="h-9 w-9 shrink-0" />
        <h1 className="flex-1 text-lg font-bold sm:text-2xl">Team generator</h1>
        <Link
          href={saveTarget ? `/events/${saveTarget.eventId}` : "/tee-times"}
          className="rounded-lg bg-gray-200 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
        >
          ← {saveTarget ? "Back to event" : "Tee times"}
        </Link>
      </header>

      <p className="text-sm text-gray-600 dark:text-gray-300">
        {saveTarget ? (
          <>
            Drawing teams for <strong>{saveTarget.eventName}</strong> — the
            event&apos;s players are preloaded. Save the draw when you like it.
          </>
        ) : (
          <>
            Build a roster, pick a style, and shake out teams. Nothing here is
            saved — copy the result when you like it.
          </>
        )}
      </p>

      <TeamGenerator
        members={members}
        saveTarget={saveTarget}
        initialMemberIds={initialMemberIds}
      />
    </main>
  );
}
