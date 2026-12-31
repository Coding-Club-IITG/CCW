import type { PulseLiveResponse } from "@/lib/pulse/live/liveView";
import type {
  PulseAck,
  PulseRealtimeError,
} from "@/lib/pulse/realtime/protocol";

/*
 * Client side of one participant's answer to the active question (5.3).
 *
 * - `draft` is the local selection. It is only ever sent by `submit`.
 * - `attempt` is a sent answer whose outcome is not yet known. It keeps its
 *   idempotency key, so a retry after a lost acknowledgement is the same
 *   logical attempt; an intentional edit gets a new key.
 * - `accepted` is the last answer the server confirmed. It is never set before
 *   the server confirms.
 * - Everything belongs to one `slideId`; anything for another slide is ignored.
 */

export type PulseAnswerPayload = {
  slideId: string;
  selectedOptions: number[];
  baseRevision: number;
};

export type PulseAnswerAttempt = {
  key: string;
  payload: PulseAnswerPayload;
  /** `sending`: waiting for a reply. `unconfirmed`: may be retried as is. */
  phase: "sending" | "unconfirmed";
  /** Retries made without the participant asking. */
  autoRetries: number;
  error: PulseRealtimeError | null;
};

export type PulseAnswerState = {
  slideId: string | null;
  draft: number[] | null;
  attempt: PulseAnswerAttempt | null;
  accepted: PulseLiveResponse | null;
  rejection: PulseRealtimeError | null;
};

export const EMPTY_ANSWER_STATE: PulseAnswerState = {
  slideId: null,
  draft: null,
  attempt: null,
  accepted: null,
  rejection: null,
};

/**
 * Failures where the same attempt may be sent again with the same key.
 * `PULSE_QUIZ_PAUSED` comes from 5.3, so this is a set of strings.
 */
const RETRY_SAME_KEY = new Set<string>([
  "PULSE_REALTIME_UNAVAILABLE",
  "PULSE_COMMAND_IN_PROGRESS",
  "PULSE_QUIZ_PAUSED",
  "PULSE_RATE_LIMITED",
]);

export const PULSE_ANSWER_MAX_AUTO_RETRIES = 3;

function sameOptions(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const sorted = [...b].sort((x, y) => x - y);
  return [...a].sort((x, y) => x - y).every((value, i) => value === sorted[i]);
}

function normalize(options: readonly number[]): number[] {
  return [...new Set(options)].sort((a, b) => a - b);
}

/**
 * Follows the server's view of the active question. A new slide clears the
 * draft, the attempt and any old acknowledgement. On the same slide, the
 * server's answer replaces ours only when it is at least as new.
 */
export function syncAnswer(
  state: PulseAnswerState,
  slideId: string | null,
  response: PulseLiveResponse | null,
): PulseAnswerState {
  const serverResponse =
    response && response.slideId === slideId ? response : null;
  if (slideId !== state.slideId) {
    return { ...EMPTY_ANSWER_STATE, slideId, accepted: serverResponse };
  }
  if (
    !serverResponse ||
    (state.accepted && state.accepted.revision > serverResponse.revision) ||
    (state.accepted &&
      state.accepted.revision === serverResponse.revision &&
      state.accepted.locked === serverResponse.locked &&
      sameOptions(
        state.accepted.selectedOptions,
        serverResponse.selectedOptions,
      ))
  ) {
    return state;
  }
  const attemptLanded =
    state.attempt !== null &&
    serverResponse.revision > state.attempt.payload.baseRevision &&
    sameOptions(
      serverResponse.selectedOptions,
      state.attempt.payload.selectedOptions,
    );
  return {
    ...state,
    accepted: serverResponse,
    attempt: attemptLanded ? null : state.attempt,
    draft:
      state.draft && sameOptions(state.draft, serverResponse.selectedOptions)
        ? null
        : state.draft,
  };
}

/** The selection on screen: the draft, else the attempt, else the accepted answer. */
export function shownSelection(state: PulseAnswerState): number[] {
  return (
    state.draft ??
    state.attempt?.payload.selectedOptions ??
    state.accepted?.selectedOptions ??
    []
  );
}

export function toggleOption(
  state: PulseAnswerState,
  option: number,
  multipleAnswers: boolean,
): PulseAnswerState {
  const current = shownSelection(state);
  const next = multipleAnswers
    ? current.includes(option)
      ? current.filter((value) => value !== option)
      : normalize([...current, option])
    : [option];
  return { ...state, draft: next, rejection: null };
}

export type PulseAnswerGate = {
  connected: boolean;
  responsesOpen: boolean;
};

/** Why the answer can't be sent right now, or null when it can. */
export function submitBlocker(
  state: PulseAnswerState,
  gate: PulseAnswerGate,
): string | null {
  if (!state.slideId) return "There is no question to answer.";
  if (!gate.responsesOpen) return "Responses are closed.";
  if (!gate.connected) return "Waiting for the connection.";
  if (state.attempt?.phase === "sending") return "Sending your answer…";
  if (state.accepted && (state.accepted.locked || !state.accepted.editable))
    return "Your answer is locked.";
  const selection = state.draft ?? state.attempt?.payload.selectedOptions;
  if (!selection || selection.length === 0) return "Choose an option first.";
  if (
    state.draft &&
    state.accepted &&
    sameOptions(state.draft, state.accepted.selectedOptions)
  )
    return "This answer is already saved.";
  return null;
}

