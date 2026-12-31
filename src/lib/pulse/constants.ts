export const PULSE_QUIZ_STATUSES = [
  "draft",
  "scheduled",
  "lobby_open",
  "live",
  "paused",
  "interaction_locked",
  "completed",
  "cancelled",
  "archived",
] as const;
export type PulseQuizStatus = (typeof PULSE_QUIZ_STATUSES)[number];
export const PULSE_QUIZ_DEFAULT_STATUS: PulseQuizStatus = "draft";

export const PULSE_HOST_ROLES = ["owner", "cohost"] as const;
export type PulseHostRole = (typeof PULSE_HOST_ROLES)[number];

export const PULSE_DELIVERY_MODES = [
  "host-paced",
  "participant-paced",
] as const;
export const PULSE_NAVIGATION_MODES = ["sequential", "free"] as const;
export const PULSE_SLIDE_TYPES = ["info", "mcq", "qa"] as const;
export type PulseSlideType = (typeof PULSE_SLIDE_TYPES)[number];
export const PULSE_DISPLAY_MODES = [
  "full-prompt",
  "answer-controller",
] as const;

/**
 * Scoring modes, chosen once per quiz in `settings.scoring.mode`:
 * - `full`: a correct answer earns 100% of the question's points.
 * - `time_based`: a correct answer earns 100% when given instantly, dropping linearly
 *   to the configured minimum at the deadline. Host-paced quizzes only, and every scored
 *   question then needs its own timer.
 * Penalties and partial credit are opt-in. Polls and unanswered questions earn zero.
 */
export const PULSE_SCORING_MODES = ["full", "time_based"] as const;
export type PulseScoringMode = (typeof PULSE_SCORING_MODES)[number];
export const PULSE_DEFAULT_SCORING_MODE: PulseScoringMode = "full";
/** Share of a question's points still earned at the deadline in `time_based` mode. */
export const PULSE_TIME_BASED_MIN_PERCENT = 50;

/** Deck and gameplay configuration freeze permanently once the lobby opens. */
export const PULSE_EDITABLE_STATUSES = ["draft", "scheduled"] as const;
export function isPulseQuizEditable(status: PulseQuizStatus): boolean {
  return (PULSE_EDITABLE_STATUSES as readonly string[]).includes(status);
}

/**
 * Allowed lifecycle transitions (design doc §7.9, L1–L12). Nothing leads back to
 * `draft` or `scheduled`, so once the lobby opens the deck and gameplay configuration
 * can never become editable again. Every other status change is rejected.
 */
export const PULSE_STATUS_TRANSITIONS: Readonly<
  Record<PulseQuizStatus, readonly PulseQuizStatus[]>
> = {
  draft: ["scheduled", "cancelled"],
  scheduled: ["lobby_open", "cancelled"],
  lobby_open: ["live"],
  live: ["paused", "interaction_locked"],
  paused: ["live"],
  interaction_locked: ["completed"],
  completed: ["archived"],
  cancelled: ["archived"],
  archived: [],
};
export function canTransitionPulseQuiz(
  from: PulseQuizStatus,
  to: PulseQuizStatus,
): boolean {
  return PULSE_STATUS_TRANSITIONS[from].includes(to);
}
/** Statuses a quiz may be in immediately before moving to `to`. */
export function pulseStatusPredecessors(
  to: PulseQuizStatus,
): PulseQuizStatus[] {
  return PULSE_QUIZ_STATUSES.filter((from) => canTransitionPulseQuiz(from, to));
}

/** Stored paths frozen once the lobby opens: the deck and the gameplay configuration. */
export const PULSE_LOCKED_CONFIG_PATHS = [
  "slides",
  "delivery",
  "registration",
  "settings",
  "deckVersion",
] as const;

