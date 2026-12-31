import { createHash } from "node:crypto";
import { z } from "zod";

import { PULSE_DECK_LIMITS, PULSE_QUIZ_STATUSES } from "@/lib/pulse/constants";

/* ---------- Identifiers & timestamps ---------- */

export const PULSE_CORRELATION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;

export const pulseIdSchema = z
  .string()
  .min(1, "ID is required.")
  .max(128, "ID must be at most 128 characters.")
  .regex(PULSE_CORRELATION_ID_PATTERN, "ID contains invalid characters.");

export const pulseRequestIdSchema = pulseIdSchema;
export const pulseIdempotencyKeySchema = pulseIdSchema;
export const pulseCommandNameSchema = z
  .string()
  .min(1, "Command name is required.")
  .max(64, "Command name must be at most 64 characters.")
  .regex(
    /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)*$/,
    "Command name must be lowercase dot-separated.",
  );

export const pulseEventTypeSchema = z
  .string()
  .min(1, "Event type is required.")
  .max(64, "Event type must be at most 64 characters.")
  .regex(
    /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9_]*)*$/,
    "Event type must be lowercase dot-separated.",
  );

export const pulseVersionSchema = z.number().int().min(0);
export const pulseServerTimeSchema = z.iso.datetime({ offset: true });

/** Quiz statuses allowed in realtime snapshots/events ("lobby" alias kept for Phase 4 fixtures). */
export const PULSE_REALTIME_QUIZ_STATUSES = [
  ...PULSE_QUIZ_STATUSES,
  "lobby",
] as const;
export const pulseRealtimeQuizStatusSchema = z.enum(
  PULSE_REALTIME_QUIZ_STATUSES,
);
export type PulseRealtimeQuizStatus = z.infer<
  typeof pulseRealtimeQuizStatusSchema
>;

/* ---------- Roles & authenticated actor (supplied by 4.2, never by client) ---------- */

export const PULSE_ACTOR_KINDS = ["host", "participant", "guest"] as const;
export type PulseActorKind = (typeof PULSE_ACTOR_KINDS)[number];

export const pulseActorRoleSchema = z.enum([
  "owner",
  "cohost",
  "admin",
  "participant",
  "guest",
]);
export type PulseActorRole = z.infer<typeof pulseActorRoleSchema>;

/** Verified actor attached server-side by Phase 4.2 authentication middleware. */
export type PulseVerifiedActor = {
  kind: PulseActorKind;
  id: string;
  role: PulseActorRole;
  displayName?: string;
};

/* ---------- Stable realtime error codes & recovery policy ---------- */

export const PULSE_REALTIME_ERROR_CODES = [
  "PULSE_NOT_AUTHORIZED",
  "PULSE_NOT_HOST",
  "PULSE_QUIZ_NOT_FOUND",
  "PULSE_INVALID_MESSAGE",
  "PULSE_IDEMPOTENCY_CONFLICT",
  "PULSE_COMMAND_IN_PROGRESS",
  "PULSE_COMMAND_UNCERTAIN",
  "PULSE_REALTIME_UNAVAILABLE",
  "PULSE_SNAPSHOT_REQUIRED",
  "PULSE_VERSION_CONFLICT",
  "PULSE_PRESENTER_OCCUPIED",
  "PULSE_RATE_LIMITED",
  // Answer submission (Phase 5.3); codes from the design doc's error list.
  "PULSE_QUIZ_PAUSED",
  "PULSE_DEADLINE_EXPIRED",
  "PULSE_SLIDE_CHANGED",
  "PULSE_ALREADY_SUBMITTED",
] as const;
export type PulseRealtimeErrorCode =
  (typeof PULSE_REALTIME_ERROR_CODES)[number];

export type PulseClientRecoveryAction =
  | "reauthenticate"
  | "fix_and_do_not_retry"
  | "new_idempotency_key"
  | "retry_same_key"
  | "refresh_snapshot_before_retry"
  | "request_snapshot"
  | "backoff_and_retry";

export type PulseRealtimeErrorSpec = {
  code: PulseRealtimeErrorCode;
  status: number;
  retryable: boolean;
  recovery: PulseClientRecoveryAction;
  description: string;
};

export const PULSE_REALTIME_ERROR_SPECS: Readonly<
  Record<PulseRealtimeErrorCode, PulseRealtimeErrorSpec>
