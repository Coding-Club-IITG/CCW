# CCW Project Context

> Keep this document current. Update it in the same change whenever its product,
> architecture, or deployment information becomes outdated.

## Product

CCW is Coding Club IIT Guwahati's public website and authenticated internal
workspace. It supports the club's public presence, member tools, competitive
programming systems, content, administration, and background integrations.

## Major Features

- **Public content:** Blogs, events, projects, and club team information.
- **Member workspace:** A dashboard, member profiles, shared files, and
  notifications, plus an internal calendar for general and module events.
- **Competitive programming:** Platform profiles, contest rooms and
  tournaments, Problem of the Day (POTD), leaderboards, and solving tools.
- **Collaboration:** Hackathons, participant teams, and related member
  workflows.
- **Browser notifications:** Opt-in Web Push on supported desktop and mobile
  browsers.
- **Administration:** Management surfaces for users, content, events, projects,
  notifications, hackathons, contests, and recruitment.
- **Pulse:** Live, host-run quizzes joined by room code. Durable quiz data
  lives in MongoDB (`PulseQuiz`, `PulseAuditEvent`, `PulseResponse`); live session state is
  planned for Redis. Phase 1 currently contains the data models, host
  authorization/linking helpers, and audited management APIs; pages are next.

## Stack

- Next.js 16 App Router, React 19, and strict TypeScript
- SCSS Modules and shared CSS variables
- Hanken Grotesk for text, JetBrains Mono for labels and metadata,
  and Handjet for display type
- MongoDB with Mongoose and the better-auth MongoDB adapter
- Redis for shared runtime state, caching, and queue support
- Agenda and BullMQ background processing
- Microsoft institute and Google authentication through better-auth
- pnpm for package management and PM2 in production

## Repository Map

- `src/app/(public)`: public pages such as blogs, events, projects, team
  information and recruitment
- `src/app/(protected)`: authenticated internal and administrative pages
- `src/app/api`: API route handlers
- `src/components`: feature and shared React components;
  `src/components/pulse/live` holds the Pulse live host, presenter and
  participant views (see `src/lib/pulse/live/LIVE_VIEWS.md`)
- `src/lib`: authentication, authorization, integrations, jobs, queues, caching,
  and shared utilities
- `src/lib/actions`: server actions and their strict exception boundary
- `src/lib/access`: role and resource-specific authorization policies
- `src/lib/api`: shared API/action contracts, HTTP response helpers,
  session authorization, request schemas, and upload boundaries
- `src/lib/contests`: contest runtime schemas, client DTOs, bracket domain
  logic, queues, and realtime event publishers
- `src/lib/env`: pure Zod runtime schemas and process-specific validated exports
- `src/lib/jobs`: Agenda setup, scheduled job implementations, and their shared
  schedule configuration
- `src/lib/pulse`: Pulse live-quiz constants, room-code generation, and audit
  helpers, draft schemas, and atomic host-assignment linking;
  `src/lib/pulse/responses` holds host-paced answer submission and locking
- `src/lib/platforms`: Competitive Programming platform integration adapters
  and shared coordination
- `src/models`: Mongoose models
- `src/styles`: global theme variables and reusable SCSS mixins
- `src/worker.ts`: standalone Agenda and BullMQ worker entry point
- `src/proxy.ts`: public/internal route protection and signed-in redirects

## Runtime Boundaries

- Server Components are the default rendering boundary.
- Client Components provide focused browser-side interaction.
- Server actions and API routes perform data access, authentication,
  authorization, and input validation.
- JSON APIs and exported server actions use `AppResult<T>`: successful values
  are `{ ok: true, data }`; failures are `{ ok: false, error: { code, message,
fields?, requestId? } }`. HTTP routes derive their status from the stable
  error code. Better Auth, successful SSE streams, binary asset responses,
  redirects, and metadata retain their framework/library transport formats.
- Runtime configuration has separate web, worker, CLI, test, and browser
  profiles. Worker requires MongoDB and Redis, but not web-only
  credentials or upload settings. Standalone entry points load dotenv
  before importing their validated profile.
- MongoDB is the persistent application store.
- Redis supports runtime coordination, caching, and queued contest work,
  including best-effort Web Push delivery through BullMQ.
