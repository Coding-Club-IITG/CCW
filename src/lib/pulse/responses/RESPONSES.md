# Pulse Phase 5.3 Answer Submission Reference

Host-paced MCQ answers: submission, editing, locking and the hand-off to
scoring. Code lives in `src/lib/pulse/responses/`; the entry point is
`createPulseAnswerService()` in `answerService.ts`.

## Flow

1. The socket server (4.2) records `receivedAt` as soon as a `pulse.command`
   arrives, before membership checks or queueing, and passes it to
   `handleCommand(raw, viewer, { receivedAt })`.
2. `handleSubmit` applies a per-participant, per-quiz rate limit, then runs the
   4.1 command wrapper: strict envelope and payload validation, fresh
   authorization on every attempt (replays included), idempotency.
3. Authorization accepts only `participant` actors whose `PulseParticipant`
   record is registered, not removed and not blocked. Hosts and guests are
   rejected. The participant ID comes from that record, never from the client.
4. The handler reads the live state for precise errors (wrong slide, closed,
   invalid selection), then writes with one Redis Lua script that checks the
   answer window again in the same atomic step as the write.

## Command

```json
{
  "type": "pulse.command",
  "quizId": "<quizId>",
  "requestId": "r1",
  "idempotencyKey": "k1",
  "command": "participant.submit",
  "payload": { "slideId": "q1", "selectedOptions": [2], "baseRevision": 0 }
}
```

- `selectedOptions` are option indexes. Single-choice questions take exactly
  one; multi-select takes one or more. Repeats and unknown indexes are rejected.
- `baseRevision` is 0 for the first answer, and for an edit the revision of the
  last answer the server accepted. It stops a delayed edit from overwriting a
  newer one.
- The payload is strict: participant IDs, timestamps, scores and revisions sent
  by the client are rejected.
- Retry after a lost reply: same `idempotencyKey`, same payload, new
  `requestId`. A deliberate edit: new `idempotencyKey`. A selection that was
  never sent is never submitted for the participant.

## Answer window and the deadline rule

The window is stored in the live state (`pulse:{quizId}:state`, field
`source.answerWindow`, see `answerWindow.ts`). 5.1 creates it with
`buildPulseAnswerWindow()` when a question becomes active; 5.2 updates `paused`
and the deadlines. Checks run in this order, in both `evaluateAnswerWindow()`
and the Lua script:

| Check                                                        | Error                           |
| ------------------------------------------------------------ | ------------------------------- |
| Quiz or window paused                                        | `PULSE_QUIZ_PAUSED` (retryable) |
| Quiz not `live`                                              | `PULSE_DEADLINE_EXPIRED`        |
| Different active slide, missing window or newer generation   | `PULSE_SLIDE_CHANGED`           |
| Slide closed, or `responsesOpen` false                       | `PULSE_DEADLINE_EXPIRED`        |
| `receivedAt >= questionDeadlineAt` or `>= overallDeadlineAt` | `PULSE_DEADLINE_EXPIRED`        |

**Boundary rule** (`isBeforeDeadline`): an answer is in time only when
`receivedAt < deadlineAt`. Exactly at the deadline is late. 5.2's expiry must
use the same function.

## Edit policy

| Situation                                | Result                                   |
| ---------------------------------------- | ---------------------------------------- |
| Editing off, first answer                | Accepted and locked (`locked: true`)     |
| Editing off, any later answer            | `PULSE_ALREADY_SUBMITTED`                |
| Editing on, `baseRevision` matches       | Accepted as the next revision            |
| Editing on, `baseRevision` is old        | `PULSE_VERSION_CONFLICT` (not retryable) |
| Same `idempotencyKey`, different payload | `PULSE_IDEMPOTENCY_CONFLICT`             |

The edit setting comes from `answerWindow.allowAnswerEditing`. The quiz
settings have no answer-editing field yet, so 5.1 should pass `false` until one
is added.

## Acknowledgements (private to the participant)

Accepted:

```json
{
  "type": "pulse.ack",
  "ok": true,
  "quizId": "<quizId>",
  "requestId": "r1",
  "idempotencyKey": "k1",
  "command": "participant.submit",
  "serverTime": "2026-12-22T10:00:05.012Z",
  "replayed": false,
  "result": {
    "status": "accepted",
    "slideId": "q1",
    "revision": 1,
    "selectedOptions": [2],
    "locked": false,
    "editable": true,
    "receivedAt": "2026-12-22T10:00:05.000Z"
  }
}
```