> = {
  PULSE_NOT_AUTHORIZED: {
    code: "PULSE_NOT_AUTHORIZED",
    status: 403,
    retryable: false,
    recovery: "reauthenticate",
    description:
      "Caller is not authenticated or lost permission for this quiz or operation.",
  },
  PULSE_NOT_HOST: {
    code: "PULSE_NOT_HOST",
    status: 403,
    retryable: false,
    recovery: "fix_and_do_not_retry",
    description: "Operation requires an authorized host assignment.",
  },
  PULSE_QUIZ_NOT_FOUND: {
    code: "PULSE_QUIZ_NOT_FOUND",
    status: 404,
    retryable: false,
    recovery: "fix_and_do_not_retry",
    description: "Target quiz does not exist.",
  },
  PULSE_INVALID_MESSAGE: {
    code: "PULSE_INVALID_MESSAGE",
    status: 400,
    retryable: false,
    recovery: "fix_and_do_not_retry",
    description:
      "Message failed runtime schema validation (malformed, incomplete, unsupported, or forbidden fields).",
  },
  PULSE_IDEMPOTENCY_CONFLICT: {
    code: "PULSE_IDEMPOTENCY_CONFLICT",
    status: 409,
    retryable: false,
    recovery: "new_idempotency_key",
    description:
      "The idempotencyKey was already used for the same scope with a different payload.",
  },
  PULSE_COMMAND_IN_PROGRESS: {
    code: "PULSE_COMMAND_IN_PROGRESS",
    status: 409,
    retryable: true,
    recovery: "retry_same_key",
    description:
      "An earlier attempt with the same idempotencyKey is still executing.",
  },
  PULSE_COMMAND_UNCERTAIN: {
    code: "PULSE_COMMAND_UNCERTAIN",
    status: 503,
    retryable: false,
    recovery: "refresh_snapshot_before_retry",
    description:
      "Execution timed out or failed after starting; commit status is unknown. Do not blindly reapply.",
  },
  PULSE_REALTIME_UNAVAILABLE: {
    code: "PULSE_REALTIME_UNAVAILABLE",
    status: 503,
    retryable: true,
    recovery: "backoff_and_retry",
    description:
      "Redis coordination or realtime transport is temporarily unavailable.",
  },
  PULSE_SNAPSHOT_REQUIRED: {
    code: "PULSE_SNAPSHOT_REQUIRED",
    status: 409,
    retryable: true,
    recovery: "request_snapshot",
    description:
      "Client version continuity is lost or uncertain; fetch a fresh authorized pulse.snapshot.",
  },
  PULSE_VERSION_CONFLICT: {
    code: "PULSE_VERSION_CONFLICT",
    status: 409,
    retryable: true,
    recovery: "refresh_snapshot_before_retry",
    description:
      "Command precondition version did not match current quiz version.",
  },
  PULSE_PRESENTER_OCCUPIED: {
    code: "PULSE_PRESENTER_OCCUPIED",
    status: 409,
    retryable: false,
    recovery: "request_snapshot",
    description: "Another host holds the presenter claim.",
  },
  PULSE_RATE_LIMITED: {
    code: "PULSE_RATE_LIMITED",
    status: 429,
    retryable: true,
    recovery: "backoff_and_retry",
    description: "Too many messages sent in a short window.",
  },
  PULSE_QUIZ_PAUSED: {
    code: "PULSE_QUIZ_PAUSED",
    status: 409,
    retryable: true,
    recovery: "retry_same_key",
    description:
      "The quiz is paused. Retry the same action with the same idempotencyKey once it resumes.",
  },
  PULSE_DEADLINE_EXPIRED: {
    code: "PULSE_DEADLINE_EXPIRED",
    status: 409,
    retryable: false,
    recovery: "fix_and_do_not_retry",
    description:
      "The answer window has ended or responses for this question are closed.",
  },
  PULSE_SLIDE_CHANGED: {
    code: "PULSE_SLIDE_CHANGED",
    status: 409,
    retryable: false,
    recovery: "request_snapshot",
    description:
      "The submission targets a question that is no longer the active one.",
  },
  PULSE_ALREADY_SUBMITTED: {
    code: "PULSE_ALREADY_SUBMITTED",
    status: 409,
    retryable: false,
    recovery: "fix_and_do_not_retry",
    description:
      "A response for this question is already locked and cannot be changed.",
  },
};

