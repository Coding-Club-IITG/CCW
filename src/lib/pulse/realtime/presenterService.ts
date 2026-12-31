import { buildPulseAnswerWindow } from "../responses/answerWindow";
import {
  startTimers,
  changeSlide,
  closeQuestion,
  stopTimers,
  pauseTimers,
  resumeTimers,
  answerWindowTiming,
} from "../timers/timerState";
import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  hasUnsupportedSlides,
  readStoredConfig,
  readStoredSlides,
  type PulseSlide,
} from "@/lib/pulse/deckSchemas";
import {
  planPresenterLifecycle,
  type PresenterAction,
} from "@/lib/pulse/presenterLifecycle";
import {
  createPulseCommandHandler,
  type PulseCommandExecutionContext,
} from "./commandHandler";
import {
  PulseTransitionPending,
  type createPulseLiveState,
  type PresenterLease,
  type PulseChange,
} from "./liveState";
import type { PulseViewer } from "./permissions";
import type { PulseSourceQuizState } from "./projector";
import {
  makePulseRealtimeError,
  pulseCommandMessageSchema,
  pulseIdSchema,
  pulsePresenterResultSchema,
  type PulseAck,
} from "./protocol";

const controlFields = {
  connectionId: pulseIdSchema,
  ownershipId: pulseIdSchema,
};
const payloads = {
  "presenter.claim": z.strictObject({ connectionId: pulseIdSchema }),
  "presenter.release": z.strictObject(controlFields),
  "presenter.renew": z.strictObject(controlFields),
  "presenter.handoff": z.strictObject({
    ...controlFields,
    targetHostId: pulseIdSchema,
  }),
  "quiz.pause": z.strictObject(controlFields),
  "quiz.resume": z.strictObject(controlFields),
  "quiz.start": z.strictObject(controlFields),
  "presenter.navigate": z.strictObject({
    ...controlFields,
    slideId: z.string().min(1),
  }),
  "quiz.close_responses": z.strictObject({
    ...controlFields,
    scope: z.enum(["slide", "quiz"]),
  }),
  "quiz.reveal": z.strictObject({
    ...controlFields,
    kind: z.enum(["answer", "results", "ranking"]),
  }),
  "quiz.reveal_answer": z.strictObject(controlFields),
  "quiz.end": z.strictObject(controlFields),
};
type Command = keyof typeof payloads;
type StoredDeck = Parameters<typeof readStoredConfig>[0] & {
  slides?: readonly object[];
  status: PulseSourceQuizState["status"];
};
type Reveal = Extract<PresenterAction, { type: "reveal" }>["kind"];
type LiveState = ReturnType<typeof createPulseLiveState>;
type TimerState = Record<string, unknown>;
type Results = NonNullable<PulseSourceQuizState["presenterResults"]>;

export type PresenterTimers = {
  plan(input: {
    action: PresenterAction;
    state: Readonly<PulseSourceQuizState>;
    slide: PulseSlide | undefined;
    now: number;
  }): TimerState | undefined;
};
export type PresenterResults = {
  read(input: {
    quizId: string;
    slideId: string | null;
    version: number;
    kind: Reveal;
  }): Promise<Results>;
};

const LIVE = ["lobby_open", "live", "paused", "interaction_locked"];
const PRESENCE_MS = 30_000;
const LEASE_MS = 30_000;

export function isPresenterCommand(command: string): command is Command {
  return Object.hasOwn(payloads, command);
}

function shuffled<T>(input: T[]) {
  const result = [...input];
  for (let index = result.length - 1; index > 0; index--) {
    const target = randomInt(index + 1);
    [result[index], result[target]] = [result[target], result[index]];
  }
  return result;
}

const error = makePulseRealtimeError;
const rejected = (failure: ReturnType<typeof error>) =>
  ({ ok: false, committed: false, error: failure }) as const;
const notHost = () =>
  error("PULSE_NOT_HOST", "A current quiz host connection is required.");
const stale = () =>
  error("PULSE_VERSION_CONFLICT", "The quiz state or presenter claim changed.");

