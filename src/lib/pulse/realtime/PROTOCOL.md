# Pulse Phase 4.1 Realtime Protocol & Idempotency Reference

Shared wire format, correlation/idempotency rules, error recovery, and gap
detection for Pulse realtime clients and Phase 4.2/4.3 server integrations.
All types and Zod validators are exported from `@/lib/pulse/realtime`.

## Message Directions & Required Fields

| Message `type`                                                       | Direction       | Required Fields                                                       | Optional Fields                                                        |
| -------------------------------------------------------------------- | --------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `pulse.join`                                                         | client → server | `type`, `quizId`, `requestId`                                         | `lastSeenVersion`                                                      |
| `pulse.snapshot.request`                                             | client → server | `type`, `quizId`, `requestId`                                         | `lastSeenVersion`                                                      |
| `pulse.command`                                                      | client → server | `type`, `quizId`, `requestId`, `idempotencyKey`, `command`, `payload` | `expectedVersion`                                                      |
| `pulse.ack` (success)                                                | server → client | `type`, `ok: true`, `requestId`, `serverTime`                         | `quizId`, `idempotencyKey`, `command`, `version`, `replayed`, `result` |
| `pulse.ack` (failure)                                                | server → client | `type`, `ok: false`, `requestId`, `serverTime`, `error`               | `quizId`, `idempotencyKey`, `command`, `replayed`                      |
| `pulse.snapshot`                                                     | server → client | `type`, `version`, `serverTime`, `quiz: { status }`                   | `quizId`, `requestId`, `state`                                         |
| `snapshot.required`                                                  | server → client | `type`, `quizId`, `reason`, `serverTime`                              | `currentVersion`, `lastSeenVersion`, `requestId`                       |
| Incremental event (`quiz.state.changed`, `counter.incremented`, ...) | server → client | `eventId`, `quizId`, `version`, `type`, `serverTime`, `payload`       | `prevVisibleVersion`                                                   |

All schemas use `z.strictObject`: unknown fields, server-only data (e.g.
answer keys, editor lock tokens, emails, raw registration answers), and
caller-supplied `userId`/`actorId`/`role` on commands are rejected with
`PULSE_INVALID_MESSAGE` before dispatch.

## `requestId` vs `idempotencyKey`

- **`requestId`** identifies one **network attempt**. Generate a fresh ID on
  every send and every retry (`newRequestId()`).
- **`idempotencyKey`** identifies one **logical user action**.
  - Retry after timeout / dropped reply: **new `requestId`**, **same
    `idempotencyKey`**, **identical payload**.
  - Deliberate new action (even with identical payload): **new `requestId`**
    and **new `idempotencyKey`**.
- Helper: `createCommandMessage({ quizId, command, payload, idempotencyKey? })`.

## Idempotency Scoping, Payload Hashing & Retention

Redis keys are scoped strictly to:

```text
<prefix>:<sha256(quizId)>:<sha256(actor.kind + ":" + actor.id)>:<sha256(command)>:<sha256(idempotencyKey)>
```

- The authenticated `actor` comes exclusively from Phase 4.2 server auth, never
  from the command payload.
- Quiz `A` and quiz `B` are isolated; host `H`, signed-in participant `P1`, and
  guest `P2` are isolated.
- Payloads are hashed with `canonicalJson` (recursively sorted keys) + SHA-256.
  Key reuse with a different payload returns `PULSE_IDEMPOTENCY_CONFLICT`.
- **Defaults:**
  - `retentionSeconds`: `3600` (1 hour) for `completed`, `failed`, and
    `uncertain` records.
  - `pendingLeaseMs`: `30_000` (30 s) while an attempt is actively running.
  - `waitTimeoutMs`: `5_000` (5 s) polling interval (`50` ms) before a
    concurrent retry returns `PULSE_COMMAND_IN_PROGRESS`.
  - `redisTimeoutMs`: `2_000` (2 s) per Redis call; Redis outages fail closed
    with `PULSE_REALTIME_UNAVAILABLE`.

## Command Execution Order