export const pulseRealtimeErrorSchema = z.strictObject({
  code: z.enum(PULSE_REALTIME_ERROR_CODES),
  message: z.string().min(1).max(300),
  retryable: z.boolean(),
  fields: z.record(z.string(), z.array(z.string())).optional(),
  currentPresenterId: pulseIdSchema.optional(),
});
export type PulseRealtimeError = z.infer<typeof pulseRealtimeErrorSchema>;

export function makePulseRealtimeError(
  code: PulseRealtimeErrorCode,
  message: string,
  options: {
    retryable?: boolean;
    fields?: Record<string, string[]>;
    currentPresenterId?: string;
  } = {},
): PulseRealtimeError {
  return {
    code,
    message,
    retryable: options.retryable ?? PULSE_REALTIME_ERROR_SPECS[code].retryable,
    ...(options.fields ? { fields: options.fields } : {}),
    ...(options.currentPresenterId
      ? { currentPresenterId: options.currentPresenterId }
      : {}),
  };
}

/* ---------- JSON payload guard (keeps server-only objects & non-JSON out) ---------- */

export const pulseJsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().refine(Number.isFinite, "Numbers must be finite."),
    z.boolean(),
    z.null(),
    z.array(pulseJsonValueSchema),
    z.record(z.string(), pulseJsonValueSchema),
  ]),
);

export const pulsePayloadObjectSchema = z.record(
  z.string(),
  pulseJsonValueSchema,
);

/* ---------- Message directions ---------- */

export const PULSE_MESSAGE_DIRECTIONS = {
  "pulse.join": "client->server",
  "pulse.snapshot.request": "client->server",
  "pulse.command": "client->server",
  "pulse.ack": "server->client",
  "pulse.snapshot": "server->client",
  "snapshot.required": "server->client",
  "quiz.state.changed": "server->client",
  "quiz.aggregates.updated": "server->client",
  "quiz.results.updated": "server->client",
  "participant.scored": "server->client",
  "counter.incremented": "server->client",
} as const;

export type PulseMessageType = keyof typeof PULSE_MESSAGE_DIRECTIONS;
export type PulseMessageDirection =
  (typeof PULSE_MESSAGE_DIRECTIONS)[PulseMessageType];

/* ---------- Client -> Server messages ---------- */

export const pulseJoinMessageSchema = z.strictObject({
  type: z.literal("pulse.join"),
  quizId: pulseIdSchema,
  requestId: pulseRequestIdSchema,
  /** Last quiz version the client applied (omit when joining fresh). */
  lastSeenVersion: pulseVersionSchema.optional(),
  /** Request shared-screen presenter view (honored only for authorized hosts). */
  presenterView: z.boolean().optional(),
});
export type PulseJoinMessage = z.infer<typeof pulseJoinMessageSchema>;

export const pulseSnapshotRequestSchema = z.strictObject({
  type: z.literal("pulse.snapshot.request"),
  quizId: pulseIdSchema,
  requestId: pulseRequestIdSchema,
  /** Optional version the client currently holds, used for diagnostics/logging. */
  lastSeenVersion: pulseVersionSchema.optional(),
});
export type PulseSnapshotRequest = z.infer<typeof pulseSnapshotRequestSchema>;

/**
 * Shared command envelope (excluding `type` / `quizId` / `command`), matching
 * the `{ requestId, idempotencyKey, payload }` wire shape used by command handlers.
 */
export const pulseCommandEnvelopeSchema = z.strictObject({
  requestId: pulseRequestIdSchema,
  idempotencyKey: pulseIdempotencyKeySchema,
  payload: pulsePayloadObjectSchema,
});
export type PulseCommandEnvelope = z.infer<typeof pulseCommandEnvelopeSchema>;

/** Full client -> server command message. Never accepts caller-supplied userId/actorId/role. */
export const pulseCommandMessageSchema = z.strictObject({
  type: z.literal("pulse.command"),
  quizId: pulseIdSchema,
  requestId: pulseRequestIdSchema,
  idempotencyKey: pulseIdempotencyKeySchema,
  command: pulseCommandNameSchema,
  payload: pulsePayloadObjectSchema,
  /** Optional optimistic-concurrency precondition version. */
  expectedVersion: pulseVersionSchema.optional(),
});
export type PulseCommandMessage = z.infer<typeof pulseCommandMessageSchema>;

