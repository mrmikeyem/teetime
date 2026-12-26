# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Tee Time Tracker — a private golf-group app (5 real users, invite-only) at
https://tee3golf.com. Next.js 16 App Router + Prisma/Postgres + next-auth v5.
**This repo's checkout at `/opt/teetimes` on the droplet IS production** —
there is no staging. Read `docs/INFRA.md` before touching deploy, nginx,
DNS, or email infrastructure; `docs/ARCHITECTURE.md` for the app-level map.

## Commands

```sh
npm run dev          # next dev on port 3001
npm run build        # production build — MUST exit 0 before any restart
npm run lint         # eslint
npm run db:migrate   # prisma migrate dev (creates + applies a migration)
./deploy.sh          # prod deploy: pull → ci → migrate deploy → build → restart
                     # (auto-runs via GitHub Actions on every push to main —
                     #  merging to main IS deploying; script is the manual fallback.
                     #  Both run /usr/local/bin/deploy-app as user `deploy`)
```

There is no test framework configured. Verification is manual — see
"Testing tricks" in `docs/INFRA.md` for minting a session cookie to curl
authed routes as a real user.

Prod runs as systemd unit `teetimes.service` (user `teetimes-app`) bound to
`127.0.0.1:3001` behind nginx behind Cloudflare. `/opt/teetimes` belongs to
user `deploy`: never run git or npm there as root. At runtime the app can only
write to `.next/cache`. **Never deploy with
`npm run build | grep ... && systemctl restart`** — a pipe hides the build's
exit code and a failed build will 502 prod (it happened; see INFRA.md).

## Architecture — the parts that span multiple files

**Auth**: next-auth v5 (JWT strategy), credentials provider. `middleware.ts`
gates `/tee-times`, `/admin`, `/account`, `/profile`. Registration is
ADMIN-only and invite-based: `POST /api/auth/register` (email only) creates a
provisional user + mails a 7-day token; `POST /api/auth/complete-invite`
finalizes name/username/password. `lib/admin.ts` has `requireAdmin()` /
`isAdmin()`. Roles live in the JWT, so role changes apply at next login.
Pages and API routes import `auth` from `lib/session.ts`, NOT `lib/auth.ts`:
it checks the JWT against the DB (user still exists, `User.sessionVersion`
matches), so a password reset or deletion ends old sessions. Middleware only
sees the raw JWT. Anything that changes a password must bump `sessionVersion`.
`User.email` is nullable — always null-guard it (a missed guard once broke
the build).

**Every data mutation must do two things** beyond the DB write:
1. `broadcastChange(teeTimeId)` from `lib/events.ts` — feeds the SSE stream
   (`/api/events`) that makes all open clients refresh in ~1s. Forget this
   and other users won't see the change until the 30s fallback poll.
2. If users should be told: go through `lib/notification-events.ts`
   (`notifyMemberJoined`, `notifyMemberLeft`, `notifyAddedToTeeTime`,
   `notifyNewTeeTime`). These now fan out to THREE channels in one place:
   the in-app feed (always — see below), then email + web push gated by
   per-user preference filtering (`lib/notifications.ts`). Add a new notify
   path here, not at call sites, or it'll miss a channel.

For member join/leave/confirm, prefer the shared cores in
`lib/tee-time-actions.ts` (`confirmMembership`/`declineOrLeaveMembership`/
`joinTeeTime`) — each already does DB write + `broadcastChange` + the right
`notify*`. The email-action route and the inline feed-action route both call
these so the two surfaces stay identical; don't re-inline the logic.

**In-app feed (the bell)**: a `Notification` row mirrors every nudge, written
via `recordNotification` in `lib/notification-feed.ts` — INTENTIONALLY ignoring
notification prefs (it's the "in case you missed it" channel), so record it
BEFORE any `shouldNotify`/email/`ttl`/email-presence gate, not after. The
reminder cron uses `recordNotificationOnce` (idempotent on (user,type,url)) so
a send-retry or time-edit can't stack duplicates. The bell (`/tee-times`
header) is server-rendered from `getResolvedFeed`, which attaches a LIVE
`actionState` per item so inline buttons are never dead; it rides the existing
SSE refresh (reminders are the lone non-live source). Old rows are pruned by
the hourly cleanup in the reminders cron (read >30d, any >90d).

**Email**: ALL sends go through `sendMail()` in `lib/mailer.ts` — a
serialized queue (600ms gap, retries) that exists because Resend
rate-limits per-second; bypassing it re-introduces a fixed prod incident.
Inbound too: members forward booking emails (ForeUp) to `tee@tee3golf.com`
→ Resend `email.received` webhook → `POST /api/inbound/email`
(svix-signature verified). The forwarding member is resolved by `From:` (a
manual forward) OR, when that misses, by the `Delivered-To`/`X-Forwarded-For`
headers (a Gmail filter auto-forward keeps the original `From:`, e.g. ForeUp)
— see `forwardingMailboxes()`. Claude Haiku then classifies `email_kind`
(`lib/inbound-email.ts`, JSON-schema output):
- **confirmation** → dedupe on the exact tee-off instant → tee time created
  via the normal path (broadcast + notify) → reply to the forwarder.
