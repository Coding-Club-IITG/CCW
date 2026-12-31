import {
  projectTimer,
  type PulseTimerState,
} from "@/lib/pulse/timers/timerState";
import {
  getViewerPermissions,
  resolveViewerKind,
  type PulseRoomAudience,
  type PulseViewer,
} from "@/lib/pulse/realtime/permissions";
import {
  pulsePresenterResultSchema,
  pulseAggregatesUpdatedEventSchema,
  pulseResultsUpdatedEventSchema,
  type PulsePresenterResults,
  type PulseRealtimeQuizStatus,
  type PulseSnapshot,
} from "@/lib/pulse/realtime/protocol";
import type { PresenterLease } from "./liveState";
import type { PulseAnswerWindow } from "@/lib/pulse/responses/answerWindow";

/* ---------- Source state types (server-only, never sent raw) ---------- */

export type PulseSourceParticipant = {
  participantId: string;
  actorId: string;
  displayName: string;
  email: string;
  registrationResponses: Record<string, unknown>;
  removed: boolean;
  blocked: boolean;
  score?: number;
  response?: import("../responses/answerService").PulsePrivateResponse & {
    editable: boolean;
  };
  selectedOptions?: number[];
};

export type PulseSourceQuestion = {
  slideId: string;
  prompt: string;
  options: string[];
  correctOptions: number[];
  answerRevealed: boolean;
  /** Whether participants may pick more than one option. */
  multipleAnswers?: boolean;
};

export type PulseSourceQaEntry = {
  entryId: string;
  text: string;
  anonymous: boolean;
  authorId: string;
  authorDisplayName: string;
  authorEmail: string;
  upvotes: number;
};

export type PulseSourceQuizState = {
  quizId: string;
  version: number;
  serverTime: string;
  status: PulseRealtimeQuizStatus;
  activeSlideId?: string | null;
  activePresenterId?: string | null;
  presenterLease?: PresenterLease;
  displayMode?: string;
  presenterLifecycle?: {
    order?: readonly string[];
    closed?: readonly string[];
    revealed?: readonly string[];
    optionOrder?: Record<string, number[]>;
  };
  presenterSlide?: { type: "info"; markdown: string } | null;
  answerRevealed?: boolean;
  showParticipantScore?: boolean;
  presenterResults?: PulsePresenterResults | null;
  question?: PulseSourceQuestion | null;
  aggregates?: {
    slideId?: string;
    participantCount: number;
    correctCount?: number;
    incorrectCount?: number;
    optionCounts?: Record<string, number>;
  };
  participants?: PulseSourceParticipant[];
  /** Pulse 5.2 server timers; clients receive `projectTimer` of it. */
  timer?: PulseTimerState | null;
  qaEntries?: PulseSourceQaEntry[];
  /** Test-only counter value for Phase 4 transport tests. */
  counter?: number;
  /**
   * Server-only answer window of the active question (Phase 5.3). Set by the
   * presenter and timer services; never projected to clients.
   */
  answerWindow?: PulseAnswerWindow | null;
  /** Any internal/server-only metadata — MUST NEVER be projected to clients. */
  internal?: Record<string, unknown>;
};

export type PulseEventAudience = "base" | PulseRoomAudience | "self";

export type PulseSourceEvent = {
  resultsInvalidated?: boolean;
  /** Server-only totals in hundredths, indexed by verified actor ID. */
  personalScores?: Record<string, string>;
  eventId: string;
  quizId: string;
  version: number;
  type: string;
  serverTime: string;
  /** Which audience may receive this event. */
  audience: PulseEventAudience;
  /** Required when `audience === "self"`: only this actor ID receives the event. */
  targetActorId?: string;
  /** Previous quiz version visible to this recipient's role (set by server/4.3). */
  prevVisibleVersion?: number;
  payload: Record<string, unknown>;
};

/* ---------- Explicit allowlisted projectors ---------- */