export const pulseClientMessageSchema = z.discriminatedUnion("type", [
  pulseJoinMessageSchema,
  pulseSnapshotRequestSchema,
  pulseCommandMessageSchema,
]);
export type PulseClientMessage = z.infer<typeof pulseClientMessageSchema>;

/* ---------- Server -> Client: Snapshots & snapshot.required ---------- */

export const pulseSnapshotQuizSchema = z.strictObject({
  status: pulseRealtimeQuizStatusSchema,
});

/**
 * Role-filtered state snapshot. Intentionally omits server-only state such as
 * answer keys, editor lock tokens, internal emails, and raw registration answers.
 */
export const pulseSnapshotSchema = z.strictObject({
  type: z.literal("pulse.snapshot"),
  version: pulseVersionSchema,
  serverTime: pulseServerTimeSchema,
  quizId: pulseIdSchema.optional(),
  requestId: pulseRequestIdSchema.optional(),
  quiz: pulseSnapshotQuizSchema,
  /** Optional role-scoped view state (e.g. test-only counter value). */
  state: pulsePayloadObjectSchema.optional(),
});
export type PulseSnapshot = z.infer<typeof pulseSnapshotSchema>;

export const PULSE_SNAPSHOT_REQUIRED_REASONS = [
  "gap_detected",
  "continuity_uncertain",
  "retention_expired",
  "reconnected",
  "role_changed",
] as const;
export type PulseSnapshotRequiredReason =
  (typeof PULSE_SNAPSHOT_REQUIRED_REASONS)[number];

export const pulseSnapshotRequiredSchema = z.strictObject({
  type: z.literal("snapshot.required"),
  quizId: pulseIdSchema,
  reason: z.enum(PULSE_SNAPSHOT_REQUIRED_REASONS),
  serverTime: pulseServerTimeSchema,
  currentVersion: pulseVersionSchema.optional(),
  lastSeenVersion: pulseVersionSchema.optional(),
  requestId: pulseRequestIdSchema.optional(),
});
export type PulseSnapshotRequired = z.infer<typeof pulseSnapshotRequiredSchema>;

/* ---------- Server -> Client: Incremental events ---------- */

/** Base fields required on every incremental update event. */
const incrementalEventBase = {
  eventId: pulseIdSchema,
  quizId: pulseIdSchema,
  version: pulseVersionSchema,
  serverTime: pulseServerTimeSchema,
  /**
   * Optional previous quiz version visible to this recipient's role.
   * When `prevVisibleVersion === client.lastVersion`, any skipped quiz versions
   * (`lastVersion + 1 .. version - 1`) were restricted to another role and the
   * client may advance safely without requesting a snapshot.
   */
  prevVisibleVersion: pulseVersionSchema.optional(),
};

export const pulseQuizStateChangedEventSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("quiz.state.changed"),
  payload: z.strictObject({
    status: pulseRealtimeQuizStatusSchema,
  }),
});
export type PulseQuizStateChangedEvent = z.infer<
  typeof pulseQuizStateChangedEventSchema
>;

/** Pulse 5.2: a timer transition (start, slide change, pause, resume, expiry, stop). */
export const pulseTimerUpdatedEventSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("quiz.timer.updated"),
  payload: z.strictObject({
    status: pulseRealtimeQuizStatusSchema,
    /** `projectTimer` output: deadlines and remaining times, never server-only state. */
    timer: pulsePayloadObjectSchema.nullable(),
  }),
});
export type PulseTimerUpdatedEvent = z.infer<
  typeof pulseTimerUpdatedEventSchema
>;

/** Test-only counter event used to verify idempotency and single-broadcast semantics. */
export const pulseCounterIncrementedEventSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("counter.incremented"),
  payload: z.strictObject({
    delta: z.number().int().min(1).max(1_000_000),
    value: z.number().int(),
  }),
});
export type PulseCounterIncrementedEvent = z.infer<
  typeof pulseCounterIncrementedEventSchema
>;

const pulsePresenterChangedSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("presenter.changed"),
  payload: z.strictObject({ activePresenterId: pulseIdSchema.nullable() }),
});

const count = z
  .number()
  .int()
  .nonnegative()
  .max(PULSE_DECK_LIMITS.maxParticipants);
