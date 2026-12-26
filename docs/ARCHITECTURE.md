# Application architecture

Status: written 2026-06-05. App-level companion to `docs/INFRA.md`
(infrastructure) and `/CLAUDE.md` (AI working agreements). This is the
"what exists and how it connects" reference for developers and their AI
assistants.

## Stack

Next.js 16 App Router (TS) · Prisma + Postgres 16 (docker) · next-auth v5
beta (JWT credentials) · nodemailer→Resend SMTP · web-push · Zod +
react-hook-form · Tailwind · `@anthropic-ai/sdk` (weather blurbs).

## Data model (prisma/schema.prisma → snake_case tables)

| Model | Table | Purpose / notable fields |
|---|---|---|
| `User` | `users` | role `BASIC\|ADMIN\|EVENT` (EVENT = event-only guest: sees everything, excluded from group-wide fan-outs); **`email` is nullable**; unique `username`; `lastLoginAt` |
| `Guest` | `guests` | non-account players admins/members can add to rounds |
| `TeeTime` | `tee_times` | one model, three variants via `type` (`TEE_TIME`/`TOURNAMENT`/`SIM`); SIM rows carry `simVenueId` + `simStatus` (PENDING/CONFIRMED/CANCELLED, null unless the venue has a host), `course` = venue name, never geocoded; tournament-only fields (format, entryFee, teamSize, signupDeadline, isShotgun, rangeOpensTime…); `lat`/`lon` geocoded from course name; nullable `eventRoundId` links it into an event round (SetNull on round delete; **cleanup cron never sweeps event tee times**) |
| `SimVenue` | `sim_venues` | simulator venues for SIM tee times (seeded: Brice's Garage, Albatros); optional `hostUserId` (host's OK required for nights there) + standing night (`standingDay` 0=Sun..6, `standingTime` HH:MM CT); edited at `/admin/sim-venues` |
| `TeeTimeMember` | `tee_time_members` | exactly one of `userId`/`guestId` (CHECK constraint); `confirmed`; `remindedAt` dedupes the 1h reminder; unique per (teeTime,user) and (teeTime,guest) |
| `PushSubscription` | `push_subscriptions` | web-push endpoints; **origin-scoped** — a domain change invalidates them all |
| `NotificationPreference` | `notification_preferences` | per-user opt-outs incl. `unsubscribedAll` (set by email unsubscribe link) |
| `EmailActionToken` | `email_action_tokens` | single-use hashed tokens for email links (confirm/decline/leave/join/cancel_teetime/unsubscribe) |
| `PasswordResetToken` | `password_reset_tokens` | doubles as the invite-completion token |
| `EmailLog` | `email_log` | audit row per send (kind/status/error/attempts), written by the mailer |
| `Notification` | `notifications` | in-app feed (the header bell); a persistent mirror of every nudge — `type`, `title`, `body`, `url` (`/tee-times/<id>`), `readAt`, `dismissedAt`. Written regardless of prefs (the "in case you missed it" channel); pruned hourly (read >30d, any >90d) |
| `Announcement` | `announcements` | permanent what's-new entries shown at `/whats-new` (title/body/optional in-app url/publishedAt); created at `/admin/announcements`, which can also fan out a bell nudge + pref-filtered email |
| `Feedback` | `feedback` | user feedback / feature requests — `type` (bug/idea/other), `message`, `userId`. Submitted at `/feedback`; emails all admins (Reply-To = submitter) + persists the row |
| `Event` | `events` | the weekend-hub module (Man Weekend etc.): name, location, rules text, start/end `@db.Date`, `standingsMode` (`TEAM_CUMULATIVE`\|`INDIVIDUAL_POINTS`). **Status is derived from dates, never stored** (`eventStatus()`) |
| `EventTeam` | `event_teams` | event-scoped team identity (name/color/seq); unique (event,name) |
| `EventParticipant` | `event_participants` | userId (members OR EVENT-role guests) + nullable default `teamId`; unique (event,user) |
| `EventRound` | `event_rounds` | seq/name/format; owns N tee times (7 players = two groups, one round). Course/time/weather flow up from the tee times |
| `EventRoundPlayer` | `event_round_players` | per participant per round: mulligan front/back + drive-used toggles, and nullable `teamId` **override** (rotating-team formats — resolution is `override ?? participant.teamId` at read time, never copied rows) |
| `EventScore` | `event_scores` | per round per team: `front9`/`back9` (total computed), `enteredBy` stamp; unique (round,team) |
| `SimCourse` | `sim_courses` | sim wheel: canonical course (name, unique nullable `apiId` → GolfCourseAPI, city/state/country). Lists and the play log key on its id; linking merges duplicates |
| `SimPlayer` | `sim_players` | sim wheel participant — exactly one of `userId`/`guestId` (CHECK); `checked` = playing tonight (shared); `archivedAt` when removed with history |
| `SimListEntry` | `sim_list_entries` | one course on one player's list: `position` (drag order) + `tally`; unique (player,course) |
| `SimPlay` | `sim_plays` | play log: course, `playedAt`, `dateOnly`, `source` (wheel/manual_play/manual_entry/import), tee name/rating/slope/yards, comment, `loggedBy`, `legacyId` (old data.json id) |
| `SimPlayPlayer` | `sim_play_players` | who `played` / `suggested` a logged round |
| `SimSettings` | `sim_settings` | singleton id=1: courseLimit, tallyEnabled, tallyMode (ADDITIVE/MULTIPLIER), tallyMultiplier |
| `GolfCourseCache` | `golf_course_cache` | GolfCourseAPI course payloads (tees/holes), 90-day TTL, stale served when the API is unavailable |
| `EventGame` | `event_games` | side games/props: type (CTP/long drive/custom), optional round+hole, winner (participant or team), payout note, optional points |

