import { randomUUID } from "node:crypto";

import { logger } from "@/lib/logger";
import type { PulseSlide } from "@/lib/pulse/deckSchemas";
import type { PulseChange } from "@/lib/pulse/realtime/liveState";
import type { PulseSourceQuizState } from "@/lib/pulse/realtime/projector";
import type { PulseVerifiedActor } from "@/lib/pulse/realtime/protocol";

import type { PulseTimerScheduler } from "./scheduler";
import {
  answerWindowTiming,
  applyWake,
  changeSlide,
  checkInteraction,
  closeQuestion,
  pauseTimers,
  pendingWakes,
  projectTimer,
  questionTiming,
  resumeTimers,
  settle,
  startTimers,
  stopTimers,
  timerQuizStatus,
  type PulseInteractionDecision,
  type PulseTimerKind,
  type PulseTimerProjection,
  type PulseTimerSettings,
  type PulseTimerState,
  type PulseTimerWake,
} from "./timerState";

export const PULSE_TIMER_EVENT = "quiz.timer.updated";
// A wake whose commit failed (for example Redis briefly unavailable) is retried.
const WAKE_RETRY_MS = 1_000;
const TIMED_STATUSES = ["live", "paused", "interaction_locked"];

type Source = Readonly<PulseSourceQuizState>;
type Slide = PulseSlide | null;

/**
 * The live state the service reads and commits. Production uses
 * `createLiveStateTimerAdapter` (4.3's versioned compare-and-swap); tests can
 * record commits in memory. `commit` must apply `reduce` atomically against the
 * latest state, and return `rejected` when the reducer returned null.
 */
export type PulseTimerStateAdapter = {
  read(quizId: string): Promise<PulseSourceQuizState | null>;
  commit(
    input: { quizId: string; command: string; actor?: PulseVerifiedActor },
    reduce: (state: Source) => PulseChange | null,
  ): Promise<
    | { ok: true; version: number }
    | { ok: false; reason: "rejected" | "not_found" | "conflict" }
  >;
};

export type PulseTimerFailure =
  "not_found" | "not_presenter" | "not_running" | "conflict";

export type PulseTimerOutcome =
  | {
      ok: true;
      /** False when the request changed nothing (a repeat, or a stale wake). */
      changed: boolean;
      status: string;
      timer: PulseTimerProjection | null;
      expired?: PulseTimerKind[];
    }
  | { ok: false; reason: PulseTimerFailure };

export type PulseInteractionOutcome<T> =
  | { ok: true; version: number; result: T }
  | {
      ok: false;
      reason:
        Exclude<PulseInteractionDecision, "open"> | "not_found" | "conflict";
    };

export type PulseTimerServiceOptions = {
  state: PulseTimerStateAdapter;
  scheduler: PulseTimerScheduler;
  /** Server clock (epoch ms). Injected so tests are deterministic. */
  now?: () => number;
  /** 5.1's presenter check: may this actor control the quiz right now? */
  canControl(input: {
    quizId: string;
    actor: PulseVerifiedActor;
  }): Promise<boolean>;
  /** Called once per committed expiry, e.g. for 5.3's shared close operation. */
  onExpired?(input: {
    quizId: string;
    kind: PulseTimerKind;
    slideId: string | null;
    generation: number;
  }): void | Promise<void>;
};

type Transition = {
  timer: PulseTimerState;
  status?: string;
  expired?: PulseTimerKind[];
};

/**
 * Server timers for host-paced quizzes (Pulse 5.2). Every change is one atomic
 * commit of `timer` (and `status` where the timers imply it) through the live
 * state, published as a `quiz.timer.updated` event. Wake-ups are scheduled only
 * at deadlines; nothing is written or broadcast every second.
 */