1. Validate wire envelope (`pulseCommandMessageSchema`).
2. Check **current permissions** via Phase 4.2 `authorize` — **runs on every
   attempt, including replays**, so revoked/blocked users cannot read cached
   outcomes.
3. Validate command-specific payload schema.
4. Atomically reserve or inspect the Redis record via Lua script.
5. Handle states:
   - `reserved`: execute mutation once, persist `completed` (fenced by
     `ownerToken`), emit broadcast once, return `pulse.ack` (`replayed: false`).
   - `completed` / `failed`: return saved outcome with the **retry's
     `requestId`** and `replayed: true` (never re-executes or re-broadcasts).
   - `conflict`: return `PULSE_IDEMPOTENCY_CONFLICT`.
   - `pending`: poll up to `waitTimeoutMs`; return outcome if settled, else
     `PULSE_COMMAND_IN_PROGRESS`.
   - `pending_expired` / `uncertain`: call Phase 4.3 `reconcile`; promote to
     `completed` if the mutation is confirmed committed, otherwise return
     `PULSE_COMMAND_UNCERTAIN`. **Never blindly reapply an uncertain write.**
   - Deterministic uncommitted failure (`committed: false`, `retryable: false`):
     persist `failed` so retries replay the same error.
   - Retryable uncommitted failure (`committed: false`, `retryable: true`):
     release the reservation (fenced by `ownerToken`) so retries can execute.

## Sample Packets

Success:

```json
{ "type": "pulse.command", "quizId": "A", "requestId": "r1", "idempotencyKey": "k1", "command": "counter.increment", "payload": { "delta": 1 } }
{ "type": "pulse.ack", "ok": true, "quizId": "A", "requestId": "r1", "idempotencyKey": "k1", "command": "counter.increment", "version": 1, "serverTime": "2026-12-22T10:00:01Z", "replayed": false, "result": { "value": 1, "delta": 1 } }
```

Retry after dropped reply (same `idempotencyKey`, new `requestId`):

```json
{ "type": "pulse.command", "quizId": "A", "requestId": "r2", "idempotencyKey": "k1", "command": "counter.increment", "payload": { "delta": 1 } }
{ "type": "pulse.ack", "ok": true, "quizId": "A", "requestId": "r2", "idempotencyKey": "k1", "command": "counter.increment", "version": 1, "serverTime": "2026-12-22T10:00:01Z", "replayed": true, "result": { "value": 1, "delta": 1 } }
```

Reused key with different payload:

```json
{ "type": "pulse.command", "quizId": "A", "requestId": "r3", "idempotencyKey": "k1", "command": "counter.increment", "payload": { "delta": 2 } }
{ "type": "pulse.ack", "ok": false, "quizId": "A", "requestId": "r3", "idempotencyKey": "k1", "command": "counter.increment", "serverTime": "2026-12-22T10:00:02Z", "replayed": false, "error": { "code": "PULSE_IDEMPOTENCY_CONFLICT", "message": "This idempotencyKey was already used with a different payload.", "retryable": false } }
```

## Error Codes & Client Recovery

| Code                         | HTTP | Retryable | Client Action                                                                        |
| ---------------------------- | ---- | --------- | ------------------------------------------------------------------------------------ |
| `PULSE_NOT_AUTHORIZED`       | 403  | No        | Re-authenticate / stop retrying.                                                     |
| `PULSE_NOT_HOST`             | 403  | No        | Do not retry; host assignment required.                                              |
| `PULSE_QUIZ_NOT_FOUND`       | 404  | No        | Do not retry.                                                                        |
| `PULSE_INVALID_MESSAGE`      | 400  | No        | Fix payload; do not retry unchanged.                                                 |
| `PULSE_IDEMPOTENCY_CONFLICT` | 409  | No        | Mint a new `idempotencyKey` for a new action.                                        |
| `PULSE_COMMAND_IN_PROGRESS`  | 409  | Yes       | Backoff and retry with the **same** `idempotencyKey` and a **new** `requestId`.      |
| `PULSE_COMMAND_UNCERTAIN`    | 503  | No        | Request a fresh snapshot / reconcile before deciding whether to submit a new action. |
| `PULSE_REALTIME_UNAVAILABLE` | 503  | Yes       | Backoff and retry with the same `idempotencyKey` and a new `requestId`.              |
| `PULSE_SNAPSHOT_REQUIRED`    | 409  | Yes       | Send `pulse.snapshot.request`.                                                       |
| `PULSE_VERSION_CONFLICT`     | 409  | Yes       | Refresh snapshot and re-evaluate before issuing a new command.                       |
| `PULSE_RATE_LIMITED`         | 429  | Yes       | Backoff and retry.                                                                   |

