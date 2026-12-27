import type { PulseSlide, PulseSettings } from "@/lib/pulse/deckSchemas";

/**
 * Pulse 5.2 server clock for host-paced quizzes. Pure functions over epoch
 * milliseconds; the caller supplies `now` from the server clock and commits the
 * result atomically (see `timerService.ts`). Nothing here ticks: clients render
 * countdowns from the deadlines, and the server only writes on transitions.
 */

/** One countdown: the overall quiz timer or the current question's timer. */
export type PulseClock = {
  /** Effective duration in ms (the full configured time). */
  durationMs: number;
  /** Server time the clock started. */
  startedAt: number;
  /** Absolute deadline while running; null while paused. */
  deadlineAt: number | null;
  /** Remaining time frozen at the pause; null while running. */
  remainingMs: number | null;
  /** Set when the clock stops for good (expiry, manual closure or completion). */
  endedAt: number | null;
};

export type PulseTimerState = {
  /** Increases on every slide start, so stale callbacks and requests can be told apart. */
  generation: number;
  slideId: string | null;
  overall: PulseClock | null;
  question: PulseClock | null;
  /** The current question takes no more interactions (expiry or manual closure). */
  questionLocked: boolean;
  /** The overall timer expired: the whole quiz is interaction-locked. */
  overallLocked: boolean;
  /** Server time of the current pause, or null while running. */
  pausedAt: number | null;
  /** The most recent completed pause, to refuse requests received during it. */
  lastPause: { from: number; to: number } | null;
  /** Completion stopped every clock and cleared scheduled work. */
  stopped: boolean;
};

export type PulseTimerKind = "question" | "overall";

/** A scheduled wake-up. It carries what it expects, and is ignored if any of it changed. */
export type PulseTimerWake = {
  quizId: string;
  kind: PulseTimerKind;
  generation: number;
  slideId: string | null;
  deadlineAt: number;
};

/* ---------- Deadline boundary rule ---------- */

/**
 * The one deadline rule for submission (5.3), expiry and eligibility checks.
 * The window is half-open: an action received at `receivedAt` is in time only
 * when `receivedAt < deadlineAt`, so an action exactly at the deadline is late.
 * `receivedAt` is the server's receipt time, never a client clock. A null
 * deadline (untimed, or frozen by a pause) never expires.
 */
export function isBeforeDeadline(
  receivedAt: number,
  deadlineAt: number | null | undefined,
): boolean {
  return deadlineAt === null || deadlineAt === undefined
    ? true
    : receivedAt < deadlineAt;
}

/* ---------- Settings ---------- */

export type PulseTimerSettings = Pick<PulseSettings, "timer">;

/**
 * Effective durations for a slide. The overall timer comes from the quiz
 * settings. A question timer exists only for an MCQ with its own `timerSeconds`
 * while per-question timers are on; information, Q&A and untimed MCQs get none.
 */
export function resolveTimerDurations(
  settings: PulseTimerSettings,
  slide: PulseSlide | null | undefined,
): { overallMs: number | null; questionMs: number | null } {
  const { timer } = settings;
  const overallMs = timer.overallEnabled
    ? timer.overallDurationSeconds * 1000
    : null;
  const seconds =
    slide?.type === "mcq" && timer.perQuestionEnabled
      ? slide.content.timerSeconds
      : null;
  return { overallMs, questionMs: seconds ? seconds * 1000 : null };
}

/* ---------- Clocks ---------- */

function startClock(durationMs: number, now: number, paused: boolean) {
  return {
    durationMs,
    startedAt: now,
    deadlineAt: paused ? null : now + durationMs,
    remainingMs: paused ? durationMs : null,
    endedAt: null,
  } satisfies PulseClock;
}

const isRunning = (clock: PulseClock | null): clock is PulseClock =>
  !!clock && clock.endedAt === null && clock.deadlineAt !== null;

/**
 * Remaining active time at `at`; paused time never counts. For a running clock
 * this is exact at any `at`; for a paused clock it is the frozen remainder, so
 * compute it when an action is accepted (as `commitInteraction` does).
 */
export function remainingActiveMs(clock: PulseClock, at: number): number {
  if (clock.deadlineAt === null) return clock.remainingMs ?? 0;
  return Math.max(0, Math.min(clock.durationMs, clock.deadlineAt - at));
}

/**
 * Timing for 5.4: the question's effective duration and the active time left at
 * a server-recorded response time. Paused time is excluded, so a pause never
 * lowers a time-based score. Null for an untimed question.
 */
export function questionTiming(
  state: PulseTimerState,
  receivedAt: number,
): { effectiveDurationMs: number; remainingActiveMs: number } | null {
  if (!state.question) return null;
  return {
    effectiveDurationMs: state.question.durationMs,
    remainingActiveMs: remainingActiveMs(state.question, receivedAt),
  };
}

/* ---------- Transitions ---------- */

