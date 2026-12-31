import type { PulseSlide } from "@/lib/pulse/deckSchemas";
import { pulseSlideSchema } from "@/lib/pulse/deckSchemas";
import type { PulseChange } from "@/lib/pulse/realtime/liveState";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import { createPulseTimerScheduler } from "@/lib/pulse/timers/scheduler";
import type { PulseTimerStateAdapter } from "@/lib/pulse/timers/timerService";
import type { PulseTimerSettings } from "@/lib/pulse/timers/timerState";

export const T0 = Date.UTC(2026, 11, 28, 10, 0, 0);

export function timerSettings(
  timer: Partial<PulseTimerSettings["timer"]> = {},
): PulseTimerSettings {
  return {
    timer: {
      overallEnabled: true,
      overallDurationSeconds: 60,
      perQuestionEnabled: true,
      ...timer,
    },
  };
}

export function mcq(slideId: string, timerSeconds: number | null): PulseSlide {
  return pulseSlideSchema.parse({
    slideId,
    order: 0,
    type: "mcq",
    content: {
      text: "Question",
      options: ["A", "B"],
      correctOptions: [0],
      timerSeconds,
    },
  });
}

export function info(slideId: string): PulseSlide {
  return pulseSlideSchema.parse({
    slideId,
    order: 0,
    type: "info",
    content: { markdown: "Welcome" },
  });
}

/**
 * A controllable clock with timer callbacks. `advance` moves time forward and
 * runs every callback that has become due, in deadline order, awaiting each.
 */
export function createFakeClock(start = T0) {
  let current = start;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => current,
    setTimer(run: () => void, delayMs: number) {
      const id = ++seq;
      timers.set(id, { at: current + delayMs, run });
      return id;
    },
    clearTimer(handle: unknown) {
      timers.delete(handle as number);
    },
    async advance(ms: number) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        current = Math.max(current, due[1].at);
        due[1].run();
        // Callbacks start async work on in-memory adapters; let it finish.
        await new Promise((resolve) => setImmediate(resolve));
      }
      current = target;
    },
    pendingCount: () => timers.size,
  };
}

export function fakeScheduler(clock: ReturnType<typeof createFakeClock>) {
  return createPulseTimerScheduler({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
}

/**
 * In-memory stand-in for 4.3's live state: applies each reducer atomically and
 * records every committed change, so tests can assert exactly what was written.
 */
export function createRecordingTimerAdapter(
  initial: Record<string, Omit<PulseSourceQuizState, "quizId" | "serverTime">>,
  now: () => number,
) {
  const states = new Map(
    Object.entries(initial).map(([quizId, state]) => [quizId, { ...state }]),
  );
  const commits: { quizId: string; command: string; change: PulseChange }[] =
    [];
  const adapter: PulseTimerStateAdapter = {
    async read(quizId) {
      const state = states.get(quizId);
      return state
        ? { ...state, quizId, serverTime: new Date(now()).toISOString() }
        : null;
    },
    async commit(input, reduce) {
      const current = await adapter.read(input.quizId);
      if (!current) return { ok: false, reason: "not_found" };
      const change = reduce(structuredClone(current));
      if (!change) return { ok: false, reason: "rejected" };
      const version = current.version + 1;
      states.set(input.quizId, {
        ...states.get(input.quizId)!,
        ...change.patch,
        version,
      });
      commits.push({ quizId: input.quizId, command: input.command, change });
      return { ok: true, version };
    },
  };
  return {
    adapter,
    commits,
    state: (quizId: string) => states.get(quizId),
  };
}
