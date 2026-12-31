import { z } from "zod";

import { PULSE_DISPLAY_MODES } from "@/lib/pulse/constants";
import type {
  PulseClientState,
  PulseSyncStatus,
} from "@/lib/pulse/realtime/clientStore";
import type { PulseViewerKind } from "@/lib/pulse/realtime/permissions";
import type { PulseRealtimeQuizStatus } from "@/lib/pulse/realtime/protocol";

/*
 * Reads the role-scoped `view` that the client store keeps from snapshots.
 * Each field is parsed on its own, so a missing or unfamiliar field hides one
 * part of a screen instead of breaking it. The shapes follow:
 * - 4.2 projector: `question`, `aggregates`, `participants`, `self`;
 * - 5.1 presenter: `activePresenterId`, `ownershipId`, `connectionId`,
 *   `slide`, `results`, `slideOrder`, `displayMode`;
 * - 5.2 timers: `timer` (`projectTimer`);
 * - 5.3 answers: `self.response` (`getParticipantResponse`), `responsesOpen`.
 */

const optionIndexes = z.array(z.number().int().min(0));

const questionSchema = z.object({
  slideId: z.string().min(1),
  prompt: z.string(),
  options: z.array(z.string()),
  answerRevealed: z.boolean(),
  multipleAnswers: z.boolean().optional(),
  correctOptions: optionIndexes.optional(),
});

const infoSlideSchema = z.object({
  type: z.literal("info"),
  markdown: z.string(),
});

const clockSchema = z.object({
  durationMs: z.number().nonnegative(),
  deadlineAt: z.number().nullable(),
  remainingMs: z.number().nullable(),
  ended: z.boolean(),
});

const timerSchema = z.object({
  generation: z.number().int(),
  slideId: z.string().nullable(),
  paused: z.boolean(),
  questionLocked: z.boolean(),
  overallLocked: z.boolean(),
  question: clockSchema.nullable(),
  overall: clockSchema.nullable(),
});

const rankingSchema = z.object({
  rank: z.number().int().positive(),
  displayName: z.string(),
  score: z.number(),
});

const countsSchema = z.record(z.string(), z.number().int().nonnegative());

const resultsSchema = z.object({
  optionCounts: countsSchema.optional(),
  rankings: z.array(rankingSchema).optional(),
});

const aggregatesSchema = z.object({
  participantCount: z.number().int().nonnegative(),
  optionCounts: countsSchema.optional(),
});

const responseSchema = z.object({
  slideId: z.string().min(1),
  selectedOptions: optionIndexes,
  revision: z.number().int().nonnegative(),
  locked: z.boolean(),
  editable: z.boolean().optional(),
});

const selfSchema = z.object({
  participantId: z.string().optional(),
  displayName: z.string().optional(),
  score: z.number().optional(),
  selectedOptions: optionIndexes.optional(),
  response: responseSchema.nullable().optional(),
  removed: z.boolean().optional(),
  blocked: z.boolean().optional(),
});

const participantSchema = z.object({
  participantId: z.string(),
  displayName: z.string(),
  removed: z.boolean(),
  blocked: z.boolean(),
});

export type PulseLiveQuestion = {
  slideId: string;
  prompt: string;
  options: string[];
  multipleAnswers: boolean;
  answerRevealed: boolean;
  /** Present only when the server allowed this viewer to see the answer. */
  correctOptions: number[] | null;
};
export type PulseLiveClock = z.infer<typeof clockSchema>;
export type PulseLiveTimer = z.infer<typeof timerSchema>;
export type PulseLiveRanking = z.infer<typeof rankingSchema>;
export type PulseLiveResponse = {
  slideId: string;
  selectedOptions: number[];
  revision: number;
  locked: boolean;
  editable: boolean;
};
export type PulseLiveParticipant = z.infer<typeof participantSchema>;
export type PulseDisplayMode = (typeof PULSE_DISPLAY_MODES)[number];

