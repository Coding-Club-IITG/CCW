import type { PulseVerifiedActor } from "@/lib/pulse/realtime/protocol";

/**
 * Shared Phase 4 test actors & quizzes.
 * Quiz A: host H, signed-in participant P1, guest P2.
 * Quiz B: isolated quiz for cross-quiz scoping tests.
 */
export const PULSE_TEST_QUIZ_A = "A";
export const PULSE_TEST_QUIZ_B = "B";

export const PULSE_TEST_ACTORS = {
  H: { kind: "host", id: "H", role: "owner", displayName: "Host H" },
  P1: {
    kind: "participant",
    id: "P1",
    role: "participant",
    displayName: "Participant P1",
  },
  P2: { kind: "guest", id: "P2", role: "guest", displayName: "Guest P2" },
} as const satisfies Record<string, PulseVerifiedActor>;

/* ---------- Valid sample packets ---------- */

export const VALID_PULSE_FIXTURES = {
  join: {
    type: "pulse.join",
    quizId: "A",
    requestId: "r-join-1",
    lastSeenVersion: 10,
  },
  snapshotRequest: {
    type: "pulse.snapshot.request",
    quizId: "A",
    requestId: "r-snap-1",
    lastSeenVersion: 11,
  },
  snapshot: {
    type: "pulse.snapshot",
    version: 10,
    serverTime: "2026-12-22T10:00:00Z",
    quiz: { status: "lobby" },
  },
  quizStateChangedEvent: {
    eventId: "e11",
    quizId: "A",
    version: 11,
    type: "quiz.state.changed",
    serverTime: "2026-12-22T10:00:01Z",
    payload: { status: "live" },
  },
  /** Example gap event: v13 arrives after v11 without prevVisibleVersion -> snapshot required. */
  gapEventV13AfterV11: {
    eventId: "e13",
    quizId: "A",
    version: 13,
    type: "quiz.state.changed",
    serverTime: "2026-12-22T10:00:03Z",
    payload: { status: "paused" },
  },
  /**
   * Example filtered/private event catch-up:
   * v12 was host-only; participant last saw v11 and receives v13 with prevVisibleVersion: 11.
   * No restricted v12 data is included, and the client advances safely without a snapshot.
   */
  filteredCatchUpEventV13: {
    eventId: "e13",
    quizId: "A",
    version: 13,
    prevVisibleVersion: 11,
    type: "quiz.state.changed",
    serverTime: "2026-12-22T10:00:03Z",
    payload: { status: "paused" },
  },
  snapshotRequired: {
    type: "snapshot.required",
    quizId: "A",
    reason: "gap_detected",
    serverTime: "2026-12-22T10:00:04Z",
    currentVersion: 13,
    lastSeenVersion: 11,
  },
  commandEnvelope: {
    requestId: "r1",
    idempotencyKey: "k1",
    payload: { delta: 1 },
  },
  commandR1K1: {
    type: "pulse.command",
    quizId: "A",
    requestId: "r1",
    idempotencyKey: "k1",
    command: "counter.increment",
    payload: { delta: 1 },
  },
  commandRetryR2K1: {
    type: "pulse.command",
    quizId: "A",
    requestId: "r2",
    idempotencyKey: "k1",
    command: "counter.increment",
    payload: { delta: 1 },
  },
  commandConflictR3K1: {
    type: "pulse.command",
    quizId: "A",
    requestId: "r3",
    idempotencyKey: "k1",
    command: "counter.increment",
    payload: { delta: 2 },
  },
  commandNewActionR4K2: {
    type: "pulse.command",
    quizId: "A",
    requestId: "r4",
    idempotencyKey: "k2",
    command: "counter.increment",
    payload: { delta: 1 },
  },
  ackSuccess: {
    type: "pulse.ack",
    ok: true,
    quizId: "A",
    requestId: "r1",
    idempotencyKey: "k1",
    command: "counter.increment",
    version: 1,
    serverTime: "2026-12-22T10:00:01Z",
    replayed: false,
    result: { value: 1, delta: 1 },
  },
  ackFailure: {
    type: "pulse.ack",
    ok: false,
    quizId: "A",
    requestId: "r3",
    idempotencyKey: "k1",
    command: "counter.increment",
    serverTime: "2026-12-22T10:00:02Z",
    replayed: false,
    error: {
      code: "PULSE_IDEMPOTENCY_CONFLICT",
      message: "This idempotencyKey was already used with a different payload.",
      retryable: false,
    },
  },
} as const;

