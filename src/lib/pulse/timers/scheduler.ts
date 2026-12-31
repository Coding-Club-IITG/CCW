import type { PulseTimerWake } from "./timerState";

// setTimeout's limit (~24.8 days). A longer wait fires early, finds the clock not
// yet due and is scheduled again.
const MAX_DELAY_MS = 2_147_483_647;

type Handle = unknown;

export type PulseTimerScheduler = {
  /** Replaces every wake-up for the quiz. */
  replace(
    quizId: string,
    wakes: readonly PulseTimerWake[],
    fire: (wake: PulseTimerWake) => void,
  ): void;
  /** Clears all scheduled work for the quiz (pause, lock, completion). */
  cancel(quizId: string): void;
  pending(quizId: string): PulseTimerWake[];
};

/**
 * In-process wake-ups for the single Socket.IO process that owns a quiz. A wake
 * is only a signal: the timer service re-checks the slide, generation and
 * deadline before applying it, so a late or duplicate callback is harmless.
 */
export function createPulseTimerScheduler(
  options: {
    now?: () => number;
    setTimer?: (run: () => void, delayMs: number) => Handle;
    clearTimer?: (handle: Handle) => void;
  } = {},
): PulseTimerScheduler {
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((run: () => void, delayMs: number) => {
      const handle = setTimeout(run, delayMs);
      handle.unref?.();
      return handle;
    });
  const clearTimer =
    options.clearTimer ??
    ((handle: Handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const scheduled = new Map<
    string,
    { wake: PulseTimerWake; handle: Handle }[]
  >();

  function cancel(quizId: string) {
    for (const entry of scheduled.get(quizId) ?? []) clearTimer(entry.handle);
    scheduled.delete(quizId);
  }

  return {
    replace(quizId, wakes, fire) {
      cancel(quizId);
      if (!wakes.length) return;
      const entries = wakes.map((wake) => {
        const entry = {
          wake,
          handle: setTimer(
            () => {
              const list = scheduled.get(quizId);
              if (list) {
                const rest = list.filter((item) => item !== entry);
                if (rest.length) scheduled.set(quizId, rest);
                else scheduled.delete(quizId);
              }
              fire(wake);
            },
            Math.min(MAX_DELAY_MS, Math.max(0, wake.deadlineAt - now())),
          ),
        };
        return entry;
      });
      scheduled.set(quizId, entries);
    },
    cancel,
    pending: (quizId) =>
      (scheduled.get(quizId) ?? []).map((entry) => entry.wake),
  };
}