## Gap Detection With Private / Filtered Events

Every quiz uses one shared monotonic `version`. Some versions may only be
visible to another role (for example, version `12` is host-only).

Use `evaluateVersionContinuity({ lastVersion, incomingVersion, prevVisibleVersion })`:

1. **`incomingVersion <= lastVersion`** → duplicate/stale; ignore.
2. **`incomingVersion === lastVersion + 1`** → contiguous; apply update.
3. **`incomingVersion > lastVersion + 1`**:
   - **`prevVisibleVersion === lastVersion`** → all skipped versions
     (`lastVersion + 1 .. incomingVersion - 1`) were private to another role.
     Advance safely to `incomingVersion` without requesting a snapshot and
     without learning restricted event types, counts, or payloads.
   - **`prevVisibleVersion` omitted or `!== lastVersion`** → continuity is
     uncertain (missed update). Send `pulse.snapshot.request` and replace local
     state with the fresh authorized `pulse.snapshot`.

Example: participant is at v11. Host performs a private action at v12. Next
public event arrives at v13:

- With `prevVisibleVersion: 11`: participant catches up cleanly to v13.
- Without `prevVisibleVersion` (or after a missed v12 public event): client
  treats `11 -> 13` as a gap and requests a fresh authorized snapshot.

## Client Sync & Presence (Phase 4.4)

Use `usePulseQuiz(quizId, { getAuth })` from
`@/components/pulse/usePulseQuiz`. It returns `state`, `can(command)`,
`sendCommand(command, payload, idempotencyKey?)` and `retry()`.

- Enable a live control only when `can(command)` is true. It is false unless
  `state.status` is `synchronized`.
- Every attempt opens a new socket, calls `getAuth` again and rejoins. A
  non-retryable refusal clears all quiz state and stops retries.
- An event type without a reducer in `clientStore.ts` triggers a snapshot
  request. Add a case to `reduceEvent` to apply it directly.

Create one presence service per socket server process and pass its hooks:

```ts
const presence = createPulsePresence();
attachPulseSocketServer(httpServer, { ...options, hooks: presence.hooks });
await presence.isOnline(quizId, viewer.actor);
```

Redis stores one sorted set per quiz and user (`pulse:presence:<quizId>:<kind>:<id>`),
with socket IDs as members and expiry times as scores. Entries last 45 s and
are refreshed every 15 s. Presence never changes quiz or presenter state.

To try it locally, run `pnpm tsx scripts/pulse-realtime-dev.ts` beside
`pnpm dev:web` and open `/pulse/realtime-test` (disabled in production).

## Integration Points

- **Phase 4.2 (Authentication & Socket.IO):**
  - [permissions.ts](./permissions.ts): viewer permission table (`PULSE_VIEWER_PERMISSIONS`), server-derived room names (`pulse:quiz:<quizId>`, `:hosts`, `:presenter`, `:participants`, `:presenter-view`), and command permission checks (`canViewerPerformCommand`).
  - [projector.ts](./projector.ts): explicit allowlist snapshot/event projectors (`projectSnapshot`, `projectEvent`, `isEventVisibleToViewer`) excluding private registration fields, other users' emails, anonymous authorship, unrevealed answers, and personal state across viewers.
  - [auth.ts](./auth.ts): verified identity (`createDefaultIdentityResolver`), quiz-bound HMAC guest recovery tokens (`createGuestRecoveryToken`, `verifyGuestRecoveryToken`), and membership resolver (`createProductionMembershipResolver`).
  - [socketServer.ts](./socketServer.ts): singleton Socket.IO attachment (`attachPulseSocketServer`), connection/join/leave/disconnect/command/snapshot handlers, multi-tab access refresh & revocation (`refreshUserAccess`, `revokeUserAccess`), and Phase 4.4 lifecycle hooks (`onConnect`, `onJoin`, `onLeave`, `onDisconnect`, `onAccessRevoked`).