export function startTimers(input: {
  settings: PulseTimerSettings;
  slide: PulseSlide | null;
  now: number;
}): PulseTimerState {
  const { overallMs, questionMs } = resolveTimerDurations(
    input.settings,
    input.slide,
  );
  return {
    generation: 1,
    slideId: input.slide?.slideId ?? null,
    overall: overallMs ? startClock(overallMs, input.now, false) : null,
    question: questionMs ? startClock(questionMs, input.now, false) : null,
    questionLocked: false,
    overallLocked: false,
    pausedAt: null,
    lastPause: null,
    stopped: false,
  };
}

/**
 * Moves to another slide: a new generation and question clock, with the overall
 * clock (and any pause) carried over unchanged. Due expiries are applied first.
 */
export function changeSlide(
  previous: PulseTimerState,
  input: {
    settings: PulseTimerSettings;
    slide: PulseSlide | null;
    now: number;
  },
): PulseTimerState {
  const state = settle(previous, input.now).state;
  const { questionMs } = resolveTimerDurations(input.settings, input.slide);
  const paused = state.pausedAt !== null;
  const locked = state.overallLocked || state.stopped;
  return {
    ...state,
    generation: state.generation + 1,
    slideId: input.slide?.slideId ?? null,
    question:
      questionMs && !locked ? startClock(questionMs, input.now, paused) : null,
    questionLocked: locked,
  };
}

/**
 * Applies every expiry that is due at `now`, using the boundary rule. Overall
 * expiry locks the quiz; question expiry locks the current question only. If
 * both are due together, both locks hold, and the overall lock is never undone.
 */
export function settle(
  state: PulseTimerState,
  now: number,
): { state: PulseTimerState; expired: PulseTimerKind[] } {
  if (state.stopped || state.pausedAt !== null) return { state, expired: [] };
  const expired: PulseTimerKind[] = [];
  let next = state;
  const due = (clock: PulseClock | null) =>
    isRunning(clock) && !isBeforeDeadline(now, clock.deadlineAt);
  if (due(state.question)) {
    expired.push("question");
    next = {
      ...next,
      question: { ...state.question!, endedAt: state.question!.deadlineAt },
      questionLocked: true,
    };
  }
  if (due(state.overall)) {
    expired.push("overall");
    next = {
      ...next,
      overall: { ...state.overall!, endedAt: state.overall!.deadlineAt },
      overallLocked: true,
      questionLocked: true,
    };
  }
  return { state: next, expired };
}

/** Freezes both clocks at the same server time. A repeated pause changes nothing. */
export function pauseTimers(
  previous: PulseTimerState,
  now: number,
): PulseTimerState {
  const state = settle(previous, now).state;
  if (state.pausedAt !== null || state.stopped || state.overallLocked)
    return state;
  const freeze = (clock: PulseClock | null): PulseClock | null =>
    isRunning(clock)
      ? {
          ...clock,
          deadlineAt: null,
          remainingMs: Math.max(0, clock.deadlineAt! - now),
        }
      : clock;
  return {
    ...state,
    overall: freeze(state.overall),
    question: freeze(state.question),
    pausedAt: now,
  };
}

/**
 * Derives new deadlines from the frozen remaining times. A repeated resume
 * changes nothing, so it can never extend a timer.
 */
export function resumeTimers(
  state: PulseTimerState,
  now: number,
): PulseTimerState {
  if (state.pausedAt === null || state.stopped) return state;
  const thaw = (clock: PulseClock | null): PulseClock | null =>
    clock && clock.endedAt === null && clock.deadlineAt === null
      ? {
          ...clock,
          deadlineAt: now + (clock.remainingMs ?? 0),
          remainingMs: null,
        }
      : clock;
  return {
    ...state,
    overall: thaw(state.overall),
    question: thaw(state.question),
    pausedAt: null,
    lastPause: { from: state.pausedAt, to: now },
  };
}

/** Manual closure of the current question by the presenter. */
export function closeQuestion(
  previous: PulseTimerState,
  now: number,
): PulseTimerState {
  const state = settle(previous, now).state;
  if (state.questionLocked) return state;
  const question = state.question;
  return {
    ...state,
    questionLocked: true,
    question:
      question && question.endedAt === null
        ? {
            ...question,
            endedAt: now,
            remainingMs: remainingActiveMs(question, now),
          }
        : question,
  };
}

/** Completion: stop every clock. Scheduled work is cleared by the service. */
export function stopTimers(
  previous: PulseTimerState,
  now: number,
): PulseTimerState {
  const state = settle(previous, now).state;
  const end = (clock: PulseClock | null): PulseClock | null =>
    clock && clock.endedAt === null
      ? { ...clock, endedAt: now, remainingMs: remainingActiveMs(clock, now) }
      : clock;
  return {
    ...state,
    overall: end(state.overall),
    question: end(state.question),
    questionLocked: true,
    stopped: true,
  };
}

/**
 * Applies a wake-up only if it still matches the current state: the same
 * slide, generation and deadline, not paused, and actually due. Anything else
 * (a callback from before a pause, navigation or completion) returns null.
 */
