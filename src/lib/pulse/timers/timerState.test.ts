import { describe, expect, it } from "vitest";

import {
  answerWindowTiming,
  applyWake,
  changeSlide,
  checkInteraction,
  closeQuestion,
  isBeforeDeadline,
  pauseTimers,
  pendingWakes,
  projectTimer,
  questionTiming,
  resolveTimerDurations,
  resumeTimers,
  settle,
  startTimers,
  stopTimers,
  timerQuizStatus,
} from "@/lib/pulse/timers/timerState";
import {
  info,
  mcq,
  T0,
  timerSettings,
} from "../../../../tests/utils/pulseTimers";

const S = 1000;

describe("deadline boundary rule", () => {
  it("is half-open: before is in time, exactly at and after are late", () => {
    expect(isBeforeDeadline(T0 - 1, T0)).toBe(true);
    expect(isBeforeDeadline(T0, T0)).toBe(false);
    expect(isBeforeDeadline(T0 + 1, T0)).toBe(false);
    expect(isBeforeDeadline(T0 + 1e9, null)).toBe(true);
  });
});

describe("timer configurations", () => {
  it("resolves overall-only, question-only, combined and untimed set-ups", () => {
    const timed = mcq("q1", 20);
    expect(resolveTimerDurations(timerSettings(), timed)).toEqual({
      overallMs: 60 * S,
      questionMs: 20 * S,
    });
    expect(
      resolveTimerDurations(
        timerSettings({ perQuestionEnabled: false }),
        timed,
      ),
    ).toEqual({ overallMs: 60 * S, questionMs: null });
    expect(
      resolveTimerDurations(timerSettings({ overallEnabled: false }), timed),
    ).toEqual({ overallMs: null, questionMs: 20 * S });
    expect(
      resolveTimerDurations(
        timerSettings({ overallEnabled: false }),
        mcq("q2", null),
      ),
    ).toEqual({ overallMs: null, questionMs: null });
  });

  it("never creates a question timer for information slides or untimed questions", () => {
    for (const slide of [info("i1"), mcq("q1", null), null]) {
      const state = startTimers({ settings: timerSettings(), slide, now: T0 });
      expect(state.question).toBeNull();
      expect(state.overall?.deadlineAt).toBe(T0 + 60 * S);
      expect(pendingWakes("quiz", state).map((wake) => wake.kind)).toEqual([
        "overall",
      ]);
    }
    const untimed = startTimers({
      settings: timerSettings({ overallEnabled: false }),
      slide: mcq("q1", null),
      now: T0,
    });
    expect(untimed.overall).toBeNull();
    expect(pendingWakes("quiz", untimed)).toEqual([]);
    expect(
      checkInteraction(
        { status: "live", timer: untimed },
        { slideId: "q1", receivedAt: T0 + 1e9 },
      ),
    ).toBe("open");
  });
});

