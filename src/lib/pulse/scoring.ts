import {
  PULSE_DEFAULT_MCQ_POINTS,
  PULSE_DECK_LIMITS,
  PULSE_TIME_BASED_MIN_PERCENT,
  type PulseScoringMode,
} from "@/lib/pulse/constants";
import type { PulseSettings, PulseSlide } from "@/lib/pulse/deckSchemas";

export type McqContent = Extract<PulseSlide, { type: "mcq" }>["content"];

export function checkSelection(
  content: McqContent,
  selected: readonly number[],
) {
  if (
    !Array.isArray(selected) ||
    new Set(selected).size !== selected.length ||
    (!content.multipleAnswers && selected.length > 1) ||
    selected.some(
      (i) => !Number.isInteger(i) || i < 0 || i >= content.options.length,
    )
  ) {
    throw new RangeError("Invalid scoring selection");
  }
  return isCorrectAnswer(content, selected);
}

/** Inputs use a validated, frozen deck and the server's active clock at submission. */
export function scoreResponse(
  scoring: PulseSettings["scoring"],
  content: McqContent,
  response: {
    selectedOptions: readonly number[];
    questionDurationMs?: number | null;
    remainingActiveMs?: number | null;
  },
) {
  const { selectedOptions, questionDurationMs, remainingActiveMs } = response;
  const correct = checkSelection(content, selectedOptions);
  const result = {
    scoringVersion: "v1",
    correct,
    earnedCreditCents: 0,
    penaltyCents: 0,
    scoreCents: 0,
  };
  if (content.poll || !selectedOptions.length) return result;
  const key = new Set(content.correctOptions);
  if (
    !key.size ||
    key.size !== content.correctOptions.length ||
    (!content.multipleAnswers && key.size !== 1) ||
    [...key].some(
      (i) => !Number.isInteger(i) || i < 0 || i >= content.options.length,
    )
  ) {
    throw new RangeError("Invalid scoring answer key");
  }
  const points =
    content.points ?? scoring.defaultPoints ?? PULSE_DEFAULT_MCQ_POINTS;
  const penalty = content.penalty ?? scoring.penalty ?? 0;
  const partial =
    content.multipleAnswers && (content.partialCredit ?? scoring.partialCredit);
  const hits = selectedOptions.filter((i) => key.has(i)).length;
  const misses = partial ? selectedOptions.length - hits : Number(!correct);
  const penaltyCents = penalty * 100 * misses;
  if (
    !Number.isSafeInteger(penaltyCents) ||
    !Number.isSafeInteger(penalty) ||
    penalty < 0 ||
    !Number.isSafeInteger(points) ||
    points < 1 ||
    points > PULSE_DECK_LIMITS.maxQuestionPoints
  ) {
    throw new RangeError("Invalid points or penalty");
  }
  // Exact-match questions charge one penalty for any nonempty mismatch.
  let numerator =
    BigInt(points) * BigInt(100) * BigInt(partial ? hits : Number(correct));
  let denominator = BigInt(partial ? key.size : 1);
  const mode = content.scoringMode ?? scoring.mode;
  if (mode !== "full" && mode !== "time_based")
    throw new RangeError("Invalid scoring mode");
  if (mode === "time_based") {
    if (
      questionDurationMs == null ||
      !Number.isSafeInteger(questionDurationMs) ||
      questionDurationMs <= 0 ||
      remainingActiveMs == null ||
      !Number.isSafeInteger(remainingActiveMs) ||
      remainingActiveMs < 0 ||
      remainingActiveMs > questionDurationMs
    ) {
      throw new RangeError("Invalid active question timing");
    }
    const factor =
      content.minimumSpeedFactor ??
      scoring.minimumSpeedFactor ??
      PULSE_TIME_BASED_MIN_PERCENT / 100;
    const minimum = Math.round(factor * 10_000);
    if (factor < 0 || factor > 1 || minimum / 10_000 !== factor)
      throw new RangeError("Invalid minimum speed factor");
    const duration = BigInt(questionDurationMs);
    numerator *=
      BigInt(minimum) * duration +
      BigInt(10_000 - minimum) * BigInt(remainingActiveMs);
    denominator *= BigInt(10_000) * duration;
  }
  // Round the combined credit once, to the nearest hundredth with halves up.
  const earnedCreditCents = Number(
    (numerator + denominator / BigInt(2)) / denominator,
  );
  if (!Number.isSafeInteger(earnedCreditCents))
    throw new RangeError("Unsafe earned credit");
  return {
    ...result,
    earnedCreditCents,
    penaltyCents,
    scoreCents: earnedCreditCents - penaltyCents,
  };
}

/** A choice is correct only when the selected set equals the correct set exactly. */
export function isCorrectAnswer(
  content: Pick<McqContent, "correctOptions" | "poll">,
  selected: readonly number[],
): boolean {
  if (content.poll || content.correctOptions.length === 0) return false;
  const chosen = new Set(selected);
  return (
    chosen.size === content.correctOptions.length &&
    content.correctOptions.every((option) => chosen.has(option))
  );
}

/**
 * `points * (limit + remaining) / (2 * limit)`, which is points * (50% + 50% * remaining / limit),
 * computed with one integer rounding. Elapsed time is clamped to [0, limit], so an answer
 * accepted at or after the deadline earns the 50% floor, never less.
 */
export function timeBasedScore(
  points: number,
  elapsedMs: number,
  limitMs: number,
): number {
  if (!(limitMs > 0))
    return Math.round((points * PULSE_TIME_BASED_MIN_PERCENT) / 100);
  const elapsed = Math.min(
    Math.max(Number.isFinite(elapsedMs) ? elapsedMs : limitMs, 0),
    limitMs,
  );
  const remaining = limitMs - elapsed;
  return Math.round((points * (limitMs + remaining)) / (2 * limitMs));
}

/** Legacy whole-point scorer for callers with elapsed time. */
export function scoreMcqAnswer(input: {
  mode: PulseScoringMode;
  content: Pick<
    McqContent,
    "correctOptions" | "poll" | "points" | "scoringMode"
  >;
  selected: readonly number[];
  /** Time since the question opened. Used by `time_based` only. */
  elapsedMs?: number;
  /** The question's own timer (time-based scoring is host-paced only). */
  limitMs?: number;
}): number {
  const { mode, content, selected } = input;
  if (!isCorrectAnswer(content, selected)) return 0;
  const effectiveMode = content.scoringMode ?? mode;
  if (effectiveMode === "time_based")
    return timeBasedScore(
      content.points ?? PULSE_DEFAULT_MCQ_POINTS,
      input.elapsedMs ?? 0,
      input.limitMs ?? 0,
    );
  return content.points ?? PULSE_DEFAULT_MCQ_POINTS;
}