export function applyWake(
  state: PulseTimerState,
  wake: Omit<PulseTimerWake, "quizId">,
  now: number,
): { state: PulseTimerState; expired: PulseTimerKind[] } | null {
  const clock = wake.kind === "question" ? state.question : state.overall;
  if (
    state.stopped ||
    state.pausedAt !== null ||
    (wake.kind === "question" &&
      (wake.generation !== state.generation ||
        wake.slideId !== state.slideId)) ||
    !isRunning(clock) ||
    clock.deadlineAt !== wake.deadlineAt ||
    isBeforeDeadline(now, clock.deadlineAt)
  )
    return null;
  return settle(state, now);
}

/** Wake-ups the current state needs: one per running clock. */
export function pendingWakes(
  quizId: string,
  state: PulseTimerState | null | undefined,
): PulseTimerWake[] {
  if (!state || state.stopped || state.pausedAt !== null) return [];
  const wakes: PulseTimerWake[] = [];
  for (const kind of ["question", "overall"] as const) {
    const clock = state[kind];
    if (!isRunning(clock)) continue;
    if (kind === "question" && state.questionLocked) continue;
    wakes.push({
      quizId,
      kind,
      generation: state.generation,
      slideId: state.slideId,
      deadlineAt: clock.deadlineAt!,
    });
  }
  return wakes;
}

/* ---------- Status and eligibility ---------- */

/** Live status implied by the timers, for a quiz that is live, paused or locked. */
export function timerQuizStatus(
  state: PulseTimerState,
): "live" | "paused" | "interaction_locked" {
  if (state.overallLocked) return "interaction_locked";
  return state.pausedAt !== null ? "paused" : "live";
}

export type PulseInteractionDecision =
  "open" | "paused" | "closed" | "slide_changed" | "expired";

/**
 * Whether an interaction received at `receivedAt` may be accepted, judged
 * against the authoritative state inside the same atomic commit as the write.
 * Order: paused, quiz not live, wrong slide or generation, locked, deadline.
 * Matches 5.3's answer-window order and errors.
 */
export function checkInteraction(
  input: {
    status: string;
    timer: PulseTimerState | null | undefined;
    activeSlideId?: string | null;
  },
  attempt: { slideId: string; generation?: number; receivedAt: number },
): PulseInteractionDecision {
  const { timer, status } = input;
  const pausedAtReceipt =
    !!timer?.lastPause &&
    attempt.receivedAt >= timer.lastPause.from &&
    attempt.receivedAt < timer.lastPause.to;
  if (status === "paused" || timer?.pausedAt != null || pausedAtReceipt)
    return "paused";
  if (status !== "live" || !timer || timer.stopped) return "closed";
  if (
    timer.slideId !== attempt.slideId ||
    (input.activeSlideId != null && input.activeSlideId !== attempt.slideId) ||
    (attempt.generation !== undefined &&
      attempt.generation !== timer.generation)
  )
    return "slide_changed";
  if (timer.questionLocked || timer.overallLocked) return "closed";
  if (
    !isBeforeDeadline(attempt.receivedAt, timer.question?.deadlineAt) ||
    !isBeforeDeadline(attempt.receivedAt, timer.overall?.deadlineAt)
  )
    return "expired";
  return "open";
}

/**
 * The fields 5.3's answer window takes from the timer, so the window can be
 * refreshed with a spread after every timer transition.
 */
export function answerWindowTiming(state: PulseTimerState) {
  return {
    generation: state.generation,
    paused: state.pausedAt !== null,
    responsesOpen: !state.questionLocked && !state.overallLocked,
    questionDeadlineAt:
      state.question?.endedAt === null
        ? (state.question?.deadlineAt ?? null)
        : null,
    overallDeadlineAt:
      state.overall?.endedAt === null
        ? (state.overall?.deadlineAt ?? null)
        : null,
    questionDurationMs: state.question?.durationMs ?? null,
  };
}

/* ---------- Client projection ---------- */

export type PulseClockProjection = {
  durationMs: number;
  deadlineAt: number | null;
  remainingMs: number | null;
  ended: boolean;
};

export type PulseTimerProjection = {
  generation: number;
  slideId: string | null;
  paused: boolean;
  questionLocked: boolean;
  overallLocked: boolean;
  question: PulseClockProjection | null;
  overall: PulseClockProjection | null;
};

/**
 * What clients receive in snapshots and timer updates. Running clocks carry the
 * absolute deadline (compare with the message's `serverTime` to correct for the
 * client's clock); paused or ended clocks carry the remaining time.
 */
export function projectTimer(
  state: PulseTimerState | null | undefined,
): PulseTimerProjection | null {
  if (!state) return null;
  const clock = (value: PulseClock | null): PulseClockProjection | null =>
    value && {
      durationMs: value.durationMs,
      deadlineAt: value.endedAt === null ? value.deadlineAt : null,
      remainingMs: value.endedAt === null ? value.remainingMs : 0,
      ended: value.endedAt !== null,
    };
  return {
    generation: state.generation,
    slideId: state.slideId,
    paused: state.pausedAt !== null,
    questionLocked: state.questionLocked,
    overallLocked: state.overallLocked,
    question: clock(state.question),
    overall: clock(state.overall),
  };
}