function actionFor(
  command: Command,
  payload: Record<string, unknown>,
): PresenterAction | null {
  switch (command) {
    case "quiz.start":
      return { type: "start" };
    case "presenter.navigate":
      return { type: "navigate", slideId: payload.slideId as string };
    case "quiz.close_responses":
      return { type: "close", scope: payload.scope as "quiz" | "slide" };
    case "quiz.reveal":
      return { type: "reveal", kind: payload.kind as Reveal };
    case "quiz.reveal_answer":
      return { type: "reveal", kind: "answer" };
    case "quiz.end":
      return { type: "complete" };
    default:
      return null;
  }
}

export function isPresenterHost(viewer: PulseViewer) {
  return (
    !viewer.isPresenterView &&
    viewer.actor.kind === "host" &&
    (viewer.actor.role === "owner" || viewer.actor.role === "cohost")
  );
}

export function createPresenterService(options: {
  liveState: LiveState;
  loadDeck(quizId: string): Promise<StoredDeck | null>;
  reauthorize(viewer: PulseViewer): Promise<boolean>;
  timers?: PresenterTimers;
  results?: PresenterResults;
  closeResponses?: ReturnType<
    typeof import("../responses/answerService").createPulseAnswerService
  >["closeResponses"];
  now?: () => number;
  keyPrefix?: string;
}) {
  const { liveState } = options;
  const now = options.now ?? Date.now;

  function ownershipChange(
    current: PresenterLease | null,
    next: PresenterLease | null,
  ): PulseChange {
    return {
      patch: { activePresenterId: next?.hostId ?? null },
      result: { activePresenterId: next?.hostId ?? null },
      event: {
        type: "presenter.changed",
        audience: "hosts",
        payload: { activePresenterId: next?.hostId ?? null },
      },
      durable: { fence: { lease: current }, lease: next },
    };
  }

  async function clearExpired(
    quizId: string,
    observed: PresenterLease,
    disconnected = false,
  ) {
    const op = {
      quizId,
      actor: { kind: "host", id: observed.hostId, role: "cohost" } as const,
      requestId: randomUUID(),
      idempotencyKey: randomUUID(),
      command: "presenter.expire",
      payload: { ownershipId: observed.ownershipId },
    };
    return await liveState.commit(op, (state) => {
      const lease = state.presenterLease;
      if (lease?.ownershipId !== observed.ownershipId) return null;
      const change = ownershipChange(lease, null);
      // A join or heartbeat can race this read. Redis checks absence alongside
      // the lease and version before reserving an early release.
      if (disconnected || lease.expiresAt > now())
        change.durable!.fence.absentActorId = lease.hostId;
      return change;
    });
  }

  async function execute(
    command: Command,
    op: PulseCommandExecutionContext<Record<string, unknown>>,
  ) {
    const connectionId = op.payload.connectionId as string;
    let state: PulseSourceQuizState | null;
    try {
      state = await liveState.loadQuizState(op.quizId);
    } catch (cause) {
      if (!(cause instanceof PulseTransitionPending)) throw cause;
      return rejected(
        error("PULSE_COMMAND_IN_PROGRESS", "A quiz transition is pending."),
      );
    }
    if (!state || !LIVE.includes(state.status)) return rejected(stale());
    const lease = state.presenterLease;
    if (lease && command === "presenter.claim") {
      await clearExpired(op.quizId, lease);
    }
    if (command === "presenter.renew") {
      if (
        !lease ||
        lease.hostId !== op.actor.id ||
        lease.ownershipId !== op.payload.ownershipId
      )
        return rejected(stale());
      return (await liveState.renew(
        op.quizId,
        { ...lease, expiresAt: now() + LEASE_MS },
        connectionId,
      ))
        ? { ok: true as const }
        : rejected(stale());
    }

    const connected = { actorId: op.actor.id, connectionId };
    if (command === "presenter.claim") {
      // A competing process can reserve between our read and script. Re-read to
      // report its committed owner, with a bounded wait for a pending decision.
      for (let attempt = 0; attempt < 12; attempt++) {
        const result = await liveState.commit(
          op,
          (current) => {
            if (!LIVE.includes(current.status)) return stale();
            if (current.presenterLease)
              return error(
                "PULSE_PRESENTER_OCCUPIED",
                "A host already has control.",
                {
                  currentPresenterId: current.presenterLease.hostId,
                },
              );
            if (
              op.expectedVersion !== undefined &&
              op.expectedVersion !== current.version
            )
              return stale();
            const change = ownershipChange(null, {
              hostId: op.actor.id,
              ownershipId: randomUUID(),
              expiresAt: now() + LEASE_MS,
            });
            change.durable!.fence.connected = connected;
            return change;
          },
          false,
        );
        if (
          result.ok ||
          !["PULSE_VERSION_CONFLICT", "PULSE_COMMAND_IN_PROGRESS"].includes(
            result.error.code,
          )
        )
          return result;
        if (attempt === 11) return result;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    if (
      !lease ||
      lease.hostId !== op.actor.id ||
      lease.ownershipId !== op.payload.ownershipId ||
      lease.expiresAt <= now() ||
      op.expectedVersion !== state.version
    )
      return rejected(stale());

    if (command === "presenter.release" || command === "presenter.handoff") {
      const target =
        command === "presenter.handoff"
          ? (op.payload.targetHostId as string)
          : null;
      if (target === op.actor.id) return rejected(stale());
      const change = ownershipChange(
        lease,
        target
          ? {
              hostId: target,
              ownershipId: randomUUID(),
              expiresAt: now() + LEASE_MS,
            }
          : null,
      );
      Object.assign(change.durable!.fence, {
        connected,
        unexpired: true,
        ...(target ? { targetActorId: target } : {}),
      });
      return liveState.commit(op, () => change);
    }

    if (command === "quiz.pause" || command === "quiz.resume") {
      const pause = command === "quiz.pause";
      if (!state.timer || state.status !== (pause ? "live" : "paused"))
        return rejected(stale());
      const timer = (pause ? pauseTimers : resumeTimers)(state.timer, now());
      if (timer.overallLocked || timer.stopped) return rejected(stale());
      const status = pause ? "paused" : "live";
      const answerWindow = state.answerWindow
        ? { ...state.answerWindow, ...answerWindowTiming(timer) }
        : null;
      return liveState.commit(op, () => ({
        patch: { status, timer, answerWindow },
        event: {
          type: "quiz.presenter_transition",
          audience: "base",
          payload: { status },
        },
        durable: { fence: { lease, connected, unexpired: true }, lease },
      }));
    }

    const action = actionFor(command, op.payload);
    const rawDeck = action && (await options.loadDeck(op.quizId));
    if (!action || !rawDeck || hasUnsupportedSlides(rawDeck.slides))
      return rejected(stale());
    const deck = {
      ...readStoredConfig(rawDeck),
      slides: readStoredSlides(rawDeck.slides),
    };
    const live = state.presenterLifecycle;
    const plan = planPresenterLifecycle(
      { ...state, ...live },
      deck,
      action,
      shuffled,
    );
    if (!plan) return rejected(stale());
    const currentWindow = state.answerWindow;
    const shouldFinalize =
      action.type === "navigate" ||
      action.type === "close" ||
      action.type === "complete" ||
      action.type === "reveal";
    if (currentWindow && options.closeResponses && shouldFinalize) {
      // First fence submissions with a durable lease-checked write. Never wait for
      // scoring inside the live-state queue, since scoring also takes that queue.
      if (currentWindow.responsesOpen) {
        if (!state.timer) return rejected(stale());
        const status = state.status;
        const clock = closeQuestion(state.timer, now());
        const locked = await liveState.commit(
          {
            ...op,
            command: "quiz.close_responses",
            idempotencyKey: randomUUID(),
          },
          () => ({
            patch: {
              timer: clock,
              answerWindow: { ...currentWindow, responsesOpen: false },
            },
            event: {
              type: "quiz.presenter_transition",
              audience: "base",
              payload: { status },
            },
            durable: { fence: { lease, connected, unexpired: true }, lease },
          }),
        );
        if (!locked.ok) return locked;
      }
      const finalized = await options.closeResponses({
        quizId: op.quizId,
        slideId: currentWindow.slideId,
        generation: currentWindow.generation,
        reason:
          action.type === "navigate"
            ? "slide_transition"
            : action.type === "complete"
              ? "quiz_completed"
              : "presenter",
      });
      if (!finalized.ok || finalized.status !== "finalized")
        return rejected(
          error(
            "PULSE_REALTIME_UNAVAILABLE",
            "Response finalization is incomplete. Retry after refreshing.",
          ),
        );
      const fresh = await liveState.loadQuizState(op.quizId);
      if (
        !fresh ||
        fresh.status !== state.status ||
        fresh.activeSlideId !== state.activeSlideId ||
        fresh.answerWindow?.generation !== currentWindow.generation ||
        fresh.presenterLease?.ownershipId !== lease.ownershipId ||
        fresh.presenterLease.expiresAt <= now() ||
        JSON.stringify(fresh.presenterLifecycle) !==
          JSON.stringify(state.presenterLifecycle)
      )
        return rejected(stale());
      state = fresh;
    }
    const activeSlideId = plan.activeSlideId ?? state.activeSlideId;
    const slide = deck.slides.find(({ slideId }) => slideId === activeSlideId);
    const entering = plan.activeSlideId !== undefined;
    const optionOrder =
      entering &&
      action.type === "start" &&
      deck.settings.randomization.randomizeOptions
        ? Object.fromEntries(
            deck.slides.flatMap((item) =>
              item.type === "mcq"
                ? [
                    [
                      item.slideId,
                      shuffled(item.content.options.map((_, index) => index)),
                    ],
                  ]
                : [],
            ),
          )
        : live?.optionOrder;
    let question = state.question;
    if (entering) {
      question = null;
      if (slide?.type === "mcq") {
        const { content, slideId } = slide;
        const indices =
          optionOrder?.[slideId] ?? content.options.map((_, index) => index);
        question = {
          slideId,
          prompt: content.text,
          multipleAnswers: content.multipleAnswers,
          options: indices.map((index) => content.options[index]),
          correctOptions: content.correctOptions.map((index) =>
            indices.indexOf(index),
          ),
          answerRevealed: false,
        };
      }
    }
    let revealKey = plan.reveal ? `${activeSlideId}:${plan.reveal}` : undefined;
    if (
      action.type === "reveal" &&
      revealKey &&
      live?.revealed?.includes(revealKey)
    )
      return rejected(stale());
    if (plan.reveal === "answer" && question)
      question = { ...question, answerRevealed: true };
    let results: Results | undefined;
    if (plan.reveal && plan.reveal !== "answer") {
      const data = await options.results?.read({
        quizId: op.quizId,
        slideId: activeSlideId ?? null,
        version: state.version,
        kind: plan.reveal,
      });
      const selected =
        plan.reveal === "ranking"
          ? { rankings: data?.rankings }
          : { optionCounts: data?.optionCounts };
      const parsed = pulsePresenterResultSchema.safeParse(selected);
      if (
        parsed.success &&
        (parsed.data.rankings || parsed.data.optionCounts)
      ) {
        results = parsed.data;
      } else if (action.type === "reveal") {
        return rejected(
          error(
            "PULSE_REALTIME_UNAVAILABLE",
            "The requested results are unavailable.",
          ),
        );
      } else {
        // Automatic reveals must not strand a quiz when scoring is unavailable.
        revealKey = undefined;
      }
    }
    const timer = options.timers?.plan({ action, state, slide, now: now() });
    const finishing = action.type === "complete";
    const at = now();
    const input = { settings: deck.settings, slide: slide ?? null, now: at };
    const clock = entering
      ? action.type === "start" || !state.timer
        ? startTimers(input)
        : changeSlide(state.timer, input)
      : state.timer &&
        (finishing
          ? stopTimers(state.timer, at)
          : action.type === "close"
            ? closeQuestion(state.timer, at)
            : state.timer);
    if (entering && clock?.overallLocked) return rejected(stale());
    const window =
      entering && slide && clock
        ? buildPulseAnswerWindow(slide, {
            ...answerWindowTiming(clock),
            startedAt: at,
            allowAnswerEditing: false,
          })
        : state.answerWindow;
    const answerWindow =
      window && clock ? { ...window, ...answerWindowTiming(clock) } : null;
    const change: PulseChange = {
      patch: {
        timer: clock,
        answerWindow,
        displayMode: deck.delivery.displayMode,
        status: plan.status,
        activeSlideId,
        question,
        presenterSlide: entering
          ? slide?.type === "info"
            ? { type: "info", markdown: slide.content.markdown }
            : null
          : state.presenterSlide,
        presenterResults: results ?? (entering ? null : state.presenterResults),
        presenterLifecycle: {
          order: plan.order ?? live?.order,
          closed: plan.closed ?? live?.closed,
          revealed: revealKey
            ? [...(live?.revealed ?? []), revealKey]
            : live?.revealed,
          optionOrder,
        },
        ...(timer ? { internal: { ...state.internal, timer } } : {}),
        ...(finishing ? { activePresenterId: null } : {}),
      },
      event: {
        type: "quiz.presenter_transition",
        audience: "base",
        payload: {},
      },
      durable: {
        fence: { lease, connected, unexpired: true },
        lease: finishing ? null : lease,
      },
    };
    change.event.payload = {
      status: plan.status,
      activeSlideId,
      question,
      slide: change.patch.presenterSlide,
      results: change.patch.presenterResults,
    };
    // Preserve the original request hash but fence the second write against
    // the version observed after our close and scoring writes.
    change.expectedVersion = state.version;
    return liveState.commit(op, () => change, false);
  }

  return {
    async join(viewer: PulseViewer, connectionId: string) {
      if (!isPresenterHost(viewer)) return true;
      return liveState.setPresence({
        quizId: viewer.quizId,
        actorId: viewer.actor.id,
        connectionId,
        expiresAt: now() + PRESENCE_MS,
      });
    },
    async heartbeat(viewer: PulseViewer, connectionId: string) {
      if (!isPresenterHost(viewer) || !(await options.reauthorize(viewer)))
        return;
      const present = await liveState.setPresence({
        quizId: viewer.quizId,
        actorId: viewer.actor.id,
        connectionId,
        expiresAt: now() + PRESENCE_MS,
        refresh: true,
      });
      if (!present) return;
      const lease = (await liveState.loadQuizState(viewer.quizId))
        ?.presenterLease;
      if (lease?.hostId === viewer.actor.id) {
        await liveState.renew(
          viewer.quizId,
          { ...lease, expiresAt: now() + LEASE_MS },
          connectionId,
        );
      }
    },
    async leave(
      viewer: PulseViewer,
      connectionId: string,
      ownershipId?: string,
    ) {
      if (!isPresenterHost(viewer)) return;
      const lease = (await liveState.loadQuizState(viewer.quizId))
        ?.presenterLease;
      const removed = await liveState.setPresence({
        quizId: viewer.quizId,
        actorId: viewer.actor.id,
        connectionId,
      });
      if (
        removed &&
        lease &&
        lease.ownershipId === ownershipId &&
        lease.hostId === viewer.actor.id
      ) {
        await clearExpired(viewer.quizId, lease, true);
      }
    },
    async handle(
      raw: unknown,
      viewer: PulseViewer,
      connectionId: string,
    ): Promise<PulseAck> {
      const parsed = pulseCommandMessageSchema.safeParse(raw);
      const msg = parsed.success ? parsed.data : undefined;
      const command = msg?.command;
      const fail = (failure: ReturnType<typeof error>): PulseAck => ({
        type: "pulse.ack",
        ok: false,
        requestId: msg?.requestId ?? "unknown",
        quizId: msg?.quizId,
        command,
        idempotencyKey: msg?.idempotencyKey,
        serverTime: new Date(now()).toISOString(),
        replayed: false,
        error: failure,
      });
      if (!command || !isPresenterCommand(command))
        return fail(
          error("PULSE_INVALID_MESSAGE", "Invalid presenter command."),
        );
      if (
        !isPresenterHost(viewer) ||
        msg.quizId !== viewer.quizId ||
        msg.payload.connectionId !== connectionId
      )
        return fail(notHost());
      if (
        command !== "presenter.claim" &&
        command !== "presenter.renew" &&
        msg.expectedVersion === undefined
      ) {
        return fail(
          error("PULSE_INVALID_MESSAGE", "Expected version is required."),
        );
      }
      const handler = createPulseCommandHandler<Record<string, unknown>>({
        command,
        payloadSchema: payloads[command],
        keyPrefix: options.keyPrefix,
        now,
        authorize: async () =>
          (await options.reauthorize(viewer))
            ? { ok: true }
            : { ok: false, error: notHost() },
        execute: (op) => execute(command, op),
        reconcile: liveState.reconcile,
      });
      return handler(raw, viewer.actor);
    },
  };
}