- The standalone worker runs scheduled synchronization, reminder, cleanup, and
  contest-processing jobs.
- Internal calendar events are the scheduling source of truth. Public event
  drafts and publications are linked one-to-one to calendar records.
  The linked calendar location is displayed publicly, while its external
  URL, agenda, minutes, and reminders remain internal.
- Public discovery is server rendered and URL-driven. Blog and event filters,
  sorting, pagination and the archive window all live in the query string, so
  every state is server rendered, shareable and crawlable; only the controls
  themselves hydrate.
- Internal pending and failure states are file-based. Each route archetype has
  its own `loading.tsx` skeleton whose header renders for real,
  and `(protected)` owns one `error.tsx` and one `not-found.tsx`.
- Theme-dependent rendering must be done in CSS keyed off `[data-theme]`, not by
  branching on the theme store. The store reads a cookie that is unavailable
  during server rendering, so a JavaScript branch desynchronises hydration.
- Atlas is the global command-and-search surface, opened from the navbar
  or with Ctrl/Cmd+K outside editable controls. Anonymous searches include
  public content, while signed-in searches can include every internal
  record already permitted by the existing resource policies.
- Public blog, event, and project images store normalized focal points for
  consistent responsive crops. Event cards and quick views use 4:5, while blog
  listings and project covers use 16:10. Detail-page images retain their
  natural aspect ratio.
- Open Graph covers are generated per request by `src/app/api/og/route.tsx` from
  `?kicker=`, `?title=` and `?meta=`.
- Platform integrations currently include Codeforces and AtCoder, with contest
  aggregation also covering other competitive-programming platforms.
- `@ronits2407/cp-api` owns CP Platform HTTP requests, retries,
  process-local rate limiting, parsing, and its in-memory L1 cache.
  CCW keeps Redis-backed user/cron locks, interactive Codeforces
  request coordination, and shared L2 metadata caches.

## Authentication and Access

Authentication uses better-auth with one approved identity per user: Microsoft
for `@iitg.ac.in` within the institute tenant, or verified Google `@gmail.com`.
Institute users can verify Google in their profile and submit a switch request.
Public pages are available without a session, while internal and administrative
pages are protected by `src/proxy.ts`. Authorization policies live in `src/lib/access`.
Parsing and display formatting for role data live in `src/lib/roles.ts`.

Each user has one permission level in `access` (`Member`, `Head`, or `Admin`),
one `YYYY-YY` academic year in `tenure`, Head-only scope in `managedModules`,
and an independent `roles` array of club or module positions.
`isHead()` authorizes Head and Admin; `isAdmin()` authorizes Admin only.
Better-auth can expose `managedModules` and `roles` as JSON strings, so use
`parseManagedModules()` and `parseRoles()` at that boundary.

Route protection belongs in `src/proxy.ts`; this project does not use
`middleware.ts`.

Pulse host assignments live inside `PulseQuiz`. A pending owner has one owner
email assignment and a null `ownerId`; an existing quiz with only an `ownerId`
continues to work. Verified Microsoft institute sign-ins bind pending assignments
to the approved User identity, update host IDs, and write `host.linked` in one
MongoDB transaction. The lazy Pulse guard retries linking before reading the quiz
and fails closed on persistence errors. Google, development, and unstamped
sessions do not bind assignments. Binding never changes CCW access or roles;
existing approved-user sign-in restrictions remain in force.

Heads create each quiz draft and assign its owner by IITG email. The assigned
host prepares questions in that draft; assignment does not grant permission to
create new quiz records. Names are display information, while verified email
and the linked User ID establish the host's identity.

Host quiz reads and lists also require a Microsoft institute session after an
assignment is linked. Pulse admin capabilities take precedence when a CCW
Head/Admin is also assigned as a co-host. Admin and host management writes re-read quiz membership
inside their transaction; co-hosts can add only, while owners and admins can
add/remove. The owner identity is permanent. Duplicate emails and known users
already assigned to the quiz are rejected.

Pulse management APIs are `/api/admin/pulse` (GET list, POST create),
`/api/admin/pulse/[quizId]` (GET detail), `/api/pulse/host` (GET own list),
and `/api/pulse/host/[quizId]` (GET own detail). Both detail routes have
`/cohosts` (POST add, DELETE remove with an email JSON body). Lists support
`page`, `limit`, and `status`. Every route uses Pulse guards, a no-store JSON
boundary, and explicit management DTOs; writes require an allowed Origin.
Quiz creation and assignment changes are audited in MongoDB transactions.