- **Phase 4.3 (Versioned delivery):** use the Socket.IO handle's
  `liveState` service. It uses the 4.2 projectors and publishes in commit
  order. Do not also supply a `broadcast` callback for these mutations.
- **Phase 4.4 (Presence & Connection Lifecycle):** attach to
  `PulseConnectionLifecycleHooks` on `attachPulseSocketServer`.

## Phase 4.3 server integration

Initialize from an authorized, server-side source when opening a live session.
`await server.liveState.initialize(quizId, { status: "lobby" })` creates version
zero only if absent. Pass the existing version as the third argument when
restoring a checkpoint. A missing state never silently creates a new quiz.
The default loader reads Redis. Keep the optional `loadQuizState` override for
fixtures or a loader backed by the same versioned state.

For example, wire these options into 4.1's `createPulseCommandHandler` for a
**test-only** counter with the existing payload schema and authorization:

```ts
execute: (ctx) => server.liveState.commit(ctx, (state) => {
  const delta = ctx.payload.delta;
  const value = (state.counter ?? 0) + delta;
  return {
    patch: { counter: value },
    event: { type: "counter.incremented", audience: "base", payload: { value, delta } },
    result: { value, delta },
  };
}),
reconcile: server.liveState.reconcile,
```

Reducers are synchronous and must have no side effects. Return null to reject
a stale transition. Each successful reducer supplies a shallow patch and one
event for the same change. The Redis hash `pulse:{quizId}:state` stores
`version` and `source` (server-only JSON). Read both via HMGET. All live
writers must use this path. The Lua compare-and-swap verifies the version and
writes a scoped receipt with the default 4.1 retention (one hour). The state
key belongs to the quiz lifecycle and must be removed during session cleanup.
Use distinct quiz IDs for different sessions.

One process owns delivery. The per-quiz queue includes publication. A socket
tracks both the last global version observed and the last version delivered
to its viewer. At join or resync it buffers up to 256 events during the read,
discards those covered by the snapshot, and projects the rest in order.
An overflow, missing version or uncertain commit triggers `snapshot.required`.
Send `pulse.snapshot.request` after joining to recover. Reconnects obtain
a new snapshot. There is no cross-process fan-out or persistent replay log.

Run the integration tests against a local disposable Redis database with
`pnpm exec vitest run pulse-realtime src/lib/pulse/realtime`.

## Phase 5.4 scoring and result delivery

Pass the same live state and frozen host-paced deck lookup to
`createPulseScoring` and `createPulseResults`. The answer service calls
`onResponseChanged` for accepted edits and `scoreFinalResponses` for locked
answers. The latter reconciles missed chart updates and uses the server's
`remainingActiveMs` and `questionDurationMs`. The live participant directory
maps verified actor IDs to participant record IDs for private score delivery.

Scoring version `v1` rounds earned credit once to the nearest hundredth,
with halves rounded up, then subtracts penalties. An incorrect nonempty
exact-match answer incurs one penalty. A partial-credit answer incurs one
penalty per wrong selection. The optional floor applies to the cumulative
score. The Redis sorted set `pulse:{quizId}:leaderboard` stores integer
hundredths. Equal scores share the rank determined by the number of strictly
higher totals. The result provider converts scores to points.

The hash `pulse:{quizId}:aggregates:{slideId}` holds the chart, finalization
marker and the latest contribution per participant. `liveState.readScore`
provides the revision, version and breakdown for checkpointing. A configured
floor also requires `pulse:{quizId}:totals` for unclamped totals. Retain these
keys for retries until the quiz is complete and checkpointed, then remove
them with the quiz's live state.

The existing versioned queue publishes `quiz.aggregates.updated` to hosts.
When enabled, participants receive their own `participant.scored` at that
version. The presenter uses `results.read` for authorized reveals. Only the
committed chart or public ranking reaches the audience. A correction after
reveal clears outdated results until the presenter reveals them again.