// Deck rules. maxParticipants is the design docs' "up to 500 participants"; a choice
// question needs at least two options; the 5-second question timer floor was specified
// by the maintainer. The docs define no other size limits.
export const PULSE_DECK_LIMITS = {
  minOptions: 2,
  minQuestionSeconds: 5,
  maxParticipants: 500,
  // Maintainer: the maximum score for one question is 100.
  maxQuestionPoints: 100,
  // Sanity ceilings so a typo can't create an effectively endless timer.
  maxQuestionSeconds: 3600,
  maxOverallSeconds: 86_400,
} as const;
// The design docs' example MCQ is worth 100 points.
export const PULSE_DEFAULT_MCQ_POINTS = 100;

export const PULSE_DEFAULT_MAX_PARTICIPANTS = 500;
export const PULSE_DEFAULT_ALLOW_LATE_JOIN = false;

/* ---------- Participants ---------- */

export const PULSE_PARTICIPANT_PRESENCE_STATES = ["online", "offline"] as const;
// Visible label suffix, e.g. "#4821": four digits, unique within one quiz.
export const PULSE_VISIBLE_SUFFIX_DIGITS = 4;
export const PULSE_DISPLAY_NAME_MAX_LENGTH = 64;
// Bounded retries for suffix collisions and concurrent-registration races.
export const PULSE_REGISTRATION_ATTEMPTS = 8;
export const PULSE_PARTICIPANT_REGISTRATION_STATES = [
  "pending",
  "registered",
  "removed",
] as const;
export type PulseParticipantRegistrationState =
  (typeof PULSE_PARTICIPANT_REGISTRATION_STATES)[number];

export const PULSE_REGISTRATION_FIELD_TYPES = [
  "short-text",
  "long-text",
  "number",
  "single-select",
  "multi-select",
  "checkbox",
] as const;
export type PulseRegistrationFieldType =
  (typeof PULSE_REGISTRATION_FIELD_TYPES)[number];

export const PULSE_REGISTRATION_FIELD_LABELS: Record<
  PulseRegistrationFieldType,
  string
> = {
  "short-text": "Short text",
  "long-text": "Long text",
  number: "Number",
  "single-select": "Single select",
  "multi-select": "Multiple select",
  checkbox: "Checkbox / consent",
};

export const PULSE_REGISTRATION_LIMITS = {
  maxFields: 20,
  maxOptions: 20,
  maxLabelLength: 120,
  maxOptionLength: 120,
  maxShortTextLength: 200,
  maxLongTextLength: 2000,
  maxAbsoluteNumber: 1_000_000_000,
  maxDefinitionBytes: 32 * 1024,
  maxAnswerBytes: 16 * 1024,
} as const;

/* ---------- Room code ---------- */

// 31 characters: A-Z and 2-9, minus 0/O, 1/I/L
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_MAX_ATTEMPTS = 5;
export const ROOM_CODE_PATTERN = new RegExp(
  `^[${ROOM_CODE_ALPHABET}]{${ROOM_CODE_LENGTH}}$`,
);

/** Canonical form shared by the room input and server lookups. */
export function normalizeRoomCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const code = input.replace(/[\s-]/g, "").toUpperCase();
  return ROOM_CODE_PATTERN.test(code) ? code : null;
}

/* ---------- Editor lock ---------- */

// Design: a 10-minute (600 s) lock TTL. Phase 2 keeps the lock in MongoDB only
// (`PulseQuiz.editorLock.expiresAt`); there is no heartbeat, so it simply expires.
export const PULSE_EDITOR_LOCK_TTL_MS = 600_000;

/* ---------- Audit ---------- */

export const PULSE_AUDIT_EVENT_TYPES = [
  "quiz.created",
  "host.assigned",
  "host.removed",
  "host.linked",
  "deck.saved",
  "lobby.opened",
  "participant.removed",
  "participant.blocked",
  "participant.unblocked",
  "presenter.claimed",
  "presenter.released",
  "presenter.transferred",
  "quiz.started",
  "quiz.paused",
  "quiz.resumed",
  "quiz.navigated",
  "quiz.responses_closed",
  "quiz.revealed",
  "quiz.completed",
] as const;
export type PulseAuditEventType = (typeof PULSE_AUDIT_EVENT_TYPES)[number];