export type PulseLiveView = {
  sync: PulseSyncStatus;
  /** True only while synchronized: live actions are allowed. */
  connected: boolean;
  role: PulseViewerKind | null;
  status: PulseRealtimeQuizStatus | null;
  version: number | null;
  clockOffsetMs: number;
  activeSlideId: string | null;
  infoMarkdown: string | null;
  question: PulseLiveQuestion | null;
  timer: PulseLiveTimer | null;
  /** Option counts the server has revealed (presenter, participants). */
  revealedCounts: Record<string, number> | null;
  /** Live option counts for host eyes. */
  liveCounts: Record<string, number> | null;
  rankings: PulseLiveRanking[] | null;
  participantCount: number | null;
  participants: PulseLiveParticipant[] | null;
  presenter: {
    activePresenterId: string | null;
    ownershipId: string | null;
    connectionId: string | null;
  };
  slideOrder: string[] | null;
  displayMode: PulseDisplayMode;
  self: {
    displayName: string | null;
    score: number | null;
    response: PulseLiveResponse | null;
    removed: boolean;
    blocked: boolean;
  } | null;
  /** False when the server says responses for the active question are closed. */
  responsesOpen: boolean;
  errorMessage: string | null;
};

function read<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readQuestion(value: unknown): PulseLiveQuestion | null {
  const question = read(questionSchema, value);
  if (!question) return null;
  return {
    slideId: question.slideId,
    prompt: question.prompt,
    options: question.options,
    multipleAnswers: question.multipleAnswers ?? false,
    answerRevealed: question.answerRevealed,
    correctOptions: question.correctOptions ?? null,
  };
}

function readSelf(
  value: unknown,
  question: PulseLiveQuestion | null,
): PulseLiveView["self"] {
  const self = read(selfSchema, value);
  if (!self) return null;
  let response: PulseLiveResponse | null = null;
  if (self.response) {
    response = { ...self.response, editable: self.response.editable ?? false };
  } else if (self.selectedOptions && question) {
    // The 4.2 projector only knows the current selection; treat it as final.
    response = {
      slideId: question.slideId,
      selectedOptions: self.selectedOptions,
      revision: 1,
      locked: true,
      editable: false,
    };
  }
  return {
    displayName: self.displayName ?? null,
    score: self.score ?? null,
    response,
    removed: self.removed ?? false,
    blocked: self.blocked ?? false,
  };
}

/** Whether the server would still take an answer for the active question. */
function areResponsesOpen(
  view: Record<string, unknown>,
  status: PulseRealtimeQuizStatus | null,
  question: PulseLiveQuestion | null,
  timer: PulseLiveTimer | null,
): boolean {
  if (status !== "live" || !question || question.answerRevealed) return false;
  if (view.responsesOpen === false) return false;
  if (timer && (timer.slideId === null || timer.slideId === question.slideId)) {
    if (timer.questionLocked || timer.overallLocked) return false;
    if (timer.question?.ended || timer.overall?.ended) return false;
  }
  return true;
}

export function readPulseLiveView(state: PulseClientState): PulseLiveView {
  const view = state.view;
  const status = state.quiz?.status ?? null;
  const question = readQuestion(view.question);
  const timer = read(timerSchema, view.timer);
  const results = read(resultsSchema, view.results);
  const aggregates = read(aggregatesSchema, view.aggregates);
  const info = read(infoSlideSchema, view.slide);
  const displayMode = read(z.enum(PULSE_DISPLAY_MODES), view.displayMode);
  const slideOrder = read(z.array(z.string().min(1)), view.slideOrder);
  return {
    sync: state.status,
    connected: state.status === "synchronized",
    role: state.role,
    status,
    version: state.lastReceivedVersion,
    clockOffsetMs: state.serverClockOffsetMs,
    activeSlideId: readString(view.activeSlideId),
    infoMarkdown: info?.markdown ?? null,
    question,
    timer,
    revealedCounts: results?.optionCounts ?? null,
    liveCounts: aggregates?.optionCounts ?? results?.optionCounts ?? null,
    rankings: results?.rankings ?? null,
    participantCount: aggregates?.participantCount ?? null,
    participants: read(z.array(participantSchema), view.participants),
    presenter: {
      activePresenterId: readString(view.activePresenterId),
      ownershipId: readString(view.ownershipId),
      connectionId: readString(view.connectionId),
    },
    slideOrder,
    displayMode: displayMode ?? "full-prompt",
    self: readSelf(view.self, question),
    responsesOpen: areResponsesOpen(view, status, question, timer),
    errorMessage: state.error?.message ?? null,
  };
}

/** Option labels: A, B, … Z, then 27, 28, … for very long lists. */
export function optionLabel(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}
