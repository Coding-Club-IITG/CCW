import { describe, expect, it, vi } from "vitest";

import { PULSE_TEST_ACTORS } from "@/lib/pulse/realtime/fixtures";
import { projectSnapshot } from "@/lib/pulse/realtime/projector";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import { createPulseTimerService } from "@/lib/pulse/timers/timerService";
import type { PulseTimerWake } from "@/lib/pulse/timers/timerState";
import {
  createFakeClock,
  createRecordingTimerAdapter,
  fakeScheduler,
  info,
  mcq,
  T0,
  timerSettings,
} from "../../../../tests/utils/pulseTimers";

const S = 1000;
const QUIZ = "quiz-timers";
const presenter = PULSE_TEST_ACTORS.H;
const cohost = { ...PULSE_TEST_ACTORS.H, id: "H2", role: "cohost" as const };
const participant = PULSE_TEST_ACTORS.P1;

function harness(
  settings = timerSettings(),
  status: "live" | "lobby_open" = "live",
) {
  const clock = createFakeClock();
  const recording = createRecordingTimerAdapter(
    { [QUIZ]: { version: 0, status, activeSlideId: "q1", counter: 0 } },
    clock.now,
  );
  const scheduler = fakeScheduler(clock);
  const onExpired = vi.fn();
  const canControl = vi.fn(
    async ({ actor }: { actor: { id: string } }) => actor.id === presenter.id,
  );
  const service = createPulseTimerService({
    state: recording.adapter,
    scheduler,
    now: clock.now,
    canControl,
    onExpired,
  });
  const start = (slide = mcq("q1", 20)) =>
    service.start({ quizId: QUIZ, settings, slide });
  // A dummy answer write that goes through the 5.3 rule.
  const submit = (
    receivedAt = clock.now(),
    slideId = "q1",
    generation?: number,
  ) =>
    service.commitInteraction({
      quizId: QUIZ,
      actor: participant,
      command: "test.answer",
      slideId,
      generation,
      receivedAt,
      apply: (source, timing) => {
        const value = (source.counter ?? 0) + 1;
        return {
          patch: { counter: value },
          event: {
            type: "counter.incremented",
            audience: "base",
            payload: { value, delta: 1 },
          },
          result: {
            value,
            remainingActiveMs: timing?.remainingActiveMs ?? null,
          },
        };
      },
    });
  return {
    clock,
    recording,
    scheduler,
    service,
    onExpired,
    canControl,
    start,
    submit,
  };
}