function projectQuestion(
  question: PulseSourceQuestion | null | undefined,
  canSeeUnrevealedAnswers: boolean,
) {
  if (!question) return null;
  const includeAnswer = question.answerRevealed || canSeeUnrevealedAnswers;
  return {
    slideId: question.slideId,
    prompt: question.prompt,
    options: [...question.options],
    answerRevealed: question.answerRevealed,
    multipleAnswers: question.multipleAnswers ?? false,
    ...(includeAnswer ? { correctOptions: [...question.correctOptions] } : {}),
  };
}

function projectQaEntry(
  entry: PulseSourceQaEntry,
  canSeeAnonymousAuthor: boolean,
) {
  const showAuthor = !entry.anonymous || canSeeAnonymousAuthor;
  return {
    entryId: entry.entryId,
    text: entry.text,
    anonymous: entry.anonymous,
    upvotes: entry.upvotes,
    ...(showAuthor
      ? {
          authorDisplayName: entry.authorDisplayName,
          ...(canSeeAnonymousAuthor ? { authorEmail: entry.authorEmail } : {}),
        }
      : {}),
  };
}

function projectPresenterResults(
  results: PulseSourceQuizState["presenterResults"],
) {
  if (!results) return null;
  return {
    ...(results.optionCounts
      ? { optionCounts: { ...results.optionCounts } }
      : {}),
    ...(results.rankings
      ? {
          rankings: results.rankings.map(({ rank, displayName, score }) => ({
            rank,
            displayName,
            score,
          })),
        }
      : {}),
  };
}

/**
 * Projects full server-side quiz state into the exact fields allowed for `viewer`.
 * Uses explicit field allowlists (never spreads raw source objects).
 */
export function projectSnapshot(
  viewer: PulseViewer,
  source: PulseSourceQuizState,
): PulseSnapshot {
  const perms = getViewerPermissions(viewer);
  const viewerKind = resolveViewerKind(viewer);
  const state: Record<string, unknown> = {};

  if (perms.canSeeHostEvents && source.presenterLifecycle?.order)
    state.slideOrder = [...source.presenterLifecycle.order];
  if (source.displayMode !== undefined) state.displayMode = source.displayMode;
  if (source.answerWindow) {
    const window = source.answerWindow;
    state.responsesOpen =
      source.status === "live" &&
      window.slideId === source.activeSlideId &&
      window.responsesOpen &&
      !window.paused;
  }
  if (source.activeSlideId !== undefined) {
    state.activeSlideId = source.activeSlideId;
  }
  if (perms.canSeeHostEvents && source.activePresenterId !== undefined) {
    state.activePresenterId = source.activePresenterId;
    if (
      viewer.isPresenter &&
      viewer.actor.id === source.presenterLease?.hostId
    ) {
      state.ownershipId = source.presenterLease.ownershipId;
    }
  }
  if (source.presenterSlide !== undefined) state.slide = source.presenterSlide;
  if (source.presenterResults !== undefined && perms.canSeeAggregates) {
    const results = pulsePresenterResultSchema
      .nullable()
      .safeParse(source.presenterResults);
    if (results.success) state.results = results.data;
  }

  if (source.counter !== undefined) {
    state.counter = source.counter;
  }

  if (source.timer !== undefined) {
    state.timer = projectTimer(source.timer);
  }

  if (source.question !== undefined) {
    state.question = projectQuestion(
      source.question,
      perms.canSeeUnrevealedAnswers,
    );
  }

  if (
    source.aggregates &&
    perms.canSeeAggregates &&
    (!source.aggregates.slideId || perms.canSeeHostEvents)
  ) {
    const chart = pulseAggregatesUpdatedEventSchema.shape.payload.safeParse(
      perms.canSeeHostEvents
        ? source.aggregates
        : { participantCount: source.aggregates.participantCount },
    );
    if (chart.success) state.aggregates = chart.data;
  }

  if (source.qaEntries) {
    state.qaEntries = source.qaEntries.map((entry) =>
      projectQaEntry(entry, perms.canSeeAnonymousAuthor),
    );
  }

  // Host/presenter directory: explicit allowlist for management eyes only.
  if (
    source.participants &&
    (perms.canSeeParticipantEmails || perms.canSeeRegistrationResponses)
  ) {
    state.participants = source.participants.map((p) => ({
      participantId: p.participantId,
      displayName: p.displayName,
      removed: p.removed,
      blocked: p.blocked,
      ...(perms.canSeeParticipantEmails ? { email: p.email } : {}),
      ...(perms.canSeeRegistrationResponses
        ? { registrationResponses: structuredClone(p.registrationResponses) }
        : {}),
    }));
  }

  // Personal state: strictly restricted to the authenticated participant themselves.
  // Never includes emails, other participants' records, or registration responses.
  if (perms.canSeeSelfState && source.participants) {
    const mine = source.participants.find((p) => p.actorId === viewer.actor.id);
    if (mine && !mine.blocked && !mine.removed) {
      state.self = {
        participantId: mine.participantId,
        displayName: mine.displayName,
        ...(mine.response ? { response: mine.response } : {}),
        ...(source.showParticipantScore && mine.score !== undefined
          ? { score: mine.score }
          : {}),
        ...(mine.selectedOptions !== undefined
          ? { selectedOptions: [...mine.selectedOptions] }
          : {}),
      };
    }
  }

  state.viewerRole = viewerKind;

  return {
    type: "pulse.snapshot",
    quizId: source.quizId,
    version: source.version,
    serverTime: source.serverTime,
    quiz: { status: source.status },
    ...(Object.keys(state).length > 0 ? { state } : {}),
  };
}