const optionCounts = z.record(z.string().regex(/^\d+$/), count);
export const pulsePresenterResultSchema = z.strictObject({
  optionCounts: optionCounts.optional(),
  rankings: z
    .array(
      z.strictObject({
        rank: z.number().int().positive(),
        displayName: z.string().min(1),
        score: z.number(),
      }),
    )
    .max(PULSE_DECK_LIMITS.maxParticipants)
    .optional(),
});
export type PulsePresenterResults = z.infer<typeof pulsePresenterResultSchema>;

const pulsePresenterTransitionSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("quiz.presenter_transition"),
  payload: z.strictObject({
    status: pulseRealtimeQuizStatusSchema,
    activeSlideId: z.string().nullable().optional(),
    slide: z
      .strictObject({ type: z.literal("info"), markdown: z.string() })
      .nullable()
      .optional(),
    question: z
      .strictObject({
        slideId: z.string(),
        prompt: z.string(),
        options: z.array(z.string()),
        correctOptions: z.array(z.number().int()).optional(),
        answerRevealed: z.boolean(),
        multipleAnswers: z.boolean().optional(),
      })
      .nullable()
      .optional(),
    results: pulsePresenterResultSchema.nullable().optional(),
  }),
});

export const pulseResultsUpdatedEventSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("quiz.results.updated"),
  payload: z.strictObject({
    slideId: pulseIdSchema.nullable(),
    results: pulsePresenterResultSchema.nullable(),
  }),
});

export const pulseAggregatesUpdatedEventSchema = z.strictObject({
  ...incrementalEventBase,
  type: z.literal("quiz.aggregates.updated"),
  payload: z.strictObject({
    results: z.null().optional(),
    slideId: pulseIdSchema.optional(),
    participantCount: count,
    optionCounts: optionCounts.optional(),
    correctCount: count.optional(),
    incorrectCount: count.optional(),
  }),
});

export const pulseIncrementalEventSchema = z.discriminatedUnion("type", [
  pulseTimerUpdatedEventSchema,
  z.strictObject({
    ...incrementalEventBase,
    type: z.literal("participant.scored"),
    payload: z.strictObject({
      score: z.number(),
      results: z.null().optional(),
    }),
  }),
  pulseResultsUpdatedEventSchema,
  pulseAggregatesUpdatedEventSchema,
  pulseQuizStateChangedEventSchema,
  pulseCounterIncrementedEventSchema,
  pulsePresenterChangedSchema,
  pulsePresenterTransitionSchema,
]);
export type PulseIncrementalEvent = z.infer<typeof pulseIncrementalEventSchema>;

/** Generic envelope schema for validating custom future event payloads. */
export const pulseEventEnvelopeSchema = z.strictObject({
  ...incrementalEventBase,
  type: pulseEventTypeSchema,
  payload: pulsePayloadObjectSchema,
});
export type PulseEventEnvelope = z.infer<typeof pulseEventEnvelopeSchema>;

/* ---------- Server -> Client: Command acknowledgement ---------- */

export const pulseAckSuccessSchema = z.strictObject({
  type: z.literal("pulse.ack"),
  ok: z.literal(true),
  quizId: pulseIdSchema.optional(),
  requestId: pulseRequestIdSchema,
  idempotencyKey: pulseIdempotencyKeySchema.optional(),
  command: pulseCommandNameSchema.optional(),
  version: pulseVersionSchema.optional(),
  serverTime: pulseServerTimeSchema,
  replayed: z.boolean().default(false),
  result: pulsePayloadObjectSchema.optional(),
});
export type PulseAckSuccess = z.infer<typeof pulseAckSuccessSchema>;

export const pulseAckFailureSchema = z.strictObject({
  type: z.literal("pulse.ack"),
  ok: z.literal(false),
  quizId: pulseIdSchema.optional(),
  requestId: pulseRequestIdSchema,
  idempotencyKey: pulseIdempotencyKeySchema.optional(),
  command: pulseCommandNameSchema.optional(),
  serverTime: pulseServerTimeSchema,
  replayed: z.boolean().default(false),
  error: pulseRealtimeErrorSchema,
});
export type PulseAckFailure = z.infer<typeof pulseAckFailureSchema>;