// Issue doesn't specify the actor roles, so this is an assumption to confirm.
export const PULSE_AUDIT_ACTOR_ROLES = [
  "owner",
  "cohost",
  "admin",
  "system",
] as const;
export type PulseAuditActorRole = (typeof PULSE_AUDIT_ACTOR_ROLES)[number];

// Metadata keys rejected so secrets can't be stored in audit events
export const PULSE_AUDIT_FORBIDDEN_METADATA_KEY =
  /token|secret|password|hash|cookie|authorization|credential|api[-_]?key/i;

/* ---------- Display maps ---------- */

/** Sentence-case labels for each quiz status, suitable for UI badges. */
export const PULSE_STATUS_LABELS: Record<PulseQuizStatus, string> = {
  draft: "Draft",
  scheduled: "Scheduled",
  lobby_open: "Lobby open",
  live: "Live",
  paused: "Paused",
  interaction_locked: "Interaction locked",
  completed: "Completed",
  cancelled: "Cancelled",
  archived: "Archived",
};

/* ---------- Error messages ---------- */

/** Shape of the error object returned inside an AppResult failure. */
export interface PulseAppError {
  code: string;
  message: string;
  fields?: Record<string, string[]>;
}

/**
 * Maps a Pulse API error to a safe, user-friendly string.
 *
 * Special cases:
 * - CONFLICT: returns the server's own message (specific and safe, e.g.
 *   "The owner is permanent and cannot be changed.").
 * - VALIDATION_ERROR: returns the first field-level message when present,
 *   otherwise the server's top-level message.
 */
export function pulseErrorMessage(error: PulseAppError): string {
  switch (error.code) {
    case "PULSE_NOT_AUTHORIZED":
      return "Sign in to use Pulse.";
    case "PULSE_NOT_HOST":
      return "You don't have a host assignment for this quiz.";
    case "PULSE_QUIZ_NOT_FOUND":
      return "This quiz could not be found.";
    case "PULSE_INVALID_MESSAGE":
      return "That request could not be processed. Please refresh and try again.";
    case "PULSE_IDEMPOTENCY_CONFLICT":
      return "This action key was already used with different data.";
    case "PULSE_COMMAND_IN_PROGRESS":
      return "This action is still being processed. Please wait and retry.";
    case "PULSE_COMMAND_UNCERTAIN":
      return "Could not confirm whether this action completed. Refresh before retrying.";
    case "PULSE_REALTIME_UNAVAILABLE":
      return "Live quiz service is temporarily unavailable. Please try again.";
    case "PULSE_SNAPSHOT_REQUIRED":
      return "Your view is out of date. Syncing latest state.";
    case "PULSE_VERSION_CONFLICT":
      return "The quiz state changed. Please refresh and try again.";
    case "PULSE_PRESENTER_OCCUPIED":
      return "Another host is presenting.";
    case "PULSE_RATE_LIMITED":
      return "Too many requests. Please wait a moment and try again.";
    case "PULSE_QUIZ_PAUSED":
      return "The quiz is paused. Your answer can be sent once it resumes.";
    case "PULSE_DEADLINE_EXPIRED":
      return "Responses for this question are closed.";
    case "PULSE_SLIDE_CHANGED":
      return "The question has changed. Your answer was not recorded.";
    case "PULSE_ALREADY_SUBMITTED":
      return "Your answer is already locked.";
    case "CONFLICT":
      return error.message;
    case "VALIDATION_ERROR": {
      const firstField = error.fields
        ? Object.values(error.fields).find((msgs) => msgs.length > 0)
        : undefined;
      return firstField?.[0] ?? error.message;
    }
    case "NOT_FOUND":
      return "Co-host assignment not found.";
    case "SERVICE_UNAVAILABLE":
      return "Something went wrong. Please try again.";
    default:
      return "An unexpected error occurred. Please try again.";
  }
}
