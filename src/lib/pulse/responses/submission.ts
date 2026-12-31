import { z } from "zod";

import {
  makePulseRealtimeError,
  type PulseRealtimeError,
} from "@/lib/pulse/realtime/protocol";
import type {
  PulseAnswerWindow,
  PulseAnswerWindowDecision,
} from "@/lib/pulse/responses/answerWindow";

/** Command name in the 4.2 permission table (`canSubmitResponse`). */
export const PULSE_SUBMIT_ANSWER_COMMAND = "participant.submit";

/**
 * Client payload for `participant.submit`. Strict, so identity, timestamps and
 * scores cannot be supplied: the server derives all of them.
 *
 * - `selectedOptions`: option indexes of the active MCQ.
 * - `baseRevision`: the revision this answer replaces. 0 for the first answer;
 *   for an edit, the revision of the last answer the server accepted.
 */
export const pulseSubmitAnswerPayloadSchema = z.strictObject({
  slideId: z.string().min(1).max(128),
  selectedOptions: z.array(z.number().int().min(0).max(63)).min(1).max(64),
  baseRevision: z.number().int().min(0).max(1_000_000),
});
export type PulseSubmitAnswerPayload = z.infer<
  typeof pulseSubmitAnswerPayloadSchema
>;

/** Checks a selection against the active question. Returns an error message or null. */
export function validateSelection(
  window: Pick<PulseAnswerWindow, "optionCount" | "multipleAnswers">,
  selected: readonly number[],
): string | null {
  if (new Set(selected).size !== selected.length)
    return "Each option can be selected only once.";
  if (selected.some((option) => option >= window.optionCount))
    return "Selected option does not exist.";
  if (!window.multipleAnswers && selected.length !== 1)
    return "Select exactly one option.";
  return null;
}

/** One participant's current answer in `pulse:{quizId}:responses:{slideId}`. */
export type PulseResponseEntry = {
  participantId: string;
  slideId: string;
  generation: number;
  selectedOptions: number[];
  revision: number;
  /** Server receipt time of this revision (epoch ms). */
  receivedAt: number;
  /** Server receipt time of the first accepted revision (epoch ms). */
  firstReceivedAt: number;
  /** Active (unpaused) time left on the question timer at `receivedAt`. Null when untimed. */
  remainingActiveMs: number | null;
  questionDurationMs: number | null;
  /** True when the answer can no longer be edited (editing disabled). */
  locked: boolean;
  idempotencyKey: string;
  payloadHash: string;
};

/** Private acknowledgement result for an accepted answer (sent only to its author). */
export type PulseSubmitAnswerResult = {
  status: "accepted";
  slideId: string;
  revision: number;
  selectedOptions: number[];
  /** True when the answer can no longer be changed. */
  locked: boolean;
  /** True when a further explicit edit is allowed (until responses close). */
  editable: boolean;
  receivedAt: string;
};

export function submitAnswerResult(
  entry: PulseResponseEntry,
): PulseSubmitAnswerResult {
  return {
    status: "accepted",
    slideId: entry.slideId,
    revision: entry.revision,
    selectedOptions: [...entry.selectedOptions],
    locked: entry.locked,
    editable: !entry.locked,
    receivedAt: new Date(entry.receivedAt).toISOString(),
  };
}

/** Outcome codes returned by the atomic submission script. */
export type PulseSubmitScriptCode =
  | "ACCEPTED"
  | "DUPLICATE"
  | "PAUSED"
  | "CLOSED"
  | "SLIDE_CHANGED"
  | "EXPIRED"
  | "ALREADY_SUBMITTED"
  | "STALE_REVISION"
  | "NOT_FOUND";

export type PulseSubmitRejectionCode = Exclude<
  PulseSubmitScriptCode,
  "ACCEPTED" | "DUPLICATE"
>;

const decisionCodes: Record<
  Exclude<PulseAnswerWindowDecision, "open">,
  PulseSubmitRejectionCode
> = {
  paused: "PAUSED",
  closed: "CLOSED",
  slide_changed: "SLIDE_CHANGED",
  expired: "EXPIRED",
};

export function decisionToScriptCode(
  decision: Exclude<PulseAnswerWindowDecision, "open">,
): PulseSubmitRejectionCode {
  return decisionCodes[decision];
}

/** Maps a rejected submission to the error sent to the participant. */
export function submitRejection(
  code: PulseSubmitRejectionCode,
): PulseRealtimeError {
  switch (code) {
    case "PAUSED":
      return makePulseRealtimeError(
        "PULSE_QUIZ_PAUSED",
        "The quiz is paused. Send the same answer again once it resumes.",
      );
    case "CLOSED":
      return makePulseRealtimeError(
        "PULSE_DEADLINE_EXPIRED",
        "Responses for this question are closed.",
      );
    case "EXPIRED":
      return makePulseRealtimeError(
        "PULSE_DEADLINE_EXPIRED",
        "The answer window for this question has ended.",
      );
    case "SLIDE_CHANGED":
      return makePulseRealtimeError(
        "PULSE_SLIDE_CHANGED",
        "This question is no longer active.",
      );
    case "ALREADY_SUBMITTED":
      return makePulseRealtimeError(
        "PULSE_ALREADY_SUBMITTED",
        "Your answer for this question is locked.",
      );
    case "STALE_REVISION":
      // Not retryable: the same edit will keep failing. The client refreshes its
      // accepted answer and sends a deliberate new edit with a new key.
      return makePulseRealtimeError(
        "PULSE_VERSION_CONFLICT",
        "Your answer changed since this edit was made. Refresh and try again.",
        { retryable: false },
      );
    case "NOT_FOUND":
      return makePulseRealtimeError(
        "PULSE_QUIZ_NOT_FOUND",
        "This quiz is not live.",
      );
  }
}