## Route map

### Pages
- `(auth)`: `/login`, `/register` (static invite-only notice), `/forgot-password`, `/reset-password`, `/set-password` (invite completion)
- `(app)` (middleware-gated): `/tee-times` (unified chronological feed of tee times + tournaments + event cards, calendar, SSE auto-refresh, bell, ☰ header menu), `/tee-times/new`, `/tee-times/[id]` (roster, join/leave/confirm, weather, "what to expect", part-of-event banner), `/tee-times/[id]/edit`, `/events` (list), `/events/new` + `/events/[id]/edit` (admin), `/events/[id]` (the hub: standings, rounds + schedule builder, score entry, mulligan board, teams, games, AI outlook/recap), `/notifications` (full activity-feed history), `/feedback` (user feedback form), `/profile` (push toggle, calendar feed, defaults, prefs), `/account`, `/admin` (users + invites incl. event-only checkbox), `/admin/emails` (send log), `/admin/feedback` (submitted feedback, type-filterable), `/teams` (team generator: random / handicap-balanced / captains draw — client-side, EXCEPT `?event=<id>` mode which preloads the event roster and lets admins save the draw as the event's teams), `/whats-new` (permanent announcement list + how-to guides: email forwarding, calendar feed), `/sim` (Golf Course Wheel — gated by `User.simAccess`: SVG wheel + spin, players & ranked course lists, tallies/settings, play log, manual play for admins, 6 per-user themes; default "tee-shot reveal": the wheel whirls away mid-spin and its hub golf ball (`riso-ball.tsx`, shared art) is handed off to `shot-reveal.tsx` — a riso-print ball's-eye sequence (tee → clubhead smash → sky → top-down striped-fairway chase → green → cup → whip-tilt up the pin → slot-reel name), one pure timeline on a rAF loop writing SVG attrs; per-device toggle, tap to skip, skipped for reduced-motion), `/admin/announcements` (publish/delete; checkboxes to nudge bells and/or email members)
- `/email-actions/[action]` + `/email-actions/result`: no-login landing pages for email links

