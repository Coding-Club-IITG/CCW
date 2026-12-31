import { z } from "zod";

import type { PulseSlide } from "@/lib/pulse/deckSchemas";

/**
 * The answer window of the active host-paced question. It lives inside the live
 * quiz state (`pulse:{quizId}:state`, field `source.answerWindow`), so the
 * submission script can check it in the same atomic step as the write.
 *
 * The presenter service (5.1) creates it when a question becomes active and the
 * timer service (5.2) updates `paused` and the deadlines. Times are epoch ms.
 */
export const pulseAnswerWindowSchema = z.strictObject({
  slideId: z.string().min(1).max(128),
  /** Increases every time a question is (re)activated, so old requests can be told apart. */
  generation: z.number().int().min(0),
  responsesOpen: z.boolean(),
  paused: z.boolean(),
  /** Per-question deadline, or null for an untimed question (and while paused). */
  questionDeadlineAt: z.number().int().nullable(),
  /** Overall quiz deadline, or null when the overall timer is off (and while paused). */
  overallDeadlineAt: z.number().int().nullable(),
  /** Effective per-question time limit, for scoring. Null when untimed. */
  questionDurationMs: z.number().int().positive().nullable(),
  allowAnswerEditing: z.boolean(),
  optionCount: z.number().int().min(2).max(64),
  multipleAnswers: z.boolean(),
});
export type PulseAnswerWindow = z.infer<typeof pulseAnswerWindowSchema>;

/**
 * The deadline boundary rule, shared by submission (5.3) and expiry (5.2).
 *
 * The window is half-open: an attempt received at `receivedAt` is in time only
 * when `receivedAt < deadlineAt`. An attempt received exactly at the deadline is
 * late. `receivedAt` is the server's receipt time, taken before any queueing;
 * client clocks are never used. A null deadline never expires.
 */
export function isBeforeDeadline(
  receivedAt: number,
  deadlineAt: number | null | undefined,
): boolean {
  return deadlineAt === null || deadlineAt === undefined
    ? true
    : receivedAt < deadlineAt;
}

export type PulseAnswerWindowDecision =
  "open" | "paused" | "closed" | "slide_changed" | "expired";

/**
 * Whether an answer for `slideId` received at `receivedAt` may be written.
 * Checked in this order: paused, quiz not live, wrong slide or generation,
 * responses closed, deadline passed. The Redis submission script applies the
 * same rules in the same order; keep the two in step.
 */
export function evaluateAnswerWindow(input: {
  status: string;
  activeSlideId?: string | null;
  window?: PulseAnswerWindow | null;
  slideId: string;
  /** The generation the request was validated against, when known. */
  generation?: number;
  receivedAt: number;
  /** True once the shared close operation has locked this slide. */
  closed?: boolean;
}): PulseAnswerWindowDecision {
  const { window } = input;
  if (input.status === "paused" || window?.paused) return "paused";
  if (input.status !== "live") return "closed";
  if (
    !window ||
    input.activeSlideId !== input.slideId ||
    window.slideId !== input.slideId ||
    (input.generation !== undefined && input.generation !== window.generation)
  )
    return "slide_changed";
  if (input.closed || !window.responsesOpen) return "closed";
  if (
    !isBeforeDeadline(input.receivedAt, window.questionDeadlineAt) ||
    !isBeforeDeadline(input.receivedAt, window.overallDeadlineAt)
  )
    return "expired";
  return "open";
}

/**
 * Builds the window for an MCQ slide when it becomes active. Returns null for
 * slides that take no answers (information and Q&A slides).
 */
export function buildPulseAnswerWindow(
  slide: PulseSlide,
  options: {
    generation: number;
    startedAt: number;
    /** Per-question timer in ms, already resolved from quiz and slide settings. Null when untimed. */
    questionDurationMs: number | null;
    overallDeadlineAt: number | null;
    allowAnswerEditing: boolean;
  },
): PulseAnswerWindow | null {
  if (slide.type !== "mcq") return null;
  const duration = options.questionDurationMs;
  return {
    slideId: slide.slideId,
    generation: options.generation,
    responsesOpen: true,
    paused: false,
    questionDeadlineAt: duration ? options.startedAt + duration : null,
    overallDeadlineAt: options.overallDeadlineAt,
    questionDurationMs: duration || null,
    allowAnswerEditing: options.allowAnswerEditing,
    optionCount: slide.content.options.length,
    multipleAnswers: slide.content.multipleAnswers,
  };
}
