import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { getRedis } from "@/lib/redis";
import { PULSE_TEST_ACTORS } from "@/lib/pulse/realtime/fixtures";
import { createPulseLiveState } from "@/lib/pulse/realtime/liveState";
import { projectSnapshot } from "@/lib/pulse/realtime/projector";
import { createPulseTimerScheduler } from "@/lib/pulse/timers/scheduler";
import {
  createLiveStateTimerAdapter,
  createPulseTimerService,
} from "@/lib/pulse/timers/timerService";
import { isBeforeDeadline } from "@/lib/pulse/timers/timerState";
import { mcq, T0, timerSettings } from "../utils/pulseTimers";

const S = 1000;
const prefix = "pulse:test-timers:" + randomUUID();
const presenter = PULSE_TEST_ACTORS.H;

afterEach(async () => {
  const redis = await getRedis();
  const keys = await redis.keys(prefix + ":*");
  if (keys.length) await redis.del(keys);
});

/**
 * Two independent live-state instances share the isolated Redis keys, so
 * their commits really race through 4.3's compare-and-swap instead of being
 * ordered by one process queue.
 */
function setup(now: () => number) {
  const events: { type: string; version: number }[] = [];
  const expired: string[] = [];
  const services = [0, 1].map(() => {
    const liveState = createPulseLiveState({
      keyPrefix: prefix,
      deliverEvent: (event) => events.push(event),
      requireSnapshot: () => {},
      now,
    });
    return {
      liveState,
      service: createPulseTimerService({
        state: createLiveStateTimerAdapter(liveState, { attempts: 50 }),
        // Wake-ups are fired by the test, not by real timers.
        scheduler: createPulseTimerScheduler({
          now,
          setTimer: () => 0,
          clearTimer: () => {},
        }),
        now,
        canControl: async ({ actor }) => actor.id === presenter.id,
        onExpired: ({ kind }) => void expired.push(kind),
      }),
    };
  });
  return { services, events, expired };
}

const dummyAnswer = (receivedAt: number, n: number) => ({
  actor: { ...PULSE_TEST_ACTORS.P1, id: `P${n}` },
  command: "test.answer",
  slideId: "q1",
  generation: 1,
  receivedAt,
  apply: (source: { counter?: number }) => {
    const value = (source.counter ?? 0) + 1;
    return {
      patch: { counter: value },
      event: {
        type: "counter.incremented",
        audience: "base" as const,
        payload: { value, delta: 1 },
      },
      result: { value },
    };
  },
});

describe("Pulse 5.2 timers on the Redis live state", () => {
  it("races pause, expiry and submissions at the deadline without losing or double-counting", async () => {
    for (let round = 0; round < 5; round++) {
      let now = T0;
      const quizId = `quiz-${randomUUID()}`;
      const { services, events, expired } = setup(() => now);
      const [a, b] = services;
      await a.liveState.initialize(quizId, {
        status: "live",
        activeSlideId: "q1",
        counter: 0,
      });
      await a.service.start({
        quizId,
        settings: timerSettings(),
        slide: mcq("q1", 20),
      });
      const deadline = T0 + 20 * S;
      now = deadline;

      const attempts = Array.from({ length: 30 }, (_, n) => ({
        n,
        receivedAt:
          n % 3 === 0 ? deadline : n % 3 === 1 ? deadline - 1 : deadline + 1,
      }));
      const results = await Promise.all([
        a.service.handleWake({
          quizId,
          kind: "question",
          generation: 1,
          slideId: "q1",
          deadlineAt: deadline,
        }),
        b.service.pause({ quizId, actor: presenter }),
        a.service.handleWake({
          quizId,
          kind: "question",
          generation: 1,
          slideId: "q1",
          deadlineAt: deadline,
        }),
        ...attempts.map(({ n, receivedAt }) =>
          (n % 2 ? a : b).service
            .commitInteraction({ quizId, ...dummyAnswer(receivedAt, n) })
            .then((result) => ({ ...result, receivedAt })),
        ),
      ]);
      const answers = results.slice(3) as { ok: boolean; receivedAt: number }[];
      const accepted = answers.filter((answer) => answer.ok);

      const state = await a.liveState.loadQuizState(quizId);
      // Every accepted answer was in time, and each is counted exactly once.
      expect(
        accepted.every((answer) =>
          isBeforeDeadline(answer.receivedAt, deadline),
        ),
      ).toBe(true);
      expect(state?.counter).toBe(accepted.length);
      expect(
        events.filter((event) => event.type === "counter.incremented"),
      ).toHaveLength(accepted.length);
      // Pause and expiry agree whichever committed first: question locked, quiz paused,
      // overall clock frozen with the full 40 s left, and the expiry reported once.
      expect(state).toMatchObject({
        status: "paused",
        timer: {
          questionLocked: true,
          overallLocked: false,
          pausedAt: deadline,
          overall: { remainingMs: 40 * S, deadlineAt: null },
        },
      });
      expect(expired).toEqual(["question"]);
      // Versions are contiguous: no write was lost or applied twice.
      const versions = events
        .map((event) => event.version)
        .sort((x, y) => x - y);
      expect(versions).toEqual(versions.map((_, i) => i + 1));
      expect(state?.version).toBe(events.length);
    }
  });

  it("serves the remaining time to a reconnecting client from Redis", async () => {
    let now = T0;
    const quizId = `quiz-${randomUUID()}`;
    const [{ liveState, service }] = setup(() => now).services;
    await liveState.initialize(quizId, { status: "live", activeSlideId: "q1" });
    await service.start({
      quizId,
      settings: timerSettings(),
      slide: mcq("q1", 20),
    });
    now += 7 * S;
    await service.pause({ quizId, actor: presenter });
    now += 45 * S;

    const source = await liveState.loadQuizState(quizId);
    const snapshot = projectSnapshot(
      { quizId, actor: PULSE_TEST_ACTORS.P1, isPresenter: false },
      source!,
    );
    expect(snapshot.quiz.status).toBe("paused");
    expect(snapshot.state?.timer).toEqual({
      generation: 1,
      slideId: "q1",
      paused: true,
      questionLocked: false,
      overallLocked: false,
      question: {
        durationMs: 20 * S,
        deadlineAt: null,
        remainingMs: 13 * S,
        ended: false,
      },
      overall: {
        durationMs: 60 * S,
        deadlineAt: null,
        remainingMs: 53 * S,
        ended: false,
      },
    });
  });
});
