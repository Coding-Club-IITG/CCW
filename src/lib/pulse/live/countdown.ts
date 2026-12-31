import type { PulseLiveClock, PulseLiveTimer } from "@/lib/pulse/live/liveView";

/**
 * Milliseconds left on `clock` at device time `now`.
 *
 * Running clocks carry an absolute server deadline; `offsetMs` (server clock
 * minus device clock) moves `now` onto the server's clock. A paused clock has
 * no deadline and carries the frozen `remainingMs`, so it never moves. An ended
 * clock is 0. Returns null when there is no clock.
 */
export function clockRemainingMs(
  clock: PulseLiveClock | null | undefined,
  now: number,
  offsetMs: number,
): number | null {
  if (!clock) return null;
  if (clock.ended) return 0;
  if (clock.deadlineAt === null) {
    return clock.remainingMs === null
      ? clock.durationMs
      : Math.max(0, clock.remainingMs);
  }
  return Math.max(0, clock.deadlineAt - (now + offsetMs));
}

export type PulseCountdownReading = {
  questionMs: number | null;
  overallMs: number | null;
  paused: boolean;
};

export function readCountdown(
  timer: PulseLiveTimer | null,
  slideId: string | null,
  now: number,
  offsetMs: number,
): PulseCountdownReading {
  if (!timer) return { questionMs: null, overallMs: null, paused: false };
  const forThisSlide = timer.slideId === null || timer.slideId === slideId;
  return {
    questionMs: forThisSlide
      ? clockRemainingMs(timer.question, now, offsetMs)
      : null,
    overallMs: clockRemainingMs(timer.overall, now, offsetMs),
    paused: timer.paused,
  };
}

/** `m:ss`, or `h:mm:ss` from an hour. Rounds up so 0:00 means time is over. */
export function formatCountdown(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Spoken form for screen readers, e.g. "1 minute 5 seconds". */
export function describeCountdown(ms: number): string {
  const total = Math.ceil(Math.max(0, ms) / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  const parts: string[] = [];
  if (minutes) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (seconds || !minutes)
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  return parts.join(" ");
}

/**
 * True once a running question or quiz clock reaches zero on this device. The
 * view closes answering then, without waiting for the server's closed update;
 * the server stays the judge of anything already sent.
 */
export function hasExpiredLocally(
  timer: PulseLiveTimer | null,
  slideId: string | null,
  now: number,
  offsetMs: number,
): boolean {
  const { questionMs, overallMs } = readCountdown(
    timer,
    slideId,
    now,
    offsetMs,
  );
  return questionMs === 0 || overallMs === 0;
}