describe("pause and resume", () => {
  it("matches the issue example: pause at 8 s, resume 30 s later, expire 12 s after", () => {
    let state = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    state = pauseTimers(state, T0 + 8 * S);
    expect(state.question).toMatchObject({
      deadlineAt: null,
      remainingMs: 12 * S,
    });
    expect(state.overall).toMatchObject({
      deadlineAt: null,
      remainingMs: 52 * S,
    });
    const staleWake = {
      kind: "question" as const,
      generation: 1,
      slideId: "q1",
      deadlineAt: T0 + 20 * S,
    };
    state = resumeTimers(state, T0 + 38 * S);
    expect(state.question?.deadlineAt).toBe(T0 + 50 * S);
    expect(state.overall?.deadlineAt).toBe(T0 + 90 * S);
    expect(questionTiming(state, T0 + 38 * S)).toEqual({
      effectiveDurationMs: 20 * S,
      remainingActiveMs: 12 * S,
    });
    // The callback scheduled before the pause has no effect.
    expect(applyWake(state, staleWake, T0 + 38 * S)).toBeNull();
    expect(applyWake(state, staleWake, T0 + 49 * S)).toBeNull();

    const wake = { ...staleWake, deadlineAt: T0 + 50 * S };
    expect(applyWake(state, wake, T0 + 50 * S - 1)).toBeNull();
    const expired = applyWake(state, wake, T0 + 50 * S)!;
    expect(expired.expired).toEqual(["question"]);
    expect(expired.state.questionLocked).toBe(true);
    // Only the question locks: the quiz stays live for the presenter to reveal.
    expect(expired.state.overallLocked).toBe(false);
    expect(timerQuizStatus(expired.state)).toBe("live");
    expect(expired.state.overall?.deadlineAt).toBe(T0 + 90 * S);
  });

  it("ignores repeated pauses and resumes, so they never extend a timer", () => {
    const start = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    const paused = pauseTimers(start, T0 + 5 * S);
    expect(pauseTimers(paused, T0 + 9 * S)).toBe(paused);
    const resumed = resumeTimers(paused, T0 + 10 * S);
    expect(resumeTimers(resumed, T0 + 15 * S)).toBe(resumed);
    expect(resumed.question?.deadlineAt).toBe(T0 + 25 * S);

    // Many short pauses lose exactly the paused time and nothing more.
    let state = start;
    for (let i = 0; i < 5; i++) {
      state = pauseTimers(state, T0 + (i * 3 + 1) * S);
      state = resumeTimers(state, T0 + (i * 3 + 3) * S);
    }
    expect(state.question?.deadlineAt).toBe(T0 + 30 * S);
    expect(state.overall?.deadlineAt).toBe(T0 + 70 * S);
  });

  it("applies an expiry that was already due before freezing", () => {
    const start = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    const paused = pauseTimers(start, T0 + 20 * S);
    expect(paused.questionLocked).toBe(true);
    expect(paused.overall?.remainingMs).toBe(40 * S);
    expect(resumeTimers(paused, T0 + 30 * S).questionLocked).toBe(true);
  });
});

describe("expiry", () => {
  it("keeps the overall lock when both clocks expire together", () => {
    const state = startTimers({
      settings: timerSettings({ overallDurationSeconds: 20 }),
      slide: mcq("q1", 20),
      now: T0,
    });
    const { state: settled, expired } = settle(state, T0 + 20 * S);
    expect(expired).toEqual(["question", "overall"]);
    expect(settled).toMatchObject({
      questionLocked: true,
      overallLocked: true,
    });
    expect(timerQuizStatus(settled)).toBe("interaction_locked");
    // Locked quizzes neither pause nor reopen on navigation.
    expect(pauseTimers(settled, T0 + 21 * S)).toBe(settled);
    const next = changeSlide(settled, {
      settings: timerSettings(),
      slide: mcq("q2", 10),
      now: T0 + 22 * S,
    });
    expect(next).toMatchObject({
      overallLocked: true,
      questionLocked: true,
      question: null,
    });
  });

  it("ignores wakes from a previous slide, a stopped quiz or a closed question", () => {
    const state = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    const wake = {
      kind: "question" as const,
      generation: 1,
      slideId: "q1",
      deadlineAt: T0 + 20 * S,
    };
    const moved = changeSlide(state, {
      settings: timerSettings(),
      slide: mcq("q2", 10),
      now: T0 + 5 * S,
    });
    expect(applyWake(moved, wake, T0 + 20 * S)).toBeNull();
    expect(
      applyWake(stopTimers(state, T0 + 5 * S), wake, T0 + 20 * S),
    ).toBeNull();
    expect(
      applyWake(closeQuestion(state, T0 + 5 * S), wake, T0 + 20 * S),
    ).toBeNull();
  });
});