- **cancellation** → NEVER auto-acts; if it matches a tee time the member is
  on, emails them a choice (`leave` vs `cancel_teetime`), else drops quietly.
- a Gmail forwarding-confirmation from Google is detected and relayed to the
  requesting member (self-service onboarding); unknown requester → admin alert.
Pass a `kind` — every send is auto-logged to `email_log` and shown at
`/admin/emails`. Templates live in `lib/email-templates.ts` (shared
`shell()`/`btn()` helpers). Emails can contain single-use action links
(confirm/decline/leave/join/cancel_teetime/unsubscribe) minted by `lib/email-actions.ts`
and consumed by `POST /api/email-actions/[action]` — tokens are hashed at
rest and work without a login session. `sendMail` takes an optional `replyTo`
(only consumer today: user feedback, which sets it to the submitter).

**User feedback**: `/feedback` (form) → `POST /api/feedback` saves a `Feedback`
row and emails ALL admins (the `findMany({role:"ADMIN"})` + `Promise.allSettled`
fan-out pattern, also in `complete-invite`/inbound) with Reply-To = submitter.
The bug/idea/other set + validator + message cap live once in
`lib/feedback-types.ts` (client-safe) — don't redefine them at call sites.

**Announcements**: feature announcements are `Announcement` rows with a
permanent home at `/whats-new` (which also hosts the how-to guides:
email forwarding, calendar feed). Publish via `/admin/announcements` —
the POST route optionally fans out a bell nudge (feed type
`announcement`) and a pref-filtered email (generic `announcementEmail`
template). Don't add new bespoke `broadcast/*` routes for future
features; use this.

**Real-time client**: `(app)/tee-times/auto-refresh.tsx` is an EventSource
client that calls `router.refresh()` on every SSE event AND on every
(re)connect (that's what makes PWA resume show fresh data); 30s polling is
only the fallback while the stream is down. The service worker
(`public/sw.js`) is push-only — it does no page caching, on purpose.

**Tee times**: one `TeeTime` model covers two variants via `type`
(`TEE_TIME` | `TOURNAMENT`); tournament-only fields are parsed/validated by
`lib/tournament.ts`. Members are `TeeTimeMember` rows pointing at either a
`User` or a `Guest` (exactly one, DB-enforced). Reminders: a systemd timer
POSTs `/api/cron/reminders` every 5 min with an `x-cron-secret` header;
`remindedAt` on the member row dedupes, and editing a tee time's time
clears it so reminders re-fire.

**Events (the weekend hub)**: an `Event` groups tee times into a multi-day
competition (first instance: Man Weekend). Rounds (`EventRound`) own N tee
times via nullable `TeeTime.eventRoundId` — the hourly cleanup cron MUST keep
skipping event-linked tee times or the event eats itself mid-weekend. The
REST API is `/api/event/*` (SINGULAR — `/api/events` is the SSE stream).
Admin-only structure edits (`lib/golf-events.ts` has the cores: derived
`eventStatus`, `computeStandings`, `roundTeamId` override resolution); any
session can enter scores / toggle mulligans / set game winners. The schedule
builder spawns a round's tee times WITHOUT `notifyNewTeeTime` — the one
nudge is `POST /api/event/[id]/announce`. Team membership is per-round
(override ?? event default), so rotating-team formats need no copied rows.
`UserRole.EVENT` = event-only guests: real users via the normal invite flow
(checkbox on `/admin`), excluded from group-wide fan-outs (`notifyNewTeeTime`,
announcements) but they still get direct adds + reminders. On the main page
events render as ONE card in the chronological feed (their tee times are
hidden from the flat list, still on the browse calendar). AI reports
(`lib/event-report.ts`) reuse the weather-summary/Haiku + in-process-cache
pattern: weekend outlook + post-round recap (content-hash cached).

**Sim wheel (`/sim`)**: the winter-simulator course picker, folded in from
Brett's old PHP app (plan + parity notes: `docs/SIM-WHEEL-PLAN.md`). Players
(`SimPlayer` = a member OR a guest) each keep a ranked course list; CHECKED
players' lists feed the wheel; the same course on several lists is one
combined slice. `SimCourse` is canonical (lists + log key on its id). The odds
math lives ONCE in `lib/sim-wheel.ts` (client-safe) — the browser draws with
it and `lib/sim-actions.ts` `resolveSpin` recomputes with it server-side, so
Play/Skip (tally bumps + log + remove-from-EVERY-list) is one transaction.
Session state (skips, by-person mode) is per-tab sessionStorage, never DB.
Every registered member with sim access (not `EVENT` role, invite
completed) IS a player — `ensureMemberPlayers` creates rows on /sim load;
members are never removed (the checkbox = playing this round), only guests
(admin-only). Course lists are personal: only the player edits their own list (admins
included — `canEditList` in `lib/sim.ts`, enforced in the API and mirrored
in the UI); admins manage guest lists. Tallies/checks/links stay group-wide.
Access = `User.simAccess` (default on, toggled on `/admin`), read from the DB
via `getSimViewer()`/`requireSimApi()`. GolfCourseAPI (`lib/golf-course-api.ts`,
`GOLFCOURSE_API_KEY`, `Authorization: Bearer`) is cache-first via
`golf_course_cache`; no key = search off, cached details still served. API ids
are opaque 8-char strings; the old app's NUMERIC ids no longer resolve upstream
and are served from the imported cache forever (`isLegacyApiId`). Search
results carry tee COUNTS only — never cache them as course details. The hourly cron's orphan-guest sweep MUST
keep skipping guests with a `simPlayer` (cascade would wipe their list).

**Sim nights**: `TeeTime.type = SIM` + a `SimVenue` (Brice's Garage,
Albatros). The venue IS the course (no geocode → no weather anywhere).
A venue with a `hostUserId` is someone's house — everything there is the
host's call, via `lib/sim-nights.ts`: the host's own bookings start
CONFIRMED; anyone else's start PENDING (host gets It's on / Not this time
on email links `sim_on`/`sim_off`, bell inline buttons, and the detail
page); a non-host moving the time sends it back to PENDING; only the host
cancels, and cancelling keeps the row as CANCELLED (DELETE by the host =
cancel) so the group sees it and the standing night isn't re-proposed.
The reminders cron calls `proposeStandingSimNights` every tick: from
Monday of the week, the venue's standing night is created PENDING for the
host (idempotent on venue+date). While PENDING/CANCELLED a night gets no
`notifyNewTeeTime` broadcast (guarded inside it) and no reminders; the
ICS feed marks PENDING tentative and drops CANCELLED. No host = books
like a normal course (`simStatus` null). Host + standing night are set at
`/admin/sim-venues`. Gotcha: filter "not cancelled" as
`OR [{simStatus:null},{simStatus:{not:"CANCELLED"}}]` — a bare `NOT`
drops every null-status (i.e. every golf) row.