/**
 * Starts sending. Re-sending the unconfirmed attempt unchanged keeps its key;
 * anything else is a new logical attempt with `newKey`. Returns null when
 * nothing may be sent.
 */
export function beginSubmit(
  state: PulseAnswerState,
  gate: PulseAnswerGate,
  newKey: string,
): { state: PulseAnswerState; attempt: PulseAnswerAttempt } | null {
  if (submitBlocker(state, gate) !== null || !state.slideId) return null;
  const previous = state.attempt;
  const selection = normalize(
    state.draft ?? previous?.payload.selectedOptions ?? [],
  );
  const retry =
    previous !== null &&
    sameOptions(previous.payload.selectedOptions, selection);
  const attempt: PulseAnswerAttempt = retry
    ? { ...previous, phase: "sending", error: null }
    : {
        key: newKey,
        payload: {
          slideId: state.slideId,
          selectedOptions: selection,
          baseRevision: state.accepted?.revision ?? 0,
        },
        phase: "sending",
        autoRetries: 0,
        error: null,
      };
  return {
    state: { ...state, draft: null, attempt, rejection: null },
    attempt,
  };
}

/** Re-sends the unconfirmed attempt as is. Never sends a draft. */
export function beginAutoRetry(
  state: PulseAnswerState,
  gate: PulseAnswerGate,
): { state: PulseAnswerState; attempt: PulseAnswerAttempt } | null {
  const attempt = state.attempt;
  if (
    !attempt ||
    attempt.phase !== "unconfirmed" ||
    attempt.autoRetries >= PULSE_ANSWER_MAX_AUTO_RETRIES ||
    attempt.payload.slideId !== state.slideId ||
    !gate.connected ||
    !gate.responsesOpen
  )
    return null;
  const next: PulseAnswerAttempt = {
    ...attempt,
    phase: "sending",
    autoRetries: attempt.autoRetries + 1,
    error: null,
  };
  return { state: { ...state, attempt: next }, attempt: next };
}

function acceptedFrom(
  result: Record<string, unknown> | undefined,
  payload: PulseAnswerPayload,
): PulseLiveResponse {
  const options = Array.isArray(result?.selectedOptions)
    ? result.selectedOptions.filter(
        (value): value is number => Number.isInteger(value) && value >= 0,
      )
    : payload.selectedOptions;
  const revision =
    typeof result?.revision === "number"
      ? result.revision
      : payload.baseRevision + 1;
  const locked = result?.locked === true;
  return {
    slideId: payload.slideId,
    selectedOptions: options,
    revision,
    locked,
    editable: !locked && result?.editable === true,
  };
}

/**
 * Applies the reply to `attempt`. Replies for another slide or another
 * attempt (including late ones) change nothing.
 */
export function receiveAck(
  state: PulseAnswerState,
  attempt: PulseAnswerAttempt,
  ack: PulseAck,
): PulseAnswerState {
  if (
    attempt.payload.slideId !== state.slideId ||
    state.attempt?.key !== attempt.key
  )
    return state;
  if (ack.ok) {
    const accepted = acceptedFrom(ack.result, attempt.payload);
    // A replayed reply can be older than an edit we already know about.
    const keep =
      state.accepted !== null && state.accepted.revision > accepted.revision;
    return {
      ...state,
      attempt: null,
      accepted: keep ? state.accepted : accepted,
      rejection: null,
    };
  }
  if (RETRY_SAME_KEY.has(ack.error.code)) {
    return {
      ...state,
      attempt: { ...state.attempt, phase: "unconfirmed", error: ack.error },
    };
  }
  // A definite answer. Keep the selection on screen, unsent, so the
  // participant can see what was not recorded.
  return {
    ...state,
    attempt: null,
    draft: state.draft ?? attempt.payload.selectedOptions,
    rejection: ack.error,
  };
}

export type PulseAnswerPhase =
  | "idle"
  | "draft"
  | "sending"
  | "unconfirmed"
  | "rejected"
  | "accepted"
  | "editable"
  | "locked";

/** One status for the participant, in order of importance. */
export function answerPhase(
  state: PulseAnswerState,
  responsesOpen: boolean,
): PulseAnswerPhase {
  if (state.attempt?.phase === "sending") return "sending";
  if (!responsesOpen) return "locked";
  if (state.attempt?.phase === "unconfirmed") return "unconfirmed";
  if (state.rejection) return "rejected";
  if (state.draft) return "draft";
  if (state.accepted) {
    return state.accepted.editable && !state.accepted.locked
      ? "editable"
      : "accepted";
  }
  return "idle";
}

export { sameOptions as samePulseOptions };