### API (all return JSON; auth = session unless noted)
- `POST /api/tee-times` create (+creator auto-member, +picked members) · `PATCH|DELETE /api/tee-times/[id]`
- `POST /api/tee-times/[id]/sim-status` `{on}` — host-only on/off for a hosted sim night · `PATCH /api/admin/sim-venues/[id]` — host + standing night (ADMIN)
- `POST|PATCH|DELETE /api/tee-times/[id]/members` — join/add, confirm-toggle, remove. Each mutation: DB write → `broadcastChange()` → notification fan-out
- `GET /api/events` — SSE stream (see Real-time)
- `/api/event/*` (singular — `/api/events` was taken by SSE) — the events module. `POST /api/event` + `PATCH|DELETE /api/event/[id]` (admin). Per event `[id]`: `POST rounds` (**schedule builder**: date+course+times[] → round + geocoded tee times in one shot, deliberately NO notifyNewTeeTime) · `PATCH|DELETE rounds/[roundId]` (delete removes its tee times too) · `PUT rounds/[roundId]/players` (mulligan/drive toggles + per-round team override; any session) · `POST teams`, `PATCH|DELETE teams/[teamId]`, `POST teams/bulk` (generator save — replaces teams+assignments) · `POST participants`, `PATCH|DELETE participants/[participantId]` · `PUT scores` (front9/back9 upsert, any session, enteredBy stamped) · `POST games`, `PATCH|DELETE games/[gameId]` (winner/details; delete admin) · `POST announce` (admin; the ONE schedule nudge — bell + push to everyone incl. EVENT users)
- `POST /api/auth/register` (ADMIN; invite by email) · `complete-invite` · `forgot-password` · `reset-password` (all token-based, no session)
- `POST /api/email-actions/[action]` — consumes `EmailActionToken`s (no session)
- `GET /api/calendar/[token]` — per-user ICS feed (token auth)
- `POST /api/cron/reminders` — `x-cron-secret` header auth; hit by systemd timer every 5 min
- `POST /api/inbound/email` — Resend `email.received` webhook (svix-signature auth). Member resolved by `From:` (manual fwd) or forwarding headers (Gmail auto-fwd). Haiku classifies `email_kind`: confirmation → dedupe → tee time created as the forwarder; cancellation → email the member a choice (never auto-acts); Google forwarding-confirmation → relayed to the requesting member (onboarding)
- `/api/admin/users/[id]` (+`/role`) — admin user management; protected-user guard in `lib/admin.ts`
- `POST /api/admin/broadcast/forwarding-howto`, `POST /api/admin/broadcast/feedback-announcement`, `POST /api/admin/broadcast/teams-announcement` — admin-only one-off enhancement announcements (each supports `testTo`/`dryRun`); respect `unsubscribedAll`. Triggered by an authed admin POST (no UI); standard flow is dryRun → testTo self → real send. **Superseded for future announcements** by `POST /api/admin/announcements` (persists an `Announcement` row + optional bell fan-out via `recordNotification` type "announcement" + optional pref-filtered email through the generic `announcementEmail` template) · `DELETE /api/admin/announcements/[id]`
- `/api/sim/*` (all `requireSimApi()`; every mutation `broadcastChange()`s): `POST players` (member or guest) · `PATCH|DELETE players/[id]` (check; delete archives if they have history) · `POST|PUT players/[id]/courses` (add / reorder) · `PATCH|DELETE entries/[id]` (tally ±1 / remove) · `POST tallies/reset` · `PATCH settings` · `POST spin` (play|skip — one transaction via `resolveSpin`; `manual:true` is admin-only) · `POST plays`, `PATCH|DELETE plays/[id]` (manual entry / edit / delete) · `GET courses/search?q=`, `GET courses/details/[apiId]` · `POST courses/[id]/link` (link or merge) · `PUT theme`. Admin: `POST /api/admin/users/[id]/sim-access`
- `/api/profile/*` — push subscription, calendar token rotation, defaults, notification prefs
- `POST /api/notifications/read` (mark read, all or by ids) · `/dismiss` (soft-dismiss via `dismissedAt`) · `/action` (session-authed inline Confirm/Decline/Join/Leave — re-validates live `actionState`, 409s stale taps, calls the shared `tee-time-actions` cores). No `GET` — the bell is server-rendered from `getResolvedFeed` and refreshes via SSE
- `POST /api/feedback` — user feedback (type bug/idea/other + message); saves a `Feedback` row + emails all admins with Reply-To = submitter (`kind: "feedback"`); types/validation/cap shared via `lib/feedback-types.ts`
- `/api/guests`, `/api/users/search`, `/api/weather` · `POST /api/weather/refresh` — force-regenerate one tee time's cached "what to expect" blurb (fresh Open-Meteo fetch + Claude call)

## lib/ inventory

