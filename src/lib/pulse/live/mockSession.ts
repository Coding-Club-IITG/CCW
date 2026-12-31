import { createStore, type StoreApi } from "zustand/vanilla";

import type { PulseDisplayMode } from "@/lib/pulse/live/liveView";
import {
  canSendPulseCommand,
  INITIAL_PULSE_CLIENT_STATE,
  type PulseClientState,
} from "@/lib/pulse/realtime/clientStore";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import { resolveViewerKind } from "@/lib/pulse/realtime/permissions";
import {
  projectSnapshot,
  type PulseSourceQuizState,
} from "@/lib/pulse/realtime/projector";
import {
  makePulseRealtimeError,
  type PulseAck,
  type PulseRealtimeError,
  type PulseRealtimeErrorCode,
  type PulseRealtimeQuizStatus,
} from "@/lib/pulse/realtime/protocol";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";

/*
 * An in-memory stand-in for the live services (5.1 presenter commands, 5.2
 * timers, 5.3 answers, 5.4 scores) so the three live views can be built and
 * tested before those are merged. Each connection gets the payload the real
 * 4.2 projector produces for its role, plus the fields the open phases add,
 * each from an explicit allowlist. Dev preview and tests only.
 */

export type PulseMockSlide =
  | { slideId: string; type: "info"; markdown: string }
  | {
      slideId: string;
      type: "mcq";
      prompt: string;
      options: string[];
      correctOptions: number[];
      multipleAnswers?: boolean;
      timerSeconds?: number | null;
      points?: number;
    };

export type PulseMockHost = { id: string; name: string; email: string };
export type PulseMockParticipant = {
  id: string;
  displayName: string;
  email: string;
  registrationResponses?: Record<string, unknown>;
};

export type PulseMockSessionOptions = {
  quizId?: string;
  title?: string;
  slides: PulseMockSlide[];
  hosts: PulseMockHost[];
  participants: PulseMockParticipant[];
  overallSeconds?: number | null;
  allowAnswerEditing?: boolean;
  displayMode?: PulseDisplayMode;
  /** Delay before each reply, to make sending states visible. */
  latencyMs?: number;
  now?: () => number;
};

export type PulseMockViewerSpec =
  | { kind: "host"; actorId: string }
  | { kind: "projector"; actorId: string }
  | { kind: "participant"; actorId: string };

type Clock = {
  durationMs: number;
  deadlineAt: number | null;
  remainingMs: number | null;
  ended: boolean;
};

type StoredAnswer = {
  selectedOptions: number[];
  revision: number;
  locked: boolean;
};

type Receipt = { hash: string; ack: PulseAck };

export type PulseMockConnection = {
  id: string;
  viewer: PulseViewer;
  store: StoreApi<PulseClientState>;
  sendCommand: (
    command: string,
    payload: Record<string, unknown>,
    idempotencyKey?: string,
    options?: { expectedVersion?: number },
  ) => Promise<PulseAck>;
  retry: () => void;
  /** The network drops: the view freezes and shows that it is reconnecting. */
  drop: () => void;
  /** The connection returns with a fresh authorized snapshot. */
  restore: () => void;
  /** The next command runs on the server but its reply is lost. */
  loseNextReply: () => void;
  close: () => void;
};

const POINTS = 100;

function mockError(
  code: string,
  message: string,
  retryable = false,
): PulseRealtimeError {
  // 5.1 and 5.3 add the presenter and answer codes to the shared enum.
  return makePulseRealtimeError(code as PulseRealtimeErrorCode, message, {
    retryable,
  });
}

function sorted(values: readonly number[]): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

function sameSet(a: readonly number[], b: readonly number[]): boolean {
  const x = sorted(a);
  const y = sorted(b);
  return x.length === y.length && x.every((value, i) => value === y[i]);
}