describe("slide changes, closure and completion", () => {
  it("keeps the overall deadline and starts each question clock fresh", () => {
    const state = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    const next = changeSlide(state, {
      settings: timerSettings(),
      slide: info("i1"),
      now: T0 + 7 * S,
    });
    expect(next).toMatchObject({
      generation: 2,
      slideId: "i1",
      question: null,
    });
    expect(next.overall).toEqual(state.overall);
    const third = changeSlide(next, {
      settings: timerSettings(),
      slide: mcq("q2", 15),
      now: T0 + 9 * S,
    });
    expect(third.question?.deadlineAt).toBe(T0 + 24 * S);
    expect(third.overall?.deadlineAt).toBe(T0 + 60 * S);
  });

  it("starts the next question paused when navigating during a pause", () => {
    const paused = pauseTimers(
      startTimers({ settings: timerSettings(), slide: mcq("q1", 20), now: T0 }),
      T0 + 4 * S,
    );
    const next = changeSlide(paused, {
      settings: timerSettings(),
      slide: mcq("q2", 15),
      now: T0 + 30 * S,
    });
    expect(next.question).toMatchObject({
      deadlineAt: null,
      remainingMs: 15 * S,
    });
    expect(next.overall?.remainingMs).toBe(56 * S);
    const resumed = resumeTimers(next, T0 + 40 * S);
    expect(resumed.question?.deadlineAt).toBe(T0 + 55 * S);
    expect(resumed.overall?.deadlineAt).toBe(T0 + 96 * S);
  });

  it("locks on manual closure and stops every clock on completion", () => {
    const state = startTimers({
      settings: timerSettings(),
      slide: mcq("q1", 20),
      now: T0,
    });
    const closed = closeQuestion(state, T0 + 6 * S);
    expect(closed.questionLocked).toBe(true);
    expect(pendingWakes("quiz", closed).map((wake) => wake.kind)).toEqual([
      "overall",
    ]);
    // The original deadline is kept, so scoring of earlier answers is unaffected.
    expect(questionTiming(closed, T0 + 2 * S)?.remainingActiveMs).toBe(18 * S);
    const stopped = stopTimers(closed, T0 + 8 * S);
    expect(stopped.stopped).toBe(true);
    expect(pendingWakes("quiz", stopped)).toEqual([]);
    expect(projectTimer(stopped)?.overall).toEqual({
      durationMs: 60 * S,
      deadlineAt: null,
      remainingMs: 0,
      ended: true,
    });
  });
});

describe("interaction eligibility", () => {
  const live = startTimers({
    settings: timerSettings(),
    slide: mcq("q1", 20),
    now: T0,
  });
  const check = (
    timer: typeof live,
    receivedAt: number,
    extra: { status?: string; slideId?: string; generation?: number } = {},
  ) =>
    checkInteraction(
      { status: extra.status ?? "live", timer },
      {
        slideId: extra.slideId ?? "q1",
        generation: extra.generation,
        receivedAt,
      },
    );

  it("accepts just before the deadline and rejects exactly at and after it", () => {
    expect(check(live, T0 + 20 * S - 1)).toBe("open");
    expect(check(live, T0 + 20 * S)).toBe("expired");
    expect(check(live, T0 + 20 * S + 1)).toBe("expired");
  });

  it("rejects paused, stale, locked and non-live attempts", () => {
    const paused = pauseTimers(live, T0 + 5 * S);
    expect(check(paused, T0 + 4 * S, { status: "paused" })).toBe("paused");
    // Received during a pause that ended before the commit: still refused.
    const resumed = resumeTimers(paused, T0 + 9 * S);
    expect(check(resumed, T0 + 6 * S)).toBe("paused");
    expect(check(resumed, T0 + 9 * S)).toBe("open");
    expect(check(live, T0, { slideId: "q2" })).toBe("slide_changed");
    expect(check(live, T0, { generation: 2 })).toBe("slide_changed");
    expect(check(closeQuestion(live, T0 + S), T0 + 2 * S)).toBe("closed");
    expect(check(live, T0, { status: "interaction_locked" })).toBe("closed");
    expect(check(live, T0, { status: "completed" })).toBe("closed");
  });

  it("exposes the fields 5.3's answer window takes from the timer", () => {
    expect(answerWindowTiming(live)).toEqual({
      generation: 1,
      paused: false,
      responsesOpen: true,
      questionDeadlineAt: T0 + 20 * S,
      overallDeadlineAt: T0 + 60 * S,
      questionDurationMs: 20 * S,
    });
    expect(answerWindowTiming(pauseTimers(live, T0 + S))).toMatchObject({
      paused: true,
      questionDeadlineAt: null,
      overallDeadlineAt: null,
    });
  });
});