| Module | Exports / role |
|---|---|
| `auth.ts` | next-auth config; JWT carries `id`+`role`; session callback copies them onto `session.user`. Also carries `sessionVersion` |
| `session.ts` | `auth()` for pages + API routes: the JWT session checked against the DB (user exists, `sessionVersion` matches). A password reset bumps the version, ending old sessions |
| `admin.ts` | `requireAdmin()` (redirects), `isAdmin()`, `isProtectedUserId()` |
| `prisma.ts` | client singleton (globalThis guard for dev HMR) |
| `events.ts` | `broadcastChange(teeTimeId?)`, `subscribeToChanges()` — in-process pub/sub backing SSE |
| `mailer.ts` | `sendMail({to,subject,text,html,kind,replyTo?})` — THE email choke point: serialized queue (600ms gap, 3 retries) + `email_log` writes; optional `replyTo` (feedback sets it to the submitter) |
| `feedback-types.ts` | single source for the feedback set (bug/idea/other) + label + `isFeedbackType` validator + message cap — shared by the form, API route, and email template (client-safe, no server-only) |
| `email-templates.ts` | one function per email kind; shared `shell()`/`btn()` HTML helpers |
| `email-actions.ts` | `mintToken`/`verifyToken`/`markUsed`/`buildActionUrl` for email link actions |
| `tee-time-actions.ts` | `confirmMembership`/`declineOrLeaveMembership`/`joinTeeTime` — shared mutation cores (DB write + `broadcastChange` + `notify*`), called by BOTH the email-action route and the inline feed-action route so they behave identically |
| `notification-events.ts` | `notifyMemberJoined/Left/AddedToTeeTime/NewTeeTime` — fan-out per recipient: **records the in-app feed (always), then** pref-filters → email + push. Feed write is NOT pref-gated |
| `notification-feed.ts` | `recordNotification`/`recordNotificationOnce` (write a feed row; "Once" is idempotent on (user,type,url) for the reminder cron), `getResolvedFeed` (load feed + enrich each item with live `actionState`: confirmable/confirmed/joinable/full/already_on/past/gone/none) |
| `notifications.ts` | `shouldNotify`, `filterEligibleUsers` (preference checks — email/push only; the feed ignores them) |
| `push.ts` | `sendPushToUser` — web-push, prunes 410-gone endpoints |
| `ics.ts` | calendar feed rendering; **UID_DOMAIN frozen at infiniterien.com on purpose** (stable UIDs) |
| `weather.ts` | Open-Meteo geocode (24h cache) + forecast (30m cache) |
| `weather-summary.ts` | `getRoundSummary` — Claude `claude-haiku-4-5` blurb; when the course matches `course-holes.ts` and wind ≥8mph, the prompt gets a per-hole wind block (headwind/tailwind/cross by bearing) so it can call out specific holes |
| `weather-summary-cache.ts` | sliding-TTL in-process cache for the blurb (24h when ≥7d out → 30min day-of; null summaries retry in 10min). Keyed on tee time id, invalidated by teeOff/coords/course change. Callers: detail page + reminders cron. Works because prod is one systemd process |
| `course-holes.ts` | course matcher (free-text `TeeTime.course` → aliases) + hole/wind relation math. Data: `course-hole-data.generated.ts` (8 OSM courses via `scripts/generate-hole-bearings.mjs`) + Lincoln Park manual |
| `inbound-email.ts` | webhook signature verify (svix scheme, no dep), Resend received-email fetch, `forwardingMailboxes()` (Gmail auto-fwd member from headers), Haiku `email_kind` classification + booking extraction (JSON-schema + zod), `parseForwardingConfirmation()` (Google onboarding link), CT-wall-time→UTC |
| `tournament.ts` | `parseTournamentFields` — validation for the TOURNAMENT variant (also accepts `SIM`) |
| `sim-nights.ts` | hosted sim-night cores: `initialSimStatus`, `confirmSimNight`/`cancelSimNight` (host-only, broadcast + `notifySimNightStatus`), `proposeStandingSimNights` (cron, idempotent per venue+date) |
| `time.ts` | America/Chicago helpers (`startOfTodayInAppTz`, `appTzWallTimeToUtc` for the schedule builder, `isoDateInAppTz`) — app displays Central, server runs UTC |
| `golf-events.ts` | events-module core: `eventStatus()` (derived from dates), `getEventForHub()` (the hub include tree), `computeStandings()` (cumulative team strokes or individual points + leader line), `roundTeamId()` (override ?? default), `parseEventFields()` |
| `event-report.ts` | AI reports for the hub, same cache discipline as weather-summary-cache: weekend **outlook** (multi-round forecast → Haiku, sliding TTL) + post-round **recap** (scores/mulligans/games → sports-writer paragraph, cached on a content hash so it regenerates only when data changes) |
| `sim-wheel.ts` | sim wheel odds engine (client-safe): eligibility (checked → minus session skips → top-N), combined slices, true probabilities for both modes, `pickSlice`, `landingRotation` |
| `sim.ts` | sim server data: `getSimViewer`/`requireSimApi` (DB-read access flag), `getSimHub` (page payload), `findOrCreateCourse`, tee/course parsing |
| `sim-actions.ts` | `resolveSpin` — Play/Skip in one transaction (server-recomputed wheel, tally bumps, log, remove from every list) |
| `golf-course-api.ts` | GolfCourseAPI v1.3 (Bearer auth) search + cache-first details (`golf_course_cache`); ids are opaque 8-char strings, legacy numeric ids from the old app are cache-only |
| `tee-time-defaults.ts` | per-user new-tee-time defaults |

## Cross-cutting flows