**Weather**: `lib/weather.ts` (Open-Meteo geocode + forecast, cached via
`next: { revalidate }`) and `lib/weather-summary.ts`, which calls Claude
(`claude-haiku-4-5` via `@anthropic-ai/sdk`, `ANTHROPIC_API_KEY` in env) to
write the "what to expect" blurb on a tee time's detail page. When the
tee time's course matches `lib/course-holes.ts` (aliases over the
free-text course field) and wind ≥8mph, the prompt gets a per-hole
headwind/tailwind/cross block computed from hole bearings
(`course-hole-data.generated.ts` — regenerate with
`node scripts/generate-hole-bearings.mjs`, OSM-sourced; Lincoln Park is
manual). The blurb is cached in-process with a sliding TTL
(`lib/weather-summary-cache.ts`, 30min day-of → 24h a week out) — go
through `getCachedRoundSummary`, not `getRoundSummary`, from pages/cron,
or every render pays a Haiku call. `POST /api/weather/refresh` is the
user-facing force-refresh.

**Calendar**: `/api/calendar/[token]` serves a per-user ICS feed.
`lib/ics.ts` `UID_DOMAIN`/`PRODID` intentionally still reference
infiniterien.com (the pre-2026-06 domain) — changing them would duplicate
every event in subscribers' calendars. Leave them.

## Conventions

- Prisma models map to snake_case (`@map`/`@@map`); ids are `uuid()` `@db.Uuid`.
- Server-only libs start with `import "server-only"`.
- App-display timezone is America/Chicago (`lib/time.ts`); the server and
  DB run UTC. Don't render raw UTC to users.
- Migrations on prod are generated with
  `prisma migrate diff --from-url $DATABASE_URL --to-schema-datamodel
  prisma/schema.prisma --script` into `prisma/migrations/<ts>_name/`, then
  `prisma migrate deploy` (no shadow DB on the droplet).
- `package.json` `overrides` for `effect` and `deepmerge-ts` patch audit
  findings in Prisma 6's CLI (`@prisma/config`). Drop both when moving to a
  newer Prisma major.
- Git: no global identity on the droplet — commit with
  `git -c user.name="..." -c user.email="..."`.
- One-off prod scripts are `_*.mjs` in the repo root (gitignored pattern:
  they're temporary); delete after use.