Pulse guards use `PULSE_NOT_AUTHORIZED` (403), `PULSE_NOT_HOST` (403), and
`PULSE_QUIZ_NOT_FOUND` (404) within the shared `AppResult` envelope. Pulse
administration uses the existing CCW `isHead` check (Head or Admin), as clarified
by the maintainer. Regular members gain no Pulse administrator privileges.
Guest participation is deferred and new quizzes default to `allowGuests: false`.
The agreed initial realtime scope is one Socket.IO process with direct broadcasts;
Pulse Redis Pub/Sub and custom heartbeat logic are deferred. Existing CCW realtime
behavior is unchanged.

Pulse participant sign-in uses the same Microsoft tenant with a separate,
eight-hour encrypted HttpOnly cookie scoped to `/api/pulse`. The participant
OAuth callback is `<BASE_URL>/api/auth/pulse-participant/callback`; register it
as a web redirect URI in the existing Microsoft Entra application for each
environment. No CCW user, account or management session is created. Registration
and blocking must use `getPulseParticipantIdentity(request)` from
`src/lib/pulse/participantAuth.ts`: its `iitgUserId` is the verified Microsoft
subject (the same identifier as the existing Microsoft account's accountId),
including for CCW members.

Pulse room lookups use shared Redis counters with 60-second expiry: 30 per
participant, 1,500 per source IP, 1,200 per room code and 6,000 platform-wide.
Both the public pre-lobby lookup and authenticated join lookup consume the
shared budgets. The ingress proxy must overwrite or append the actual source
IP to X-Forwarded-For, and direct access to the application server must be
restricted. Redis failure temporarily disables room lookup.

## Pulse Phase 2: Deck Editor

Phase 2 adds the host deck editor at `/pulse/host/[quizId]/edit`, linked from the
host quiz page. Admin screens stay under `/admin/pulse`. The editor is for the quiz's
owner and co-hosts and supports Info, MCQ, and Q&A slides; guests, the participant
screen, autosave, revision history and Redis (including for the editor lock) remain
out of scope for Phase 2. Slides stay in `PulseQuiz.slides` as
`{ slideId, order, type, content }`. One set of Zod schemas (`deckSchemas.ts`) is
shared by the server and the editor, and slide edits are pure functions in `deck.ts`
(including non-destructive slide-type switching backed by `deckEditorStore.ts`).
Slide Markdown validation and rendering share the safe-Markdown policy in
`markdownPolicy.ts`. A stored deck with a slide type the editor doesn't support is
refused (`CONFLICT`) rather than rewritten.

Routes: `GET`/`PUT /api/pulse/host/[quizId]/deck` and `POST`/`DELETE
/api/pulse/host/[quizId]/lock`. The deck and configuration are editable only while
the quiz is `draft` or `scheduled`. Saving is explicit and whole-deck. The editor
asks Stay/Leave before in-app navigation and relies on the browser's own prompt for
reload or close.

Editor lock: held in MongoDB only, in `PulseQuiz.editorLock` (`lockedBy`, `lockedAt`,
`expiresAt`, `token`). Acquire is one atomic update that succeeds only if the lock is
free, expired or already the caller's; it sets a new random token and a 10-minute
`expiresAt`. Release clears the lock only for a matching token. There is no
heartbeat: the lock expires by `expiresAt`, and the editor then shows that it was
released due to inactivity and offers to take it again. Another host sees a read-only
banner naming the editor. The token is returned only to the host who acquired it.

Save: `PUT` validates the whole deck (`VALIDATION_ERROR` with field paths) and then
writes with a single conditional `findOneAndUpdate` that matches the quiz, an
editable status, the lock holder, an unexpired lock token and `deckVersion`. It
increments `deckVersion`, and a `deck.saved` audit event is written in the same
transaction. Success is reported only if that write matched; otherwise the specific
`CONFLICT` is returned (lock lost, lobby opened, deck changed elsewhere) and a failed
write returns `SERVICE_UNAVAILABLE`. The editor keeps the draft on any failure and
offers "Reload latest" on a conflict. `deckVersion` and the lock token are additions
to the design docs: they stop a stale lock holder or tab from overwriting newer work.

Configuration copy (design docs, quiz history): `POST /api/admin/pulse` accepts an
optional `copyConfigFrom` quiz ID. The source's delivery, registration and settings
are validated and stored in the same audited creation transaction; slides are never
copied. If the source's "show after these questions" list was its leaderboard's only
trigger, the copy enables manual showing so the leaderboard stays reachable. No new
`PULSE_*` error codes were added in this phase.

### Configuration validation and lifecycle lock

All rules live in `deckSchemas.ts` and are shared by the API, the model and the editor,
which checks a draft with the same rules before sending a save. Errors are
`VALIDATION_ERROR` with field paths (`slides.2.content.points`, `settings.timer.overallEnabled`).

- **Scoring:** MCQs use `points` (1–100), then `settings.scoring.defaultPoints`,
  then 100. Host-paced scoring supports optional `penalty` (whole points),
  `partialCredit` and `minimumSpeedFactor` at quiz and slide level. Legacy defaults
  are zero penalty, exact match and a 50% minimum. A quiz may set a cumulative
  `scoreFloor`. Unanswered questions and polls score zero. `time_based` scoring
  requires a timer on every scored question.
- **Timers:** per-question timers are host-paced only (5–3600 s, at most the overall
  timer). Participant-paced quizzes must use the overall timer (1–86 400 s).
- **Randomization:** host-paced quizzes shuffle once per room (so a shared screen and
  the answer controller stay consistent); participant-paced quizzes shuffle per
  participant. The switch and its choices must agree.
- **Leaderboard:** the switch and its triggers must agree, and an enabled leaderboard
  needs at least one trigger. "After these questions" lists scored MCQs only, without
  duplicates, and is host-paced only.
- **Registration:** guests are deferred, so IITG accounts can't be switched off.
- **Complete deck** (`pulseCompleteDeckSchema`): draft rules plus at least one
  question, two for question shuffling, and no leaderboard or answer/score reveal
  when nothing is scored. Drafts may be saved without meeting these; every save of a
  `scheduled` quiz must. The deck DTO reports `status` and `readiness`. Phase 3's
  schedule and open-lobby actions must check this schema.
- **Operations** (`POST .../deck/operations`): `create`, `update`, `delete`,
  `duplicate`, `reorder` and `config` (replaces whole sections). Each is checked as it
  applies, then the result is checked as a whole; errors map back to `operations.N.*`.

Lifecycle (`lifecycle.ts`, design doc §7.9): `PULSE_STATUS_TRANSITIONS` is the only
allowed set of status changes, and nothing leads back to `draft` or `scheduled`. The
`PulseQuiz` model enforces it for every write: document saves reject illegal
transitions and any change to `slides`, `delivery`, `registration`, `settings` or
`deckVersion` once the stored status is past `scheduled`; `updateOne`, `updateMany`
and `findOneAndUpdate` filters are narrowed so such writes match nothing; whole-document
replacement is refused. Both rules are judged against the status before the write, so
one update may open the lobby and record final configuration together. `bulkWrite`
and raw collection writes bypass Mongoose and must not be used for Pulse quizzes.
Scheduling, opening the lobby and cancelling are Phase 3. Audience Q&A slides and
comments are out of scope for now.

### Pulse Phase 3.3: Custom registration fields

`PulseQuiz.registration.fields` is an ordered list of field definitions with a
stable `fieldId`, type, label, required flag and options (empty for non-select
fields). Older quizzes default to an empty list. Hosts edit the list in the
existing settings panel and save it with the whole deck under the editor lock and
deck version. The registration configuration freezes when the lobby opens.

`registrationSchemas.ts` validates definitions and answers using shared Zod
schemas. Answers are a flat object keyed by field ID, with strings, finite
numbers, booleans or arrays of selected option strings as appropriate. A required
checkbox must be checked. Optional answers can be omitted. The limits are 20
fields, 20 options per select, 120 characters per label or option, 200 characters
for short text, 2,000 for long text, numbers within ±1 billion, and serialized
UTF-8 limits of 32 KiB for definitions and 16 KiB for answers.

The Phase 3.2 room lookup (`?join=1`) includes `registrationFields` only when
the authenticated participant's entry state is `registration`. Legacy quizzes
return an empty array. `PulseRegistrationForm` renders those frozen definitions
in order and supplies validated answers to its caller; the join page submits
them through the Phase 3.4 registration endpoint. Registration answers contain
only configured field IDs.

### Pulse Phase 3.4: IITG participant registration and capacity

`PulseParticipant` (`pulse_participants`) holds one record per IITG user per
quiz: IITG identity only (`iitgUserId`, private email, display name and a
`visibleName` such as `Ansh#4821`), `registrationResponses`, `state`
(`registration`, `presence`, `removed`, `blocked`), `progress` and `result`.
Guests, `guestId` and recovery tokens are deferred; a participant rejoins through
their participant session. Indexes: unique `(quizId, identity.iitgUserId)`,
unique `(quizId, identity.visibleSuffix)` (display names may repeat, labels
can't), `(quizId, state.registration)` and `(quizId, result.score)`.

`POST /api/pulse/room/[roomCode]/register` with `{ answers }` requires the
participant identity from `getPulseParticipantIdentity`, an allowed Origin and
the shared per-participant lookup budget. It returns
`{ visibleName, entry, alreadyRegistered }` and never echoes email or answers.
Answers are validated against the quiz's stored, frozen `registration.fields`.
Registration is final: a repeat or concurrent submission returns the existing
registration unchanged. The room lookup includes the caller's own `visibleName`
once registered.

Registration is accepted in `lobby_open`, or in `live` when
`registration.allowLateJoin` is set, with the same messages as the room lookup
(`resolvePulseEntry`). Capacity is enforced in one MongoDB transaction: a
conditional `$inc` of `participantCount` (status, late join, IITG accounts and
`participantCount < maxParticipants` in the filter), then the participant insert.
If either step fails nothing is kept, so concurrent registrations never exceed
the limit and `participantCount` counts active registrations exactly.

A removed participant (`state.removed`) registers again on the same record,
keeping their visible label, with new answers. Phase 3.5 removal must therefore
set `state.removed` and decrement `participantCount` in one transaction; a
blocked participant is rejected (`FORBIDDEN`).

### Pulse Phase 5.2: Server timers, pause and resume

`src/lib/pulse/timers` holds the host-paced server clock (see `TIMERS.md`).
Timer state lives in the live quiz state (`source.timer`). It changes only
through 4.3's `liveState.commit`, one compare-and-swap per transition, and
each change is published as `quiz.timer.updated`. Nothing ticks: wake-ups are
scheduled at deadlines, and clients count down from `deadlineAt` and
`serverTime`.

- **Deadline rule:** `isBeforeDeadline(receivedAt, deadlineAt)` is half-open,
  so an action received exactly at the deadline is late. It is the same rule
  as 5.3's answer window.
- **Pause:** pause and resume are presenter-only (checked through 5.1's
  `canControl`). Pause freezes both clocks at the same server time. Repeats
  change nothing.
- **Expiry:** question expiry locks that question only. Overall expiry moves
  the quiz to `interaction_locked`. Neither completes the quiz. A wake-up is
  applied only if its slide, generation and deadline still match.
- **For 5.3:** `commitInteraction` is the submission rule. It checks the pause,
  slide, generation, lock and deadline in the same commit as the write.

## Database Notes

The configured MongoDB deployment uses a replica set. Confirm replica-set
availability before choosing a transaction-based implementation.

Each completed privileged user intent is stored with a bounded, resource-specific
before/after summary in Audit log, which operates in a fail-closed manner.

## Branches and Deployment

Pull requests normally target `dev`. The live website is deployed from `prod`
through `.github/workflows/deploy.yml`. After the maintainers consider `dev`
stable, it is promoted to `prod`.

Pulse work in this checkout uses `pulse-phase-1`, branched from `pulse`.
Commit feature changes on `pulse-phase-1` and target `pulse` with the pull request.
The first pull request contains P1.1-P1.3 fixes and backend APIs. P1.4 pages,
browser E2E tests, and CI updates will use a separate branch from the updated
`pulse` after the first pull request is merged.

If this document and the implementation disagree, stop and ask a maintainer
which behavior is intended before proceeding.
