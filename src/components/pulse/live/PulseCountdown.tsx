"use client";

import {
  describeCountdown,
  formatCountdown,
  readCountdown,
} from "@/lib/pulse/live/countdown";
import type { PulseLiveTimer } from "@/lib/pulse/live/liveView";

import styles from "./PulseLive.module.scss";
import { useNow } from "./useNow";

type Props = {
  timer: PulseLiveTimer | null;
  slideId: string | null;
  offsetMs: number;
  size?: "compact" | "large";
};

function isRunning(timer: PulseLiveTimer | null): boolean {
  if (!timer || timer.paused) return false;
  return [timer.question, timer.overall].some(
    (clock) => clock !== null && !clock.ended && clock.deadlineAt !== null,
  );
}

/** Server-timed countdowns. They freeze while paused and never run ahead of the server. */
export default function PulseCountdown({
  timer,
  slideId,
  offsetMs,
  size = "compact",
}: Props) {
  const now = useNow(isRunning(timer));
  const { questionMs, overallMs, paused } = readCountdown(
    timer,
    slideId,
    now,
    offsetMs,
  );
  if (questionMs === null && overallMs === null) return null;

  const primary = questionMs ?? overallMs ?? 0;
  const announcement = paused
    ? `Timer paused with ${describeCountdown(primary)} left.`
    : primary === 0
      ? "Time is up."
      : primary <= 10_000
        ? "Less than 10 seconds left."
        : "";

  return (
    <div
      className={`${styles.countdown} ${size === "large" ? styles.large : ""} ${paused ? styles.frozen : ""}`}
      role="group"
      aria-label="Time remaining"
    >
      {questionMs !== null && (
        <div className={styles.clock}>
          <span className={styles.clockLabel}>Question</span>
          <span
            role="timer"
            aria-label={`Question time ${describeCountdown(questionMs)}`}
            className={`${styles.clockValue} ${questionMs <= 10_000 ? styles.urgent : ""}`}
          >
            {formatCountdown(questionMs)}
          </span>
        </div>
      )}
      {overallMs !== null && (
        <div className={styles.clock}>
          <span className={styles.clockLabel}>Quiz</span>
          <span
            role="timer"
            aria-label={`Quiz time ${describeCountdown(overallMs)}`}
            className={styles.clockValue}
          >
            {formatCountdown(overallMs)}
          </span>
        </div>
      )}
      {paused && <span className={styles.pausedTag}>Paused</span>}
      <span className={styles.srOnly} aria-live="polite">
        {announcement}
      </span>
    </div>
  );
}