/**
 * Returns true if `viewer` is authorized to receive `event` at all.
 */
export function isEventVisibleToViewer(
  viewer: PulseViewer,
  event: PulseSourceEvent,
): boolean {
  if (event.quizId !== viewer.quizId) return false;
  const perms = getViewerPermissions(viewer);
  if (event.audience === "base") return true;
  if (event.audience === "self") {
    return (
      event.targetActorId !== undefined &&
      event.targetActorId === viewer.actor.id
    );
  }
  return perms.rooms.includes(event.audience);
}

const PUBLIC_STATE_EVENT_KEYS = new Set([
  "status",
  "activeSlideId",
  "answerRevealed",
  "delta",
  "value",
  "participantCount",
]);

/**
 * Projects a single incremental event for `viewer`, or returns `null` when
 * the viewer is not permitted to see this event at all.
 */
export function projectEvent(
  viewer: PulseViewer,
  event: PulseSourceEvent,
): {
  eventId: string;
  quizId: string;
  version: number;
  type: string;
  serverTime: string;
  prevVisibleVersion?: number;
  payload: Record<string, unknown>;
} | null {
  if (!isEventVisibleToViewer(viewer, event)) return null;
  const perms = getViewerPermissions(viewer);

  let payload: Record<string, unknown>;
  let type = event.type;

  if (event.type === "presenter.changed") {
    if (!perms.canSeeHostEvents) return null;
    payload = { activePresenterId: event.payload.activePresenterId };
  } else if (event.type === "quiz.presenter_transition") {
    payload = {
      status: event.payload.status,
      activeSlideId: event.payload.activeSlideId,
      ...(event.payload.slide !== undefined
        ? { slide: event.payload.slide }
        : {}),
      ...(event.payload.question !== undefined
        ? {
            question: projectQuestion(
              event.payload.question as PulseSourceQuestion | null,
              perms.canSeeUnrevealedAnswers,
            ),
          }
        : {}),
      ...(perms.canSeeAggregates && event.payload.results !== undefined
        ? {
            results: projectPresenterResults(
              event.payload.results as PulseSourceQuizState["presenterResults"],
            ),
          }
        : {}),
    };
  } else if (event.type === "quiz.results.updated") {
    const parsed = pulseResultsUpdatedEventSchema.shape.payload.safeParse(
      event.payload,
    );
    if (!parsed.success || !perms.canSeeAggregates) return null;
    payload = parsed.data;
  } else if (event.type === "quiz.aggregates.updated") {
    if (event.payload.slideId !== undefined && !perms.canSeeHostEvents) {
      if (
        perms.canSeeSelfState &&
        viewer.actor.kind === "participant" &&
        event.personalScores &&
        Object.hasOwn(event.personalScores, viewer.actor.id)
      ) {
        type = "participant.scored";
        payload = {
          score: Number(event.personalScores[viewer.actor.id]) / 100,
        };
        if (!Number.isFinite(payload.score)) return null;
      } else if (event.resultsInvalidated) {
        type = "quiz.results.updated";
        payload = { slideId: event.payload.slideId, results: null };
      } else return null;
    } else {
      const parsed = pulseAggregatesUpdatedEventSchema.shape.payload.safeParse(
        perms.canSeeHostEvents
          ? event.payload
          : { participantCount: event.payload.participantCount },
      );
      if (!parsed.success) return null;
      payload = parsed.data;
    }
  } else if (event.type === "quiz.timer.updated") {
    const timer = event.payload.timer as ReturnType<typeof projectTimer>;
    const clock = (value: NonNullable<typeof timer>["question"]) =>
      value && {
        durationMs: value.durationMs,
        deadlineAt: value.deadlineAt,
        remainingMs: value.remainingMs,
        ended: value.ended,
      };
    payload = {
      status: event.payload.status,
      timer: timer && {
        generation: timer.generation,
        slideId: timer.slideId,
        paused: timer.paused,
        questionLocked: timer.questionLocked,
        overallLocked: timer.overallLocked,
        question: clock(timer.question),
        overall: clock(timer.overall),
      },
    };
  } else if (event.type === "quiz.state.changed") {
    payload = { status: event.payload.status };
  } else if (event.type === "counter.incremented") {
    payload = {
      delta: event.payload.delta,
      value: event.payload.value,
    };
  } else if (event.type === "question.updated" && event.payload.question) {
    payload = {
      question: projectQuestion(
        event.payload.question as PulseSourceQuestion,
        perms.canSeeUnrevealedAnswers,
      ),
    };
  } else if (event.type === "qa.entry.added" && event.payload.entry) {
    payload = {
      entry: projectQaEntry(
        event.payload.entry as PulseSourceQaEntry,
        perms.canSeeAnonymousAuthor,
      ),
    };
  } else if (event.type === "participant.scored") {
    if (
      event.audience !== "self" ||
      !perms.canSeeSelfState ||
      event.payload.showParticipantScore !== true ||
      typeof event.payload.score !== "number" ||
      !Number.isFinite(event.payload.score)
    )
      return null;
    payload = { score: event.payload.score };
  } else if (event.audience === "self") {
    // Target actor already verified above; strip any server-only / email / registration fields.
    payload = Object.fromEntries(
      Object.entries(event.payload).filter(
        ([key]) =>
          key !== "email" &&
          key !== "registrationResponses" &&
          key !== "internal" &&
          key !== "correctOptions",
      ),
    );
  } else if (perms.canSeeHostEvents && event.audience === "hosts") {
    payload = structuredClone(event.payload);
  } else {
    // Explicit allowlist fallback for shared base/participant/presenter-view events.
    payload = Object.fromEntries(
      Object.entries(event.payload).filter(([key]) =>
        PUBLIC_STATE_EVENT_KEYS.has(key),
      ),
    );
    if (
      event.payload.answerRevealed === true &&
      Array.isArray(event.payload.correctOptions)
    ) {
      payload.correctOptions = [...event.payload.correctOptions];
    }
  }

  if (
    event.resultsInvalidated &&
    (type === "participant.scored" || type === "quiz.aggregates.updated")
  )
    payload.results = null;
  return {
    eventId: event.eventId,
    quizId: event.quizId,
    version: event.version,
    type,
    serverTime: event.serverTime,
    ...(event.prevVisibleVersion !== undefined
      ? { prevVisibleVersion: event.prevVisibleVersion }
      : {}),
    payload,
  };
}
