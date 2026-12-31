# Pulse 5.2 Server Timers

Server-side clock for host-paced quizzes. Every participant gets the same
deadline. A late browser countdown or a late timer callback can never extend
the answer window.

- `timerState.ts`: pure transitions over epoch milliseconds (start, slide change,
  pause, resume, closure, expiry, stop), the deadline rule, eligibility checks
  and the client projection.
- `timerService.ts`: commits each transition atomically through 4.3's live
  state, publishes `quiz.timer.updated`, schedules wake-ups, and provides the
  interaction rule for 5.3.
- `scheduler.ts`: in-process wake-ups for the single Socket.IO process.

## Deadline boundary rule

```ts
isBeforeDeadline(receivedAt, deadlineAt); // receivedAt < deadlineAt
```

- The window is **half-open**. An action received at `deadlineAt - 1` is in
  time. An action received **exactly at** `deadlineAt`, or later, is late.
- `receivedAt` is the server's receipt time, recorded before any queueing.
  Client clocks are never used.
- A `null` deadline never expires. That covers an untimed question, an
  overall timer that is switched off, and a clock frozen by a pause.
- Expiry uses the same function: a clock expires once
  `!isBeforeDeadline(now, deadlineAt)`.

This is the same rule as 5.3's `answerWindow.ts`, so submission and expiry
always agree.

## Timer settings

| Setting                                                                                   | Clock                                                                            |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `settings.timer.overallEnabled` with `overallDurationSeconds`                             | Overall clock, started when the quiz goes live. It is kept across slide changes. |
| `settings.timer.perQuestionEnabled`, plus the MCQ's `content.timerSeconds`                | Question clock, restarted on every slide change.                                 |
| An information or Q&A slide, an MCQ with `timerSeconds: null`, or per-question timers off | No question clock.                                                               |

All four combinations are supported: overall only, question only, both, and
untimed.

## State

The state is stored in the live quiz state (`pulse:{quizId}:state`, field
`source.timer`).

```ts
{
  generation, slideId,          // generation increases on every slide start
  overall:  { durationMs, startedAt, deadlineAt, remainingMs, endedAt } | null,
  question: { ...same } | null,
  questionLocked, overallLocked,
  pausedAt, lastPause: { from, to } | null,
  stopped,
}
```

- A running clock has a `deadlineAt`.
- A paused clock has `deadlineAt: null` and a frozen `remainingMs`.
- An ended clock has `endedAt` set and keeps its original deadline, so answers
  accepted earlier are still scored against it.
- Nothing ticks. Redis is written, and `quiz.timer.updated` is broadcast, only
  on transitions.

## Transitions

| Operation           | Called by                                     | Effect                                                                                                                         |
| ------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `start`             | 5.1, when the quiz goes live                  | Starts both clocks. Requires `live`. Calling it again changes nothing.                                                         |
| `changeSlide`       | 5.1, on navigation                            | New generation and question clock. The overall deadline is unchanged. While paused, the new question clock starts paused.      |
| `pause`             | Presenter, checked through `canControl` (5.1) | Freezes both clocks at the same server time. Sets `status: paused`. A repeated pause changes nothing.                          |
| `resume`            | Presenter                                     | Sets each deadline to `now + remainingMs`. Sets `status: live`. A repeated resume changes nothing, so it can't extend a timer. |
| `close`             | 5.1, manual closure                           | Locks the current question. A closure for an older `generation` is ignored.                                                    |
| `complete`          | 5.1, on completion                            | Stops every clock and clears scheduled work.                                                                                   |
| `handleWake`        | Scheduler                                     | Expiry (see below).                                                                                                            |
| `snapshot` / `sync` | 4.4 reconnect, process restart                | Reads the current timers and re-arms wake-ups.                                                                                 |

Every transition first applies any expiry that is already due. For example, a
pause at the deadline locks the question and then freezes the overall clock.
Each committed expiry is reported once through `onExpired`, with the slide and
generation it expired on. 5.3 should connect `onExpired` to `closeResponses`.

## Expiry

- **Question expiry** locks the current question only. The quiz stays `live`,
  and the presenter keeps control of revealing results and navigating.
- **Overall expiry** moves the quiz from `live` to `interaction_locked`.
  Accepted responses are kept, and authorized reveal and completion are still
  allowed.
- Neither expiry completes the quiz.
- If both clocks expire at the same moment, both locks hold. The overall lock
  is never undone.
- A wake-up is only a signal. It is applied only if the slide, generation and
  deadline still match, the quiz is not paused, and the deadline has passed by
  the boundary rule. A callback from before a pause, a navigation or completion
  changes nothing.

## Interaction rule (for 5.3)

`commitInteraction({ quizId, actor, command, slideId, generation, receivedAt, apply })`
checks the conditions below inside the same compare-and-swap commit as the
write. They are checked in this order, which matches 5.3:

| Check                                                                 | Decision                          |
| --------------------------------------------------------------------- | --------------------------------- |
| The quiz is paused, or the attempt was received during the last pause | `paused` (retryable after resume) |
| The quiz is not `live`, or the timers are stopped                     | `closed`                          |
| The slide or generation is different                                  | `slide_changed`                   |
| The question or quiz is locked                                        | `closed`                          |
| `receivedAt` is at or after an active deadline                        | `expired`                         |

`apply(source, timing)` receives `{ effectiveDurationMs, remainingActiveMs }`
at `receivedAt`. Paused time is excluded, so a pause never lowers a time-based
score. 5.4 should store these values with the accepted response.

`answerWindowTiming(timer)` returns the fields of 5.3's answer window:
`generation`, `paused`, `responsesOpen`, the two deadlines and
`questionDurationMs`.

## Clients

`projectSnapshot` includes `state.timer` (from `projectTimer`). It contains,
for each clock:

- `durationMs`;
- `deadlineAt` while running;
- `remainingMs` while paused, or `0` once ended;
- `ended`.

It also includes `paused`, the lock flags, `slideId` and `generation`. Clients
compute their countdown as `deadlineAt - (serverTime + time since the message)`.
`quiz.timer.updated` events carry the same projection and the new status. The
4.4 client store applies them directly. Server-only data such as `lastPause`
and `startedAt` is never sent.