Retry of the same action: the same `result`, the new `requestId`,
`"replayed": true`. This is returned after re-checking authorization, even if
the slide has closed since; the answer is not written again. A replay can carry
an older revision than the participant's latest edit; clients keep the highest
revision they have seen.

Rejected:

```json
{
  "type": "pulse.ack",
  "ok": false,
  "quizId": "<quizId>",
  "requestId": "r2",
  "idempotencyKey": "k2",
  "command": "participant.submit",
  "serverTime": "2026-12-22T10:00:21.000Z",
  "replayed": false,
  "error": {
    "code": "PULSE_DEADLINE_EXPIRED",
    "message": "The answer window for this question has ended.",
    "retryable": false
  }
}
```

Locked: after responses close, `getParticipantResponse()` returns the stored
answer with `"locked": true`, for reconnects and the participant view (5.5).

## Redis keys

All keys share the quiz hash tag, so one script can touch them together.

| Key                                        | Contents                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `pulse:{quizId}:state`                     | 4.3 live state; `source.answerWindow`                                                                                |
| `pulse:{quizId}:responses:<slideId>`       | Hash: participant ID → current answer (selection, revision, server timing, lock flag, idempotency key, payload hash) |
| `pulse:{quizId}:responses:<slideId>:close` | Close record: `status` (`locked` → `scoring` → `finalized`), reason, close time, respondent count                    |
| `pulse:{quizId}:ratelimit:submit:<hash>`   | Per-participant attempt counter (20 per 10 s by default)                                                             |

The response hashes and close records have no TTL. Removing them belongs to
quiz completion cleanup (5.1).

## Closing responses

`closeResponses({ quizId, slideId, generation, reason })` is the one close
operation for presenter closure, timer expiry, slide transitions and quiz
completion:

1. A Lua script writes the close record unless one exists. From then on every
   submission for that slide is rejected, so the stored answers are final. A
   callback whose `generation` is older than the active window's is ignored
   (`status: "stale"`).
2. The final answers are saved to MongoDB (`PulseResponse`, unique on quiz,
   slide and participant) with absolute `$set` upserts.
3. One caller claims the hand-off and passes the answers to the scorer (5.4)
   with `handoffId = quizId:slideId:generation`, then the slide is marked
   `finalized` with its respondent count.

Repeated and concurrent calls return the stored result and never score or count
twice. If MongoDB or scoring fails, the call returns `status: "failed"`, the
slide stays locked, and the next call resumes. If the process stops after
scoring but before the hand-off is recorded, a later call scores again with the
same `handoffId` and answers, so 5.4 must skip revisions it has already applied.

## Persistence and failures

Live answers are stored in Redis; the write is the persistence an
acknowledgement depends on. MongoDB is written when responses close, as the
design doc's checkpoint path describes.

| Failure                                     | Result                                                                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Redis unavailable before the write          | `PULSE_REALTIME_UNAVAILABLE` (retryable, same key)                                                                                                                                                                  |
| Write reply lost (may have committed)       | The wrapper reconciles: if the stored entry carries this request's key and payload hash, the original outcome is returned; otherwise `PULSE_COMMAND_UNCERTAIN` and the client refreshes before sending a new action |
| MongoDB unavailable during authorization    | `PULSE_REALTIME_UNAVAILABLE`; nothing written                                                                                                                                                                       |
| MongoDB or scoring unavailable during close | Close returns `failed`; answers stay locked; retry finishes                                                                                                                                                         |

A success acknowledgement is only sent after the Redis write succeeded.

## Aggregates

`onResponseChanged` receives each accepted change (`previous` → `next`) for live
aggregates, separately from scoring. It is not called for replays. If it fails
or the process stops before it runs, aggregates can be rebuilt from the final
answers handed over at close.

## Integration still needed

- **4.2 / 5.1:** route `participant.submit` to `answerService.handleSubmit`
  through `handleCommand`, and create the answer window when a question starts.
- **5.2:** update `paused` and the deadlines in the window; call
  `closeResponses` on expiry with the window's generation.
- **5.4:** provide the scorer and the aggregate hook.
- **5.5:** show accepted, rejected and locked states from the acknowledgements
  and `getParticipantResponse()`.