**Join a tee time** (the canonical mutation): client POSTs
`/api/tee-times/[id]/members` → unique-constraint create (409 on dupe;
self-join auto-confirms) → `broadcastChange(teeTimeId)` → every open
client's EventSource fires `router.refresh()` (~1s) →
`notifyAddedToTeeTime` + `notifyMemberJoined` record an in-app feed row for
each recipient (always) then fan out email (queued) + push to eligible
users → each email lands in `email_log`. The SSE refresh re-renders the bell,
so the feed badge updates live (~1s) for joins/leaves/adds/new-tee-times.

**In-app feed (the header bell)**: every nudge is mirrored to a `Notification`
row via `recordNotification`, written regardless of prefs — it's the "in case
you missed it" channel. The bell on `/tee-times` is server-rendered from
`getResolvedFeed` (which attaches a LIVE `actionState` per item, so buttons are
never dead) and rides the existing SSE `router.refresh()`. Items offer inline
Confirm/Decline/Join/Leave (→ `/api/notifications/action` → shared
`tee-time-actions` cores), per-item dismiss, and mark-all-read; "See all" opens
`/notifications`. Reminders are the one non-live source (no `broadcastChange`) —
they surface on the next refresh/resume/30s-poll.

**Invite a user**: admin POSTs email → provisional user (random unusable
password hash) + 7-day token → invite email → `/set-password` →
`complete-invite` finalizes transactionally → all admins get an
"admin-alert" email.

**1h reminder**: timer ticks `/api/cron/reminders` → members of tee times
inside the window with `remindedAt IS NULL` get a feed row
(`recordNotificationOnce`, idempotent) + email + push → `remindedAt` stamped;
editing a tee time's time clears it so reminders re-fire. The cron also runs
the hourly cleanup, which now also prunes old notifications (read >30d, any >90d).

**Email-to-tee-time**: member forwards a ForeUp email to `tee@tee3golf.com`
→ Resend webhook → verify signature → **resolve the member**: by `From:` if
it's a member (manual forward), else by the `Delivered-To`/`X-Forwarded-For`
headers (Gmail filter auto-forward keeps the original `From:`, e.g. ForeUp;
Gmail's `+caf_` envelope passes SPF so it can't be forged). Strangers dropped
silently. Fetch full body from Resend → Haiku classifies `email_kind`:
- **confirmation** → extract course/date/time/players (course canonicalized
  against existing spellings — ForeUp reports the facility, e.g. "King's Walk
  or Lincoln Golf Course") → CT wall time → UTC → dedupe on exact `teeOffAt`
  (duplicate → "already on the board" reply) → create with forwarder as
  confirmed booker → `broadcastChange` + `notifyNewTeeTime` + "created" reply.
- **cancellation** → NEVER auto-acts (ambiguous: removed self vs whole booking
  off). If it matches a tee time the member is on, email them `leave` /
  `cancel_teetime` action links; else drop quietly.
- Failures get a "couldn't read that" reply pointing at /tee-times/new.

**Forwarding onboarding relay**: when a member sets up Gmail auto-forwarding,
Google's confirmation lands at `tee@` (not them). `parseForwardingConfirmation`
detects it (`forwarding-noreply@google.com` + `/mail/vf-` link) and relays the
link to the requesting member's on-file address (parsed address used only to
look them up); unknown requester → admin alert, no relay.

## Client patterns worth knowing

- `AutoRefresh` (SSE) is mounted on list + detail pages; refresh on every
  event AND every (re)connect; 30s poll only as fallback; `pageshow`
  handler for iOS PWA bfcache.
- Mutating buttons are small client components (`join-button`,
  `member-row`, `my-status-bar`, `delete-button`) doing raw `fetch` +
  `router.refresh()`; destructive actions require a `window.confirm`
  (the unguarded ✕ once silently removed a member — don't regress this).
- `MyStatusBar` uses optimistic local state reconciled by refresh.
- `NotificationBell` (+ the `/notifications` page) share `feed-shared.tsx`
  (row rendering + `post*` action helpers). State is a prop-overlay model
  (`overrides`/`dismissed`/`clearedSig` layered over always-fresh server props)
  — NOT setState-in-effect/ref-in-render, which the project's react-hooks lint
  rejects. The panel anchors `left-0 z-30` (it's at the header's left edge).
- PWA: standalone display; `sw.js` handles push + notification clicks
  only — no fetch caching, so deploys are picked up on next load.

## Security posture (details in INFRA.md / HOTFIX-FOLLOWUP.md)

Invite-only registration (post bot-attack) · middleware auth gate ·
admin APIs 404 to non-admins · email action tokens hashed + single-use ·
nginx rate limits on auth endpoints (real client IPs restored behind
Cloudflare) · origin firewalled to CF ranges · robots.txt + noindex.