describe("Pulse timer service", () => {
  it("runs the issue's example end to end", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(8 * S);
    expect(
      await t.service.pause({ quizId: QUIZ, actor: presenter }),
    ).toMatchObject({
      ok: true,
      changed: true,
      status: "paused",
    });
    expect(t.scheduler.pending(QUIZ)).toEqual([]);
    await t.clock.advance(30 * S);
    const resumed = await t.service.resume({ quizId: QUIZ, actor: presenter });
    expect(resumed).toMatchObject({
      ok: true,
      status: "live",
      timer: {
        question: { deadlineAt: T0 + 50 * S, durationMs: 20 * S },
        overall: { deadlineAt: T0 + 90 * S },
      },
    });

    // The callback from before the pause is only a wake-up: no effect.
    const commits = t.recording.commits.length;
    const stale: PulseTimerWake = {
      quizId: QUIZ,
      kind: "question",
      generation: 1,
      slideId: "q1",
      deadlineAt: T0 + 20 * S,
    };
    expect(await t.service.handleWake(stale)).toMatchObject({
      ok: true,
      changed: false,
    });
    expect(t.recording.commits).toHaveLength(commits);

    await t.clock.advance(12 * S - 1);
    expect(t.recording.state(QUIZ)?.timer?.questionLocked).toBe(false);
    await t.clock.advance(1);
    expect(t.recording.state(QUIZ)).toMatchObject({
      status: "live",
      timer: { questionLocked: true, overallLocked: false },
    });
    expect(t.onExpired).toHaveBeenCalledOnce();
    expect(t.onExpired).toHaveBeenCalledWith({
      quizId: QUIZ,
      kind: "question",
      slideId: "q1",
      generation: 1,
    });
    // The presenter keeps control: the quiz is still live, only the question is locked.
    expect((await t.submit()).ok).toBe(false);
  });

  it("reports an expiry applied by a pause that lands exactly at the deadline", async () => {
    const t = harness();
    await t.start();
    t.scheduler.cancel(QUIZ); // the wake-up is late
    await t.clock.advance(20 * S);
    expect(
      await t.service.pause({ quizId: QUIZ, actor: presenter }),
    ).toMatchObject({
      ok: true,
      status: "paused",
      expired: ["question"],
      timer: { questionLocked: true, overall: { remainingMs: 40 * S } },
    });
    expect(t.onExpired).toHaveBeenCalledExactlyOnceWith({
      quizId: QUIZ,
      kind: "question",
      slideId: "q1",
      generation: 1,
    });
    // Navigating away reports nothing more for the same question.
    await t.service.changeSlide({
      quizId: QUIZ,
      settings: timerSettings(),
      slide: mcq("q2", 10),
    });
    expect(t.onExpired).toHaveBeenCalledOnce();
  });

  it("only lets the presenter pause or resume, and repeats change nothing", async () => {
    const t = harness();
    await t.start();
    for (const actor of [cohost, participant])
      expect(await t.service.pause({ quizId: QUIZ, actor })).toEqual({
        ok: false,
        reason: "not_presenter",
      });
    expect(t.canControl).toHaveBeenCalledWith({ quizId: QUIZ, actor: cohost });
    await t.service.pause({ quizId: QUIZ, actor: presenter });
    const commits = t.recording.commits.length;
    await t.clock.advance(5 * S);
    expect(
      await t.service.pause({ quizId: QUIZ, actor: presenter }),
    ).toMatchObject({
      ok: true,
      changed: false,
    });
    await t.service.resume({ quizId: QUIZ, actor: presenter });
    expect(
      await t.service.resume({ quizId: QUIZ, actor: presenter }),
    ).toMatchObject({
      changed: false,
    });
    expect(t.recording.commits).toHaveLength(commits + 1);
    // Exactly the 5 paused seconds were added.
    expect(t.recording.state(QUIZ)?.timer?.question?.deadlineAt).toBe(
      T0 + 25 * S,
    );
  });

  it("publishes one update per transition and never ticks", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(19 * S);
    expect(t.recording.commits.map((c) => c.command)).toEqual(["timer.start"]);
    expect(t.recording.commits[0].change.event).toMatchObject({
      type: "quiz.timer.updated",
      audience: "base",
      payload: { status: "live", timer: { generation: 1, slideId: "q1" } },
    });
    expect(
      t.scheduler
        .pending(QUIZ)
        .map((wake) => wake.kind)
        .sort(),
    ).toEqual(["overall", "question"]);
  });

  it("locks the quiz on overall expiry without completing it", async () => {
    const t = harness(
      timerSettings({ overallDurationSeconds: 30, perQuestionEnabled: false }),
    );
    await t.start();
    await t.clock.advance(30 * S);
    expect(t.recording.state(QUIZ)).toMatchObject({
      status: "interaction_locked",
      timer: { overallLocked: true, stopped: false },
    });
    expect(await t.submit(T0 + 29 * S)).toEqual({
      ok: false,
      reason: "closed",
    });
    // Pause is refused once locked; reveal and completion stay with the presenter.
    expect(await t.service.pause({ quizId: QUIZ, actor: presenter })).toEqual({
      ok: false,
      reason: "not_running",
    });
    expect(await t.service.complete({ quizId: QUIZ })).toMatchObject({
      ok: true,
      status: "interaction_locked",
      timer: { overall: { ended: true } },
    });
  });

  it("keeps the overall lock when both clocks expire at the same instant", async () => {
    const t = harness(timerSettings({ overallDurationSeconds: 20 }));
    await t.start();
    await t.clock.advance(20 * S);
    expect(t.recording.state(QUIZ)).toMatchObject({
      status: "interaction_locked",
      timer: { questionLocked: true, overallLocked: true },
    });
    expect(t.onExpired.mock.calls.map(([call]) => call.kind).sort()).toEqual([
      "overall",
      "question",
    ]);
  });

  it("changes slides, keeps the overall deadline and ignores the old slide's wake", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(5 * S);
    await t.service.changeSlide({
      quizId: QUIZ,
      settings: timerSettings(),
      slide: info("i1"),
    });
    expect(t.scheduler.pending(QUIZ).map((wake) => wake.kind)).toEqual([
      "overall",
    ]);
    await t.clock.advance(5 * S);
    await t.service.changeSlide({
      quizId: QUIZ,
      settings: timerSettings(),
      slide: mcq("q2", 10),
    });
    const timer = t.recording.state(QUIZ)?.timer;
    expect(timer).toMatchObject({ generation: 3, slideId: "q2" });
    expect(timer?.question?.deadlineAt).toBe(T0 + 20 * S);
    expect(timer?.overall?.deadlineAt).toBe(T0 + 60 * S);
    expect(
      await t.service.handleWake({
        quizId: QUIZ,
        kind: "question",
        generation: 1,
        slideId: "q1",
        deadlineAt: T0 + 20 * S,
      }),
    ).toMatchObject({ changed: false });
    expect(t.recording.state(QUIZ)?.timer?.questionLocked).toBe(false);
    // A request validated against the previous slide is refused.
    expect(await t.submit(t.clock.now(), "q1", 1)).toEqual({
      ok: false,
      reason: "slide_changed",
    });
  });

  it("closes a question manually and cancels its wake", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(3 * S);
    await t.service.close({ quizId: QUIZ, generation: 1 });
    expect(t.scheduler.pending(QUIZ).map((wake) => wake.kind)).toEqual([
      "overall",
    ]);
    // A closure aimed at an older generation is ignored.
    expect(
      await t.service.close({ quizId: QUIZ, generation: 0 }),
    ).toMatchObject({ changed: false });
    await t.clock.advance(20 * S);
    expect(t.onExpired).not.toHaveBeenCalled();
  });

  it("applies the boundary rule to submissions just before, at and after the deadline", async () => {
    const t = harness();
    await t.start();
    const accepted = await t.submit(T0 + 20 * S - 1);
    expect(accepted).toMatchObject({
      ok: true,
      result: { remainingActiveMs: 1 },
    });
    expect(await t.submit(T0 + 20 * S)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(await t.submit(T0 + 20 * S + 1)).toEqual({
      ok: false,
      reason: "expired",
    });
    expect(t.recording.state(QUIZ)?.counter).toBe(1);
  });

  it("refuses submissions while paused and scores without paused time", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(4 * S);
    await t.service.pause({ quizId: QUIZ, actor: presenter });
    expect(await t.submit()).toEqual({ ok: false, reason: "paused" });
    await t.clock.advance(100 * S);
    await t.service.resume({ quizId: QUIZ, actor: presenter });
    await t.clock.advance(6 * S);
    expect(await t.submit()).toMatchObject({
      ok: true,
      result: { remainingActiveMs: 10 * S },
    });
  });

  it("gives a reconnecting client the correct remaining time, even after a presenter disconnect", async () => {
    const t = harness();
    await t.start();
    await t.clock.advance(5 * S);
    await t.service.pause({ quizId: QUIZ, actor: presenter });
    await t.clock.advance(60 * S);
    // The presenter disconnects; timers keep their state until an explicit resume.
    const paused = await t.service.snapshot(QUIZ);
    expect(paused).toMatchObject({
      status: "paused",
      timer: {
        paused: true,
        question: { deadlineAt: null, remainingMs: 15 * S },
        overall: { remainingMs: 55 * S },
      },
    });
    await t.service.resume({ quizId: QUIZ, actor: presenter });
    await t.clock.advance(2 * S);
    const source = await t.recording.adapter.read(QUIZ);
    const viewer: PulseViewer = {
      actor: participant,
      quizId: QUIZ,
      isPresenter: false,
    };
    const snapshot = projectSnapshot(viewer, source!);
    const timer = snapshot.state?.timer as { question: { deadlineAt: number } };
    // The client derives 13 s left from the deadline and the snapshot's server time.
    expect(timer.question.deadlineAt - Date.parse(snapshot.serverTime)).toBe(
      13 * S,
    );
    expect(JSON.stringify(snapshot)).not.toContain("lastPause");
  });

  it("re-arms wake-ups after a restart and clears scheduled work on completion", async () => {
    const t = harness();
    await t.start();
    const restarted = createPulseTimerService({
      state: t.recording.adapter,
      scheduler: fakeScheduler(t.clock),
      now: t.clock.now,
      canControl: async () => true,
    });
    t.scheduler.cancel(QUIZ);
    await restarted.sync(QUIZ);
    await t.clock.advance(20 * S);
    expect(t.recording.state(QUIZ)?.timer?.questionLocked).toBe(true);

    await t.service.complete({ quizId: QUIZ });
    expect(t.scheduler.pending(QUIZ)).toEqual([]);
    const commits = t.recording.commits.length;
    expect(
      await t.service.handleWake({
        quizId: QUIZ,
        kind: "overall",
        generation: 1,
        slideId: "q1",
        deadlineAt: T0 + 60 * S,
      }),
    ).toMatchObject({ changed: false });
    await t.clock.advance(60 * S);
    expect(t.recording.commits).toHaveLength(commits);
    expect(t.recording.state(QUIZ)?.status).toBe("live");
  });

  it("does not start before the quiz is live, and starts only once", async () => {
    const early = harness(timerSettings(), "lobby_open");
    expect(await early.start()).toEqual({ ok: false, reason: "not_running" });
    const t = harness();
    await t.start();
    await t.clock.advance(10 * S);
    expect(await t.start()).toMatchObject({ changed: false });
    expect(t.recording.state(QUIZ)?.timer?.overall?.deadlineAt).toBe(
      T0 + 60 * S,
    );
  });
});