export const pulseAckSchema = z.discriminatedUnion("ok", [
  pulseAckSuccessSchema,
  pulseAckFailureSchema,
]);
export type PulseAck = z.infer<typeof pulseAckSchema>;

export const pulseServerMessageSchema = z.union([
  pulseAckSchema,
  pulseSnapshotSchema,
  pulseSnapshotRequiredSchema,
  pulseIncrementalEventSchema,
]);
export type PulseServerMessage = z.infer<typeof pulseServerMessageSchema>;

/* ---------- Canonical payload hashing (key-order independent) ---------- */

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) sorted[key] = canonicalize(entry);
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function hashCommandPayload(
  command: string,
  payload: unknown,
  expectedVersion?: number,
): string {
  return createHash("sha256")
    .update(canonicalJson({ command, payload, expectedVersion }))
    .digest("hex");
}

/* ---------- Client correlation helpers ---------- */

export function newRequestId(): string {
  return globalThis.crypto.randomUUID();
}

export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Builds a command attempt. Pass the existing `idempotencyKey` when retrying
 * the same logical action; omit it for a deliberate new action (even with the
 * same payload). Every attempt always receives a fresh `requestId`.
 */
export function createCommandMessage<
  TPayload extends Record<string, unknown>,
>(input: {
  quizId: string;
  command: string;
  payload: TPayload;
  idempotencyKey?: string;
  requestId?: string;
  expectedVersion?: number;
}): PulseCommandMessage {
  return pulseCommandMessageSchema.parse({
    type: "pulse.command",
    quizId: input.quizId,
    command: input.command,
    payload: input.payload,
    idempotencyKey: input.idempotencyKey ?? newIdempotencyKey(),
    requestId: input.requestId ?? newRequestId(),
    ...(input.expectedVersion !== undefined
      ? { expectedVersion: input.expectedVersion }
      : {}),
  });
}

/* ---------- Version continuity & private-event gap detection ---------- */

export type VersionContinuityResult =
  | { action: "apply"; nextVersion: number; privateGapSkipped: boolean }
  | { action: "ignore"; reason: "duplicate_or_stale" }
  | {
      action: "snapshot_required";
      reason: "gap_detected";
      lastVersion: number;
      incomingVersion: number;
    };

/**
 * Decides how a client should handle an incoming incremental event version.
 *
 * - `incomingVersion <= lastVersion`: duplicate or stale -> ignore.
 * - `incomingVersion === lastVersion + 1`: contiguous -> apply.
 * - `incomingVersion > lastVersion + 1`:
 *   - If the server explicitly supplies `prevVisibleVersion === lastVersion`,
 *     every intervening version was restricted to another role -> apply safely
 *     without revealing restricted events or forcing a snapshot.
 *   - Otherwise continuity is uncertain -> request a fresh authorized snapshot.
 */
export function evaluateVersionContinuity(input: {
  lastVersion: number;
  incomingVersion: number;
  prevVisibleVersion?: number;
}): VersionContinuityResult {
  const { lastVersion, incomingVersion, prevVisibleVersion } = input;
  if (incomingVersion <= lastVersion) {
    return { action: "ignore", reason: "duplicate_or_stale" };
  }
  if (incomingVersion === lastVersion + 1) {
    return {
      action: "apply",
      nextVersion: incomingVersion,
      privateGapSkipped: false,
    };
  }
  if (prevVisibleVersion !== undefined && prevVisibleVersion === lastVersion) {
    return {
      action: "apply",
      nextVersion: incomingVersion,
      privateGapSkipped: true,
    };
  }
  return {
    action: "snapshot_required",
    reason: "gap_detected",
    lastVersion,
    incomingVersion,
  };
}

/* ---------- Strict parse helper returning PULSE_INVALID_MESSAGE ---------- */

export function parsePulseMessage<T>(
  schema: z.ZodType<T>,
  input: unknown,
): { ok: true; data: T } | { ok: false; error: PulseRealtimeError } {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  const fields: Record<string, string[]> = {};
  for (const issue of parsed.error.issues) {
    const key = issue.path.length ? issue.path.join(".") : "_message";
    (fields[key] ??= []).push(issue.message);
  }
  return {
    ok: false,
    error: makePulseRealtimeError(
      "PULSE_INVALID_MESSAGE",
      "The message is invalid or unsupported.",
      { fields },
    ),
  };
}