export function createPulseMockSession(options: PulseMockSessionOptions) {
  const quizId = options.quizId ?? "mock-quiz";
  const now = options.now ?? (() => Date.now());
  let latencyMs = options.latencyMs ?? 0;
  const slides = options.slides;
  const order = slides.map((slide) => slide.slideId);

  let version = 1;
  let status: PulseRealtimeQuizStatus = "lobby_open";
  let activeSlideId: string | null = null;
  let presenter: { hostId: string; ownershipId: string } | null = null;
  let paused = false;
  let generation = 0;
  let questionClock: Clock | null = null;
  let overallClock: Clock | null = null;
  const closed = new Set<string>();
  const revealedAnswers = new Set<string>();
  const revealedResults = new Set<string>();
  let rankingRevealed = false;
  const answers = new Map<string, Map<string, StoredAnswer>>();
  const scores = new Map<string, number>(
    options.participants.map((p) => [p.id, 0]),
  );
  const scoredSlides = new Set<string>();
  const removed = new Set<string>();
  const blocked = new Set<string>();
  const receipts = new Map<string, Receipt>();
  const connections = new Set<ConnectionRecord>();
  let ownership = 0;
  let connectionCount = 0;

  type ConnectionRecord = PulseMockConnection & {
    dropped: boolean;
    loseReply: boolean;
    open: boolean;
  };

  /* ---------- Helpers ---------- */

  const slideById = (slideId: string | null) =>
    slides.find((slide) => slide.slideId === slideId) ?? null;
  const activeSlide = () => slideById(activeSlideId);
  const activeQuestion = () => {
    const slide = activeSlide();
    return slide?.type === "mcq" ? slide : null;
  };

  function clockFor(seconds: number | null | undefined): Clock | null {
    if (!seconds) return null;
    const durationMs = seconds * 1000;
    return paused
      ? { durationMs, deadlineAt: null, remainingMs: durationMs, ended: false }
      : {
          durationMs,
          deadlineAt: now() + durationMs,
          remainingMs: null,
          ended: false,
        };
  }

  function endClock(clock: Clock | null): Clock | null {
    return clock && { ...clock, deadlineAt: null, remainingMs: 0, ended: true };
  }

  function score(slideId: string) {
    const slide = slideById(slideId);
    if (slide?.type !== "mcq" || scoredSlides.has(slideId)) return;
    scoredSlides.add(slideId);
    for (const [participantId, answer] of answers.get(slideId) ?? []) {
      answer.locked = true;
      if (sameSet(answer.selectedOptions, slide.correctOptions)) {
        scores.set(
          participantId,
          (scores.get(participantId) ?? 0) + (slide.points ?? POINTS),
        );
      }
    }
  }

  function closeSlide(slideId: string | null) {
    if (!slideId || closed.has(slideId)) return;
    closed.add(slideId);
    if (slideId === activeSlideId) questionClock = endClock(questionClock);
    score(slideId);
  }

  function responsesOpen(): boolean {
    return (
      status === "live" &&
      activeQuestion() !== null &&
      !closed.has(activeSlideId!) &&
      !(questionClock?.ended ?? false) &&
      !(overallClock?.ended ?? false)
    );
  }

  function rankings() {
    const entries = options.participants
      .filter((p) => !removed.has(p.id))
      .map((p) => ({
        displayName: p.displayName,
        score: scores.get(p.id) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.score - a.score || a.displayName.localeCompare(b.displayName),
      );
    return entries.map((entry, index) => ({
      rank:
        index > 0 && entries[index - 1].score === entry.score
          ? entries.findIndex((other) => other.score === entry.score) + 1
          : index + 1,
      ...entry,
    }));
  }

  function optionCounts(slideId: string): Record<string, number> {
    const slide = slideById(slideId);
    const counts: Record<string, number> = {};
    if (slide?.type !== "mcq") return counts;
    slide.options.forEach((_, index) => (counts[String(index)] = 0));
    for (const answer of answers.get(slideId)?.values() ?? []) {
      for (const option of answer.selectedOptions) {
        counts[String(option)] = (counts[String(option)] ?? 0) + 1;
      }
    }
    return counts;
  }

  function source(): PulseSourceQuizState {
    const question = activeQuestion();
    return {
      quizId,
      version,
      serverTime: new Date(now()).toISOString(),
      status,
      showParticipantScore: rankingRevealed || status === "completed",
      activeSlideId,
      question: question
        ? {
            slideId: question.slideId,
            prompt: question.prompt,
            options: question.options,
            correctOptions: question.correctOptions,
            answerRevealed: revealedAnswers.has(question.slideId),
            multipleAnswers: question.multipleAnswers ?? false,
          }
        : null,
      aggregates: {
        participantCount: options.participants.filter((p) => !removed.has(p.id))
          .length,
      },
      participants: options.participants.map((p) => ({
        participantId: p.id,
        actorId: p.id,
        displayName: p.displayName,
        email: p.email,
        registrationResponses: p.registrationResponses ?? {},
        removed: removed.has(p.id),
        blocked: blocked.has(p.id),
        score: scores.get(p.id) ?? 0,
      })),
      internal: { presenter, answers: "never projected" },
    };
  }

  /** The real 4.2 projection plus the open phases' fields, by allowlist. */
  function project(connection: ConnectionRecord) {
    const viewer = connection.viewer;
    const kind = resolveViewerKind(viewer);
    const snapshot = projectSnapshot(viewer, source());
    const state: Record<string, unknown> = { ...snapshot.state };
    const slide = activeSlide();
    const question = activeQuestion();
    const host = kind === "host" || kind === "presenter";

    state.slide =
      slide?.type === "info"
        ? { type: "info", markdown: slide.markdown }
        : null;
    state.displayMode = options.displayMode ?? "full-prompt";
    state.responsesOpen = responsesOpen();
    state.timer =
      questionClock || overallClock
        ? {
            generation,
            slideId: activeSlideId,
            paused,
            questionLocked: activeSlideId !== null && closed.has(activeSlideId),
            overallLocked: overallClock?.ended ?? false,
            question: questionClock && { ...questionClock },
            overall: overallClock && { ...overallClock },
          }
        : null;
    const results: Record<string, unknown> = {};
    if (question && revealedResults.has(question.slideId))
      results.optionCounts = optionCounts(question.slideId);
    if (rankingRevealed || status === "completed")
      results.rankings = rankings();
    state.results = Object.keys(results).length ? results : null;

    if (host) {
      state.activePresenterId = presenter?.hostId ?? null;
      state.connectionId = connection.id;
      if (kind === "presenter" && presenter?.hostId === viewer.actor.id)
        state.ownershipId = presenter.ownershipId;
      state.slideOrder = [...order];
      if (question) {
        state.aggregates = {
          ...(state.aggregates as Record<string, unknown>),
          optionCounts: optionCounts(question.slideId),
        };
      }
    }
    if (kind === "participant" && state.self && question) {
      const answer = answers.get(question.slideId)?.get(viewer.actor.id);
      state.self = {
        ...(state.self as Record<string, unknown>),
        response: answer
          ? {
              slideId: question.slideId,
              selectedOptions: [...answer.selectedOptions],
              revision: answer.revision,
              locked: answer.locked || !responsesOpen(),
              editable:
                (options.allowAnswerEditing ?? false) &&
                !answer.locked &&
                responsesOpen(),
            }
          : null,
      };
    }
    return { snapshot, state };
  }

  function viewerFor(spec: PulseMockViewerSpec): PulseViewer {
    if (spec.kind === "participant") {
      return {
        quizId,
        actor: { kind: "participant", id: spec.actorId, role: "participant" },
        isPresenter: false,
      };
    }
    return {
      quizId,
      actor: { kind: "host", id: spec.actorId, role: "owner" },
      isPresenter: spec.kind === "host" && presenter?.hostId === spec.actorId,
      isPresenterView: spec.kind === "projector",
    };
  }

  function push(connection: ConnectionRecord) {
    if (!connection.open || connection.dropped) return;
    if (connection.viewer.actor.kind === "participant") {
      const id = connection.viewer.actor.id;
      if (removed.has(id) || blocked.has(id)) {
        connection.store.setState({
          ...INITIAL_PULSE_CLIENT_STATE,
          quizId,
          status: "access_denied",
          error: makePulseRealtimeError(
            "PULSE_NOT_AUTHORIZED",
            PULSE_ACCESS_ENDED_MESSAGE,
          ),
        });
        return;
      }
    } else {
      connection.viewer = {
        ...connection.viewer,
        isPresenter:
          !connection.viewer.isPresenterView &&
          presenter?.hostId === connection.viewer.actor.id,
      };
    }
    const { snapshot, state } = project(connection);
    const role = state.viewerRole as PulseClientState["role"];
    connection.store.setState({
      quizId,
      status: "synchronized",
      role,
      lastReceivedVersion: snapshot.version,
      quiz: snapshot.quiz,
      view: state,
      serverClockOffsetMs: 0,
      error: null,
    });
  }

  function broadcast() {
    for (const connection of connections) push(connection);
  }

  function commit() {
    version += 1;
    broadcast();
  }

  /* ---------- Commands ---------- */

  type Outcome =
    | { ok: true; result?: Record<string, unknown> }
    | { ok: false; error: PulseRealtimeError };

  const ok = (result?: Record<string, unknown>): Outcome => ({
    ok: true,
    result,
  });
  const fail = (code: string, message: string, retryable = false): Outcome => ({
    ok: false,
    error: mockError(code, message, retryable),
  });

  function control(
    connection: ConnectionRecord,
    payload: Record<string, unknown>,
    expectedVersion: number | undefined,
  ): Outcome | null {
    if (
      !presenter ||
      presenter.hostId !== connection.viewer.actor.id ||
      payload.ownershipId !== presenter.ownershipId ||
      payload.connectionId !== connection.id
    )
      return fail("PULSE_NOT_HOST", "You no longer have control of this quiz.");
    if (expectedVersion !== undefined && expectedVersion !== version)
      return fail(
        "PULSE_VERSION_CONFLICT",
        "The quiz changed. Check the screen and try again.",
        true,
      );
    return null;
  }

  function runHostCommand(
    connection: ConnectionRecord,
    command: string,
    payload: Record<string, unknown>,
    expectedVersion: number | undefined,
  ): Outcome {
    if (command === "presenter.claim") {
      if (presenter && presenter.hostId !== connection.viewer.actor.id)
        return fail("PULSE_PRESENTER_OCCUPIED", "Another host is presenting.");
      presenter = {
        hostId: connection.viewer.actor.id,
        ownershipId: `own-${++ownership}`,
      };
      commit();
      return ok();
    }
    const refused = control(connection, payload, expectedVersion);
    if (refused) return refused;
    const invalid = () =>
      fail("PULSE_VERSION_CONFLICT", "That action isn't available now.");

    switch (command) {
      case "presenter.renew":
        return ok();
      case "presenter.release":
        presenter = null;
        break;
      case "presenter.handoff": {
        const target = options.hosts.find((h) => h.id === payload.targetHostId);
        if (!target || target.id === connection.viewer.actor.id)
          return invalid();
        presenter = { hostId: target.id, ownershipId: `own-${++ownership}` };
        break;
      }
      case "quiz.start": {
        if (status !== "lobby_open") return invalid();
        status = "live";
        activeSlideId = order[0] ?? null;
        generation = 1;
        overallClock = clockFor(options.overallSeconds);
        questionClock = clockFor(activeQuestion()?.timerSeconds);
        break;
      }
      case "presenter.navigate": {
        const index = order.indexOf(activeSlideId ?? "");
        if (status !== "live" || order[index + 1] !== payload.slideId)
          return invalid();
        closeSlide(activeSlideId);
        activeSlideId = payload.slideId as string;
        generation += 1;
        questionClock = clockFor(activeQuestion()?.timerSeconds);
        break;
      }
      case "quiz.pause":
        if (status !== "live") return invalid();
        status = "paused";
        paused = true;
        questionClock = pauseClock(questionClock);
        overallClock = pauseClock(overallClock);
        break;
      case "quiz.resume":
        if (status !== "paused") return invalid();
        status = "live";
        paused = false;
        questionClock = resumeClock(questionClock);
        overallClock = resumeClock(overallClock);
        break;
      case "quiz.close_responses":
        if (status !== "live") return invalid();
        if (payload.scope === "quiz") {
          closeSlide(activeSlideId);
          status = "interaction_locked";
          overallClock = endClock(overallClock);
        } else {
          if (!activeQuestion() || closed.has(activeSlideId!)) return invalid();
          closeSlide(activeSlideId);
        }
        break;
      case "quiz.reveal": {
        const question = activeQuestion();
        if (payload.kind === "ranking") {
          rankingRevealed = true;
          break;
        }
        if (
          !question ||
          (!closed.has(question.slideId) && status !== "interaction_locked")
        )
          return invalid();
        if (payload.kind === "answer") revealedAnswers.add(question.slideId);
        else revealedResults.add(question.slideId);
        break;
      }
      case "quiz.end":
        if (status !== "interaction_locked") return invalid();
        status = "completed";
        presenter = null;
        questionClock = endClock(questionClock);
        overallClock = endClock(overallClock);
        break;
      default:
        return fail("PULSE_INVALID_MESSAGE", "Unknown command.");
    }
    commit();
    return ok();
  }

  function pauseClock(clock: Clock | null): Clock | null {
    if (!clock || clock.ended || clock.deadlineAt === null) return clock;
    return {
      ...clock,
      remainingMs: Math.max(0, clock.deadlineAt - now()),
      deadlineAt: null,
    };
  }

  function resumeClock(clock: Clock | null): Clock | null {
    if (!clock || clock.ended || clock.deadlineAt !== null) return clock;
    return {
      ...clock,
      deadlineAt: now() + (clock.remainingMs ?? clock.durationMs),
      remainingMs: null,
    };
  }

  function runSubmit(
    connection: ConnectionRecord,
    payload: Record<string, unknown>,
  ): Outcome {
    const participantId = connection.viewer.actor.id;
    const question = activeQuestion();
    if (status === "paused")
      return fail(
        "PULSE_QUIZ_PAUSED",
        "The quiz is paused. Your answer will be sent when it resumes.",
        true,
      );
    if (status !== "live")
      return fail(
        "PULSE_DEADLINE_EXPIRED",
        "Responses for this question are closed.",
      );
    if (!question || payload.slideId !== question.slideId)
      return fail(
        "PULSE_SLIDE_CHANGED",
        "The question has changed. Your answer was not recorded.",
      );
    if (!responsesOpen())
      return fail(
        "PULSE_DEADLINE_EXPIRED",
        "Responses for this question are closed.",
      );
    const selected = Array.isArray(payload.selectedOptions)
      ? (payload.selectedOptions as number[])
      : [];
    if (
      selected.length === 0 ||
      (!question.multipleAnswers && selected.length > 1) ||
      selected.some(
        (i) => !Number.isInteger(i) || i < 0 || i >= question.options.length,
      )
    )
      return fail("PULSE_INVALID_MESSAGE", "Choose a valid option.");
    const forSlide =
      answers.get(question.slideId) ?? new Map<string, StoredAnswer>();
    answers.set(question.slideId, forSlide);
    const current = forSlide.get(participantId);
    const editing = options.allowAnswerEditing ?? false;
    if (current && !editing)
      return fail("PULSE_ALREADY_SUBMITTED", "Your answer is already locked.");
    if ((current?.revision ?? 0) !== payload.baseRevision)
      return fail(
        "PULSE_VERSION_CONFLICT",
        "Your answer changed on another device.",
      );
    const next: StoredAnswer = {
      selectedOptions: sorted(selected),
      revision: (current?.revision ?? 0) + 1,
      locked: !editing,
    };
    forSlide.set(participantId, next);
    commit();
    return ok({
      status: "accepted",
      slideId: question.slideId,
      revision: next.revision,
      selectedOptions: [...next.selectedOptions],
      locked: next.locked,
      editable: !next.locked,
      receivedAt: new Date(now()).toISOString(),
    });
  }

  function execute(
    connection: ConnectionRecord,
    command: string,
    payload: Record<string, unknown>,
    key: string,
    expectedVersion: number | undefined,
  ): PulseAck {
    const receiptKey = `${connection.viewer.actor.id}:${command}:${key}`;
    const hash = JSON.stringify([payload, expectedVersion ?? null]);
    const base = {
      type: "pulse.ack" as const,
      quizId,
      requestId: `req-${Math.random().toString(36).slice(2)}`,
      idempotencyKey: key,
      command,
      serverTime: new Date(now()).toISOString(),
    };
    const receipt = receipts.get(receiptKey);
    if (receipt) {
      if (receipt.hash !== hash)
        return {
          ...base,
          ok: false,
          replayed: false,
          error: mockError(
            "PULSE_IDEMPOTENCY_CONFLICT",
            "That key was used for a different action.",
          ),
        };
      return { ...receipt.ack, requestId: base.requestId, replayed: true };
    }
    const outcome =
      command === "participant.submit"
        ? runSubmit(connection, payload)
        : runHostCommand(connection, command, payload, expectedVersion);
    const ack: PulseAck = outcome.ok
      ? {
          ...base,
          ok: true,
          replayed: false,
          version,
          ...(outcome.result ? { result: outcome.result } : {}),
        }
      : { ...base, ok: false, replayed: false, error: outcome.error };
    // Like 4.1, only finished commands are remembered for replay.
    if (outcome.ok || !outcome.error.retryable)
      receipts.set(receiptKey, { hash, ack });
    return ack;
  }

  /* ---------- Connections ---------- */

  function connect(spec: PulseMockViewerSpec): PulseMockConnection {
    const store = createStore<PulseClientState>(() => ({
      ...INITIAL_PULSE_CLIENT_STATE,
      quizId,
      status: "connecting",
    }));
    const unavailable = (command: string, key: string): PulseAck => ({
      type: "pulse.ack",
      ok: false,
      quizId,
      requestId: `req-${Math.random().toString(36).slice(2)}`,
      idempotencyKey: key,
      command,
      serverTime: new Date(now()).toISOString(),
      replayed: false,
      error: makePulseRealtimeError(
        "PULSE_REALTIME_UNAVAILABLE",
        "The quiz is not connected. Try again once it reconnects.",
      ),
    });
    const record: ConnectionRecord = {
      id: `conn-${++connectionCount}`,
      viewer: viewerFor(spec),
      store,
      dropped: false,
      loseReply: false,
      open: true,
      sendCommand(command, payload, idempotencyKey, commandOptions = {}) {
        const key =
          idempotencyKey ?? `key-${Math.random().toString(36).slice(2)}`;
        if (record.dropped || !canSendPulseCommand(store.getState(), command))
          return Promise.resolve(unavailable(command, key));
        return new Promise<PulseAck>((resolve) => {
          setTimeout(() => {
            if (record.dropped || !record.open) {
              resolve(unavailable(command, key));
              return;
            }
            const ack = execute(
              record,
              command,
              payload,
              key,
              commandOptions.expectedVersion,
            );
            if (record.loseReply) {
              record.loseReply = false;
              resolve(unavailable(command, key));
              return;
            }
            resolve(ack);
          }, latencyMs);
        });
      },
      retry() {
        record.restore();
      },
      drop() {
        record.dropped = true;
        store.setState({ status: "reconnecting" });
      },
      restore() {
        record.dropped = false;
        push(record);
      },
      loseNextReply() {
        record.loseReply = true;
      },
      close() {
        record.open = false;
        connections.delete(record);
      },
    };
    connections.add(record);
    push(record);
    return record;
  }

  /* ---------- Time ---------- */

  /** Applies any deadline that has passed. Call on a timer or after `advance`. */
  function tick() {
    if (status !== "live") return;
    let changed = false;
    const due = (clock: Clock | null) =>
      clock !== null &&
      !clock.ended &&
      clock.deadlineAt !== null &&
      clock.deadlineAt <= now();
    if (due(overallClock)) {
      overallClock = endClock(overallClock);
      closeSlide(activeSlideId);
      status = "interaction_locked";
      changed = true;
    } else if (due(questionClock)) {
      closeSlide(activeSlideId);
      changed = true;
    }
    if (changed) commit();
  }

  return {
    quizId,
    title: options.title ?? "Pulse quiz",
    slides,
    hosts: options.hosts,
    participants: options.participants,
    connect,
    tick,
    setLatency(ms: number) {
      latencyMs = ms;
    },
    /** Removes or blocks a participant; their views lose access at once. */
    removeParticipant(participantId: string, block = false) {
      removed.add(participantId);
      if (block) blocked.add(participantId);
      commit();
    },
    /** Server-side facts for tests. */
    inspect() {
      return {
        version,
        status,
        activeSlideId,
        presenterId: presenter?.hostId ?? null,
        scores: Object.fromEntries(scores),
        answers: Object.fromEntries(
          [...answers].map(([slideId, map]) => [
            slideId,
            Object.fromEntries(map),
          ]),
        ),
        source: source(),
      };
    },
  };
}

export type PulseMockSession = ReturnType<typeof createPulseMockSession>;

/** A small deck used by fixtures, the preview page and tests. */
export function defaultMockSessionOptions(
  overrides: Partial<PulseMockSessionOptions> = {},
): PulseMockSessionOptions {
  return {
    quizId: "preview-quiz",
    title: "Systems Week Quiz",
    overallSeconds: 300,
    allowAnswerEditing: true,
    hosts: [
      {
        id: "host-asha",
        name: "Asha (owner)",
        email: "asha.host@example.test",
      },
      {
        id: "host-ravi",
        name: "Ravi (co-host)",
        email: "ravi.cohost@example.test",
      },
    ],
    participants: [
      {
        id: "p-ishaan",
        displayName: "Ishaan#4821",
        email: "ishaan.private@example.test",
        registrationResponses: { rollNumber: "SECRET-ROLL-4821" },
      },
      {
        id: "p-meera",
        displayName: "Meera#1093",
        email: "meera.private@example.test",
        registrationResponses: { rollNumber: "SECRET-ROLL-1093" },
      },
    ],
    slides: [
      {
        slideId: "welcome",
        type: "info",
        markdown:
          "## Welcome to Systems Week\n\nAnswer on your phone. Questions are timed, and the host can pause at any time.",
      },
      {
        slideId: "q-cache",
        type: "mcq",
        prompt:
          "Which cache write policy writes data to the cache and to main memory at the same time, so that main memory is never stale even when many processors share it?",
        options: [
          "Write-back with dirty bits tracked per cache line",
          "Write-through",
          "Write-around, which bypasses the cache on writes",
          "No-write-allocate combined with lazy eviction",
        ],
        correctOptions: [1],
        timerSeconds: 20,
      },
      {
        slideId: "q-sched",
        type: "mcq",
        prompt: "Which of these scheduling algorithms can cause starvation?",
        options: [
          "Shortest job first",
          "Round robin",
          "Priority scheduling",
          "FIFO",
        ],
        correctOptions: [0, 2],
        multipleAnswers: true,
        timerSeconds: 30,
      },
    ],
    ...overrides,
  };
}