export function createPulseTimerService(options: PulseTimerServiceOptions) {
  const now = options.now ?? Date.now;
  const { state, scheduler } = options;

  function reschedule(
    quizId: string,
    status: string,
    timer?: PulseTimerState | null,
  ) {
    if (status !== "live" || !timer) return scheduler.cancel(quizId);
    scheduler.replace(quizId, pendingWakes(quizId, timer), (wake) => {
      void handleWake(wake);
    });
  }

  function outcome(
    status: string,
    timer: PulseTimerState | null | undefined,
    changed: boolean,
    expired?: PulseTimerKind[],
  ): PulseTimerOutcome {
    return {
      ok: true,
      changed,
      status,
      timer: projectTimer(timer),
      ...(expired?.length ? { expired } : {}),
    };
  }

  /**
   * Runs one timer transition atomically. `plan` sees the authoritative state
   * and the server time of this attempt, and returns the next timer, a failure,
   * or `null` for "nothing to change".
   */
  async function transition(
    quizId: string,
    command: string,
    plan: (source: Source, at: number) => Transition | PulseTimerFailure | null,
    actor?: PulseVerifiedActor,
  ): Promise<PulseTimerOutcome> {
    // Reset on every attempt: the adapter may re-run the reducer after a lost race.
    const seen: {
      failure?: PulseTimerFailure;
      unchanged?: Source;
      applied?: Transition & { status: string; before: PulseTimerState | null };
    } = {};
    const committed = await state.commit(
      { quizId, command, actor },
      (source) => {
        delete seen.failure;
        delete seen.unchanged;
        delete seen.applied;
        const next = plan(source, now());
        if (typeof next === "string") {
          seen.failure = next;
          return null;
        }
        const status = next?.status ?? source.status;
        if (
          !next ||
          (next.timer === source.timer && status === source.status)
        ) {
          seen.unchanged = source;
          return null;
        }
        seen.applied = { ...next, status, before: source.timer ?? null };
        return {
          patch: {
            timer: next.timer,
            status: status as Source["status"],
            ...(next.expired?.length &&
            source.presenterLifecycle &&
            source.answerWindow &&
            source.activeSlideId === source.answerWindow.slideId
              ? {
                  presenterLifecycle: {
                    ...source.presenterLifecycle,
                    closed: [
                      ...new Set([
                        ...(source.presenterLifecycle.closed ?? []),
                        source.answerWindow.slideId,
                      ]),
                    ],
                  },
                }
              : {}),
            ...(source.answerWindow
              ? {
                  answerWindow:
                    source.answerWindow.slideId === next.timer.slideId
                      ? {
                          ...source.answerWindow,
                          ...answerWindowTiming(next.timer),
                        }
                      : null,
                }
              : {}),
          },
          event: {
            type: PULSE_TIMER_EVENT,
            audience: "base",
            payload: { status, timer: projectTimer(next.timer) },
          },
          result: { status },
        };
      },
    );

    if (committed.ok && seen.applied) {
      const done = seen.applied;
      reschedule(quizId, done.status, done.timer);
      await notifyExpired(quizId, done.before, done.expired);
      return outcome(done.status, done.timer, true, done.expired);
    }
    if (seen.failure) return { ok: false, reason: seen.failure };
    if (seen.unchanged) {
      const current = seen.unchanged;
      reschedule(quizId, current.status, current.timer);
      return outcome(current.status, current.timer, false);
    }
    if (!committed.ok && committed.reason === "not_found")
      return { ok: false, reason: "not_found" };
    return { ok: false, reason: "conflict" };
  }

  // Any transition can apply an expiry that was already due (a pause or slide
  // change at the deadline), so every committed expiry is reported here, once,
  // against the slide and generation it expired on.
  async function notifyExpired(
    quizId: string,
    before: PulseTimerState | null,
    expired: PulseTimerKind[] | undefined,
  ) {
    for (const kind of expired ?? []) {
      try {
        await options.onExpired?.({
          quizId,
          kind,
          slideId: before?.slideId ?? null,
          generation: before?.generation ?? 0,
        });
      } catch (error) {
        // The expiry is committed; the hook (5.3's idempotent close) owns its retries.
        logger.warn("Pulse timer expiry hook failed", {
          operation: "pulse_timer_expired_hook",
          quizId,
          kind,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }

  async function presenterOnly(
    quizId: string,
    actor: PulseVerifiedActor,
  ): Promise<boolean> {
    return (
      actor.kind === "host" && (await options.canControl({ quizId, actor }))
    );
  }

  /** 5.1: the quiz has just gone live on `slide`. Starting twice changes nothing. */
  function start(input: {
    quizId: string;
    settings: PulseTimerSettings;
    slide: Slide;
  }) {
    return transition(input.quizId, "timer.start", (source, at) => {
      if (source.status !== "live") return "not_running";
      if (source.timer) return null;
      return {
        timer: startTimers({
          settings: input.settings,
          slide: input.slide,
          now: at,
        }),
      };
    });
  }

  /** 5.1: navigation. Starts the new slide's question clock; the overall deadline is kept. */
  function changeSlideTimers(input: {
    quizId: string;
    settings: PulseTimerSettings;
    slide: Slide;
  }) {
    return transition(input.quizId, "timer.slide", (source, at) => {
      if (!source.timer || !TIMED_STATUSES.includes(source.status))
        return "not_running";
      const settled = settle(source.timer, at);
      const timer = changeSlide(settled.state, {
        settings: input.settings,
        slide: input.slide,
        now: at,
      });
      return {
        timer,
        status: statusFor(source, timer),
        expired: settled.expired,
      };
    });
  }

  /** 5.1: the presenter closed responses for the current question. */
  function close(input: { quizId: string; generation?: number }) {
    return transition(input.quizId, "timer.close", (source, at) => {
      if (!source.timer) return "not_running";
      if (
        input.generation !== undefined &&
        input.generation !== source.timer.generation
      )
        return null;
      const settled = settle(source.timer, at);
      const timer = closeQuestion(settled.state, at);
      return {
        timer,
        status: statusFor(source, timer),
        expired: settled.expired,
      };
    });
  }

  /** 5.1: completion. Stops every clock and clears scheduled work. */
  async function complete(input: { quizId: string }) {
    scheduler.cancel(input.quizId);
    const result = await transition(
      input.quizId,
      "timer.stop",
      (source, at) => {
        if (!source.timer) return null;
        const settled = settle(source.timer, at);
        return {
          timer: stopTimers(settled.state, at),
          expired: settled.expired,
        };
      },
    );
    scheduler.cancel(input.quizId);
    return result;
  }

  async function pause(input: { quizId: string; actor: PulseVerifiedActor }) {
    if (!(await presenterOnly(input.quizId, input.actor)))
      return { ok: false, reason: "not_presenter" } as const;
    return transition(
      input.quizId,
      "timer.pause",
      (source, at) => {
        if (source.status === "paused") return null;
        if (source.status !== "live" || !source.timer) return "not_running";
        // Expiries already due are applied first, so a pause never revives them.
        const settled = settle(source.timer, at);
        const timer = pauseTimers(settled.state, at);
        return {
          timer,
          status: timerQuizStatus(timer),
          expired: settled.expired,
        };
      },
      input.actor,
    );
  }

  async function resume(input: { quizId: string; actor: PulseVerifiedActor }) {
    if (!(await presenterOnly(input.quizId, input.actor)))
      return { ok: false, reason: "not_presenter" } as const;
    return transition(
      input.quizId,
      "timer.resume",
      (source, at) => {
        if (source.status === "live") return null;
        if (source.status !== "paused" || !source.timer) return "not_running";
        const timer = resumeTimers(source.timer, at);
        return { timer, status: timerQuizStatus(timer) };
      },
      input.actor,
    );
  }

  /**
   * A scheduled wake-up. Applied only if the slide, generation and deadline
   * still match and the deadline has passed by the boundary rule; otherwise the
   * current state is rescheduled and nothing is written.
   */
  async function handleWake(wake: PulseTimerWake): Promise<PulseTimerOutcome> {
    try {
      const result = await transition(
        wake.quizId,
        "timer.expire",
        (source, at) => {
          if (source.status !== "live" || !source.timer) return null;
          const applied = applyWake(source.timer, wake, at);
          if (!applied?.expired.length) return null;
          return {
            timer: applied.state,
            status: statusFor(source, applied.state),
            expired: applied.expired,
          };
        },
      );
      if (!result.ok && result.reason === "conflict") retryWake(wake);
      return result;
    } catch (error) {
      logger.warn("Pulse timer wake-up failed", {
        operation: "pulse_timer_wake",
        quizId: wake.quizId,
        kind: wake.kind,
        error: error instanceof Error ? error.name : "unknown",
      });
      retryWake(wake);
      return { ok: false, reason: "conflict" };
    }
  }

  function retryWake(wake: PulseTimerWake) {
    scheduler.replace(
      wake.quizId,
      [
        ...scheduler.pending(wake.quizId),
        { ...wake, deadlineAt: now() + WAKE_RETRY_MS },
      ],
      (next) => void handleWake(next),
    );
  }

  /** Current timers for a snapshot or a reconnecting client. Never writes. */
  async function snapshot(quizId: string) {
    const source = await state.read(quizId);
    if (!source) return null;
    return {
      serverTime: now(),
      status: source.status,
      timer: projectTimer(source.timer),
    };
  }

  /** Re-arms wake-ups from the stored state, e.g. after a process restart. */
  async function sync(quizId: string) {
    const source = await state.read(quizId);
    if (!source) return scheduler.cancel(quizId);
    reschedule(quizId, source.status, source.timer);
  }

  /**
   * The rule for 5.3: accept a mutation only if, in the same atomic commit,
   * the quiz is live and unpaused, the slide and generation match, the question
   * is not locked, and the attempt was received before every active deadline.
   * `apply` receives the question timing at receipt for scoring (5.4).
   */
  async function commitInteraction<T extends Record<string, unknown>>(input: {
    quizId: string;
    actor: PulseVerifiedActor;
    command: string;
    slideId: string;
    generation?: number;
    /** Server receipt time, recorded before any queueing. */
    receivedAt: number;
    apply(
      source: Source,
      timing: ReturnType<typeof questionTiming>,
    ): Omit<PulseChange, "result"> & { result: T };
  }): Promise<PulseInteractionOutcome<T>> {
    const seen: { decision: PulseInteractionDecision; result?: T } = {
      decision: "open",
    };
    const committed = await state.commit(
      { quizId: input.quizId, command: input.command, actor: input.actor },
      (source) => {
        delete seen.result;
        seen.decision = checkInteraction(
          {
            status: source.status,
            timer: source.timer,
            activeSlideId: source.activeSlideId,
          },
          input,
        );
        if (seen.decision !== "open") return null;
        const change = input.apply(
          source,
          source.timer ? questionTiming(source.timer, input.receivedAt) : null,
        );
        seen.result = change.result;
        return change;
      },
    );
    if (committed.ok && seen.result !== undefined)
      return { ok: true, version: committed.version, result: seen.result };
    if (seen.decision !== "open") return { ok: false, reason: seen.decision };
    return {
      ok: false,
      reason:
        !committed.ok && committed.reason === "not_found"
          ? "not_found"
          : "conflict",
    };
  }

  return {
    start,
    changeSlide: changeSlideTimers,
    close,
    complete,
    pause,
    resume,
    handleWake,
    snapshot,
    sync,
    commitInteraction,
  };
}

// Overall expiry moves a live or paused quiz to interaction_locked; otherwise the
// timers leave the status alone (pause and resume set it explicitly).
function statusFor(source: Source, timer: PulseTimerState) {
  return timer.overallLocked && source.status === "live"
    ? "interaction_locked"
    : source.status;
}

/**
 * Production adapter over 4.3's live state. Timer commits use a fresh
 * idempotency key per attempt: retries are safe because each transition is
 * re-planned from the latest state, and a lost version race is retried.
 */
export function createLiveStateTimerAdapter(
  liveState: {
    loadQuizState(quizId: string): Promise<PulseSourceQuizState | null>;
    commit(
      op: {
        quizId: string;
        actor: PulseVerifiedActor;
        requestId: string;
        idempotencyKey: string;
        command: string;
        payload: Record<string, unknown>;
      },
      reduce: (state: Source) => PulseChange | null,
    ): Promise<
      { ok: true; version?: number } | { ok: false; error: { code: string } }
    >;
  },
  options: { attempts?: number } = {},
): PulseTimerStateAdapter {
  const system: PulseVerifiedActor = {
    kind: "host",
    id: "pulse-timer",
    role: "admin",
  };
  return {
    read: (quizId) => liveState.loadQuizState(quizId),
    async commit(input, reduce) {
      for (let attempt = 0; attempt < (options.attempts ?? 5); attempt++) {
        const seen = { declined: false };
        const result = await liveState.commit(
          {
            quizId: input.quizId,
            actor: input.actor ?? system,
            requestId: randomUUID(),
            idempotencyKey: randomUUID(),
            command: input.command,
            payload: {},
          },
          (source) => {
            const change = reduce(source);
            seen.declined = change === null;
            return change;
          },
        );
        if (result.ok) return { ok: true, version: result.version ?? 0 };
        if (seen.declined) return { ok: false, reason: "rejected" };
        if (result.error.code === "PULSE_QUIZ_NOT_FOUND")
          return { ok: false, reason: "not_found" };
        if (result.error.code !== "PULSE_VERSION_CONFLICT")
          return { ok: false, reason: "conflict" };
      }
      return { ok: false, reason: "conflict" };
    },
  };
}