/* ---------- Invalid / malformed / unsupported / incomplete fixtures ---------- */

export const INVALID_PULSE_CLIENT_FIXTURES = [
  { name: "null message", value: null },
  { name: "unsupported message type", value: { type: "pulse.unknown", quizId: "A", requestId: "r1" } },
  {
    name: "command missing idempotencyKey",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      command: "counter.increment",
      payload: { delta: 1 },
    },
  },
  {
    name: "command missing requestId",
    value: {
      type: "pulse.command",
      quizId: "A",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: 1 },
    },
  },
  {
    name: "command missing payload",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "counter.increment",
    },
  },
  {
    name: "command with spoofed userId",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: 1 },
      userId: "H",
    },
  },
  {
    name: "command with spoofed role",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: 1 },
      role: "owner",
    },
  },
  {
    name: "command with invalid requestId characters",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "bad id with spaces",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: 1 },
    },
  },
  {
    name: "command with malformed command name",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "BAD_COMMAND",
      payload: { delta: 1 },
    },
  },
  {
    name: "command with non-finite payload number",
    value: {
      type: "pulse.command",
      quizId: "A",
      requestId: "r1",
      idempotencyKey: "k1",
      command: "counter.increment",
      payload: { delta: Number.POSITIVE_INFINITY },
    },
  },
  {
    name: "join missing quizId",
    value: { type: "pulse.join", requestId: "r1" },
  },
  {
    name: "join with negative lastSeenVersion",
    value: {
      type: "pulse.join",
      quizId: "A",
      requestId: "r1",
      lastSeenVersion: -1,
    },
  },
] as const;

export const INVALID_PULSE_SERVER_FIXTURES = [
  {
    name: "snapshot leaking server-only field",
    value: {
      type: "pulse.snapshot",
      version: 10,
      serverTime: "2026-12-22T10:00:00Z",
      quiz: { status: "lobby", answerKey: "secret" },
    },
  },
  {
    name: "snapshot with invalid status",
    value: {
      type: "pulse.snapshot",
      version: 10,
      serverTime: "2026-12-22T10:00:00Z",
      quiz: { status: "exploded" },
    },
  },
  {
    name: "event missing eventId",
    value: {
      quizId: "A",
      version: 11,
      type: "quiz.state.changed",
      serverTime: "2026-12-22T10:00:01Z",
      payload: { status: "live" },
    },
  },
  {
    name: "event missing serverTime",
    value: {
      eventId: "e11",
      quizId: "A",
      version: 11,
      type: "quiz.state.changed",
      payload: { status: "live" },
    },
  },
  {
    name: "event with non-ISO serverTime",
    value: {
      eventId: "e11",
      quizId: "A",
      version: 11,
      type: "quiz.state.changed",
      serverTime: "not-a-date",
      payload: { status: "live" },
    },
  },
  {
    name: "event with unsupported type",
    value: {
      eventId: "e11",
      quizId: "A",
      version: 11,
      type: "quiz.secret.leaked",
      serverTime: "2026-12-22T10:00:01Z",
      payload: { secret: "x" },
    },
  },
  {
    name: "snapshot.required with unknown reason",
    value: {
      type: "snapshot.required",
      quizId: "A",
      reason: "random_reason",
      serverTime: "2026-12-22T10:00:01Z",
    },
  },
  {
    name: "ack missing requestId",
    value: {
      type: "pulse.ack",
      ok: true,
      serverTime: "2026-12-22T10:00:01Z",
    },
  },
  {
    name: "failure ack with unknown error code",
    value: {
      type: "pulse.ack",
      ok: false,
      requestId: "r1",
      serverTime: "2026-12-22T10:00:01Z",
      error: {
        code: "UNKNOWN_CODE",
        message: "bad",
        retryable: false,
      },
    },
  },
] as const;
