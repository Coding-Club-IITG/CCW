import { randomBytes } from "node:crypto";
import mongoose from "mongoose";

import dbConnect from "@/lib/mongodb";
import {
  createPulseCommandHandler,
  type PulseCommandExecutionResult,
  type PulseReconcileResult,
} from "@/lib/pulse/realtime/commandHandler";
import type { PulseIdempotencyStore } from "@/lib/pulse/realtime/idempotencyStore";
import type { PulseViewer } from "@/lib/pulse/realtime/permissions";
import {
  hashCommandPayload,
  makePulseRealtimeError,
  pulseCommandMessageSchema,
  type PulseAck,
  type PulseRealtimeError,
  type PulseVerifiedActor,
} from "@/lib/pulse/realtime/protocol";
import { PULSE_ACCESS_ENDED_MESSAGE } from "@/lib/pulse/roomLookup";
import {
  evaluateAnswerWindow,
  pulseAnswerWindowSchema,
} from "@/lib/pulse/responses/answerWindow";
import {
  createMongoPulseResponseRepository,
  toFinalResponse,
  type PulseFinalResponse,
  type PulseResponseRepository,
} from "@/lib/pulse/responses/responseRepository";
import {
  createPulseResponseStore,
  type PulseResponseStore,
} from "@/lib/pulse/responses/responseStore";
import {
  decisionToScriptCode,
  PULSE_SUBMIT_ANSWER_COMMAND,
  pulseSubmitAnswerPayloadSchema,
  submitAnswerResult,
  submitRejection,
  validateSelection,
  type PulseResponseEntry,
  type PulseSubmitAnswerPayload,
} from "@/lib/pulse/responses/submission";
import { logger } from "@/lib/utils";
import PulseParticipant from "@/models/PulseParticipant";

export const PULSE_ANSWER_DEFAULTS = {
  /** Attempts one participant may send per quiz in one window, retries included. */
  rateLimit: 20,
  rateLimitWindowMs: 10_000,
  /** How long one closer may hold the scoring hand-off before another may take over. */
  handoffLeaseMs: 30_000,
} as const;

/** Resolves the participant record behind a verified 4.2 actor, checking current access. */
export type PulseParticipantResolver = (input: {
  quizId: string;
  actor: PulseVerifiedActor;
}) => Promise<{ participantId: string } | null>;

/**
 * Receives final answers when responses close (Phase 5.4). Called once per closed
 * slide in normal operation. If the process stops after scoring but before the
 * hand-off is recorded, a retried close calls it again with the same `handoffId`
 * and the same answers, so scoring must ignore a revision it has already applied.
 */
export type PulseFinalResponseScorer = {
  scoreFinalResponses(input: {
    handoffId: string;
    quizId: string;
    slideId: string;
    responses: readonly PulseFinalResponse[];
  }): Promise<void>;
};

/**
 * An accepted answer changed (new answer or edit). For live aggregates only,
 * kept separate from scoring. `previous` is null for a first answer.
 */
export type PulseResponseChange = {
  quizId: string;
  slideId: string;
  participantId: string;
  previous: { selectedOptions: number[]; revision: number } | null;
  next: { selectedOptions: number[]; revision: number };
};

export const PULSE_CLOSE_REASONS = [
  "presenter",
  "timer_expired",
  "slide_transition",
  "quiz_completed",
] as const;
export type PulseCloseReason = (typeof PULSE_CLOSE_REASONS)[number];

export type PulseCloseResponsesResult =
  | {
      ok: true;
      status: "finalized";
      /** False only for the call that closed the slide. */
      alreadyClosed: boolean;
      reason: string;
      closedAt: string;
      respondents: number;
    }
  /** Another caller is handing the answers to scoring right now. */
  | { ok: true; status: "in_progress"; alreadyClosed: true }
  /** A callback from an older activation of this slide. Nothing changed. */
  | { ok: false; status: "stale" }
  /** Redis or MongoDB failed. The slide stays locked; call again to finish. */
  | { ok: false; status: "failed"; error: PulseRealtimeError };

/** What the participant may see of their own answer (reconnects, 5.5). */
export type PulsePrivateResponse = {
  slideId: string;
  selectedOptions: number[];
  revision: number;
  locked: boolean;
  receivedAt: string;
};

function defaultParticipantResolver(): PulseParticipantResolver {
  return async ({ quizId, actor }) => {
    if (!mongoose.isValidObjectId(quizId)) return null;
    await dbConnect();
    const participant = await PulseParticipant.findOne({
      quizId,
      "identity.iitgUserId": actor.id,
    })
      .select("_id state")
      .lean();
    if (
      !participant ||
      participant.state.blocked ||
      participant.state.removed ||
      participant.state.registration !== "registered"
    )
      return null;
    return { participantId: participant._id.toString() };
  };
}

function failure(error: PulseRealtimeError) {
  return { ok: false, committed: false, error } as const;
}

/**
 * Host-paced answer submission (Phase 5.3).
 *
 * `handleSubmit` is the `participant.submit` command: it runs through the 4.1
 * command wrapper (validation, fresh authorization, idempotency) and writes the
 * answer with one atomic Redis script that also checks the answer window.
 * `closeResponses` is the single close operation for presenter closure, timer
 * expiry, slide transitions and quiz completion.
 */
export function createPulseAnswerService(
  options: {
    /** Key prefix of the live state (same as the 4.3 live state's). */
    keyPrefix?: string;
    /** Defaults to the Redis store for `keyPrefix`. Injected in tests to simulate failures. */
    responseStore?: PulseResponseStore;
    idempotencyKeyPrefix?: string;
    idempotencyStore?: PulseIdempotencyStore;
    participantResolver?: PulseParticipantResolver;
    repository?: PulseResponseRepository;
    scorer?: PulseFinalResponseScorer;
    onResponseChanged?: (change: PulseResponseChange) => void | Promise<void>;
    rateLimit?: { limit: number; windowMs: number };
    handoffLeaseMs?: number;
    now?: () => number;
    redisTimeoutMs?: number;
  } = {},
) {
  const store =
    options.responseStore ??
    createPulseResponseStore({
      keyPrefix: options.keyPrefix,
      timeoutMs: options.redisTimeoutMs,
    });
  const resolveParticipant =
    options.participantResolver ?? defaultParticipantResolver();
  const repository = options.repository ?? createMongoPulseResponseRepository();
  const rateLimit = options.rateLimit ?? {
    limit: PULSE_ANSWER_DEFAULTS.rateLimit,
    windowMs: PULSE_ANSWER_DEFAULTS.rateLimitWindowMs,
  };
  const handoffLeaseMs =
    options.handoffLeaseMs ?? PULSE_ANSWER_DEFAULTS.handoffLeaseMs;
  const now = options.now ?? Date.now;

  async function notifyChange(
    quizId: string,
    entry: PulseResponseEntry,
    previous: PulseResponseEntry | null,
  ) {
    if (!options.onResponseChanged) return;
    try {
      await options.onResponseChanged({
        quizId,
        slideId: entry.slideId,
        participantId: entry.participantId,
        previous: previous
          ? {
              selectedOptions: previous.selectedOptions,
              revision: previous.revision,
            }
          : null,
        next: {
          selectedOptions: entry.selectedOptions,
          revision: entry.revision,
        },
      });
    } catch (error) {
      // The answer is stored. Aggregates are rebuilt from the final answers at close.
      logger.warn("Pulse response change hook failed", {
        operation: "pulse_response_changed",
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  /**
   * Handles one `participant.submit` attempt. Pass the time the server received
   * the message as `receivedAt` (before any queueing or awaits); it decides
   * whether the answer was in time.
   */
  async function handleSubmit(
    rawMessage: unknown,
    viewer: Pick<PulseViewer, "actor">,
    context: { receivedAt?: number } = {},
  ): Promise<PulseAck> {
    const receivedAt = context.receivedAt ?? now();
    const actor = viewer.actor;
    let participantId: string | null = null;

    // Read the quiz and slide early, for the rate limit and for reconciliation.
    const envelope = pulseCommandMessageSchema.safeParse(rawMessage);
    const payload = envelope.success
      ? pulseSubmitAnswerPayloadSchema.safeParse(envelope.data.payload)
      : null;

    if (envelope.success) {
      const message = envelope.data;
      const ackFailure = (error: PulseRealtimeError): PulseAck => ({
        type: "pulse.ack",
        ok: false,
        quizId: message.quizId,
        requestId: message.requestId,
        idempotencyKey: message.idempotencyKey,
        command: message.command,
        serverTime: new Date(now()).toISOString(),
        replayed: false,
        error,
      });
      try {
        const allowed = await store.consumeRateLimit({
          quizId: message.quizId,
          actorKey: `${actor.kind}:${actor.id}`,
          limit: rateLimit.limit,
          windowMs: rateLimit.windowMs,
        });
        if (!allowed)
          return ackFailure(
            makePulseRealtimeError(
              "PULSE_RATE_LIMITED",
              "Too many answer attempts. Wait a moment and try again.",
            ),
          );
      } catch {
        return ackFailure(
          makePulseRealtimeError(
            "PULSE_REALTIME_UNAVAILABLE",
            "Live answers are temporarily unavailable.",
          ),
        );
      }
    }

    const handler = createPulseCommandHandler<PulseSubmitAnswerPayload>({
      command: PULSE_SUBMIT_ANSWER_COMMAND,
      payloadSchema: pulseSubmitAnswerPayloadSchema,
      store: options.idempotencyStore,
      keyPrefix: options.idempotencyKeyPrefix,
      now,
      // Runs on every attempt, replays included, so a removed or blocked
      // participant cannot read back a stored outcome.
      async authorize({ quizId }) {
        if (actor.kind !== "participant" || actor.role !== "participant") {
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              "Only registered participants can answer.",
            ),
          };
        }
        const participant = await resolveParticipant({ quizId, actor });
        if (!participant)
          return {
            ok: false,
            error: makePulseRealtimeError(
              "PULSE_NOT_AUTHORIZED",
              PULSE_ACCESS_ENDED_MESSAGE,
            ),
          };
        participantId = participant.participantId;
        return { ok: true };
      },
      execute: (ctx) => execute(ctx, participantId!, receivedAt),
      reconcile: (ctx) =>
        payload?.success && participantId
          ? reconcile({
              quizId: ctx.quizId,
              slideId: payload.data.slideId,
              participantId,
              idempotencyKey: ctx.idempotencyKey,
              payloadHash: ctx.payloadHash,
            })
          : Promise.resolve({ found: false }),
    });
    return handler(rawMessage, actor);
  }

  async function execute(
    ctx: {
      quizId: string;
      idempotencyKey: string;
      command: string;
      payload: PulseSubmitAnswerPayload;
    },
    participantId: string,
    receivedAt: number,
  ): Promise<PulseCommandExecutionResult> {
    const { slideId, selectedOptions, baseRevision } = ctx.payload;

    // Validate the selection against the active question. The decision is checked
    // again atomically by the write; this read only gives precise errors.
    let state: Record<string, unknown> | null;
    try {
      state = (await store.loadState(ctx.quizId)) as Record<
        string,
        unknown
      > | null;
    } catch {
      return failure(
        makePulseRealtimeError(
          "PULSE_REALTIME_UNAVAILABLE",
          "Live answers are temporarily unavailable.",
        ),
      );
    }
    if (!state) return failure(submitRejection("NOT_FOUND"));
    const parsedWindow = pulseAnswerWindowSchema.safeParse(state.answerWindow);
    const window = parsedWindow.success ? parsedWindow.data : null;
    const decision = evaluateAnswerWindow({
      status: String(state.status),
      activeSlideId: (state.activeSlideId as string | null) ?? null,
      window,
      slideId,
      receivedAt,
    });
    if (
      decision === "slide_changed" &&
      !window &&
      state.activeSlideId === slideId
    )
      return failure(
        makePulseRealtimeError(
          "PULSE_INVALID_MESSAGE",
          "This slide does not take answers.",
        ),
      );
    if (decision !== "open")
      return failure(submitRejection(decisionToScriptCode(decision)));
    const invalid = validateSelection(window!, selectedOptions);
    if (invalid)
      return failure(
        makePulseRealtimeError("PULSE_INVALID_MESSAGE", invalid, {
          fields: { selectedOptions: [invalid] },
        }),
      );

    // The write itself. If this call fails, it may have committed: throw so the
    // command wrapper reconciles instead of reporting success or retrying blindly.
    const written = await store.submit({
      quizId: ctx.quizId,
      slideId,
      generation: window!.generation,
      receivedAt,
      participantId,
      baseRevision,
      selectedOptions,
      idempotencyKey: ctx.idempotencyKey,
      payloadHash: hashCommandPayload(ctx.command, ctx.payload),
    });
    const { code } = written;
    if (code === "ACCEPTED" || code === "DUPLICATE") {
      const entry = written.entry!;
      if (code === "ACCEPTED")
        await notifyChange(ctx.quizId, entry, written.previous ?? null);
      return { ok: true, result: submitAnswerResult(entry) };
    }
    return failure(submitRejection(code));
  }

  /**
   * Finds an answer whose write may have committed when its reply was lost. The
   * stored entry carries the idempotency key and payload hash of the request that
   * wrote it. If a later edit has already replaced it, the outcome is reported as
   * uncertain and the client refreshes its accepted answer.
   */
  async function reconcile(input: {
    quizId: string;
    slideId: string;
    participantId: string;
    idempotencyKey: string;
    payloadHash: string;
  }): Promise<PulseReconcileResult> {
    const entry = await store.readEntry(
      input.quizId,
      input.slideId,
      input.participantId,
    );
    if (
      !entry ||
      entry.idempotencyKey !== input.idempotencyKey ||
      entry.payloadHash !== input.payloadHash
    )
      return { found: false };
    return {
      found: true,
      outcome: {
        serverTime: new Date(entry.receivedAt).toISOString(),
        result: submitAnswerResult(entry),
      },
    };
  }

  /**
   * Locks a slide's answers and finalizes them. Shared by presenter closure, timer
   * expiry, slide transitions and quiz completion, so all of them follow one rule:
   *
   * 1. Write the close record. From then on the submission script rejects every
   *    answer for the slide, so the stored answers are final.
   * 2. Save the final answers to MongoDB (idempotent upserts).
   * 3. Claim the hand-off and pass the answers to scoring, then mark the slide
   *    finalized with its respondent count.
   *
   * Safe to call repeatedly and concurrently: later calls return the stored result
   * and never score or count twice. If step 2 or 3 fails the slide stays locked
   * and the next call finishes the work.
   */
  async function closeResponses(input: {
    quizId: string;
    slideId: string;
    /** Generation of the activation being closed (ignored callbacks carry an old one). */
    generation: number;
    reason: PulseCloseReason;
  }): Promise<PulseCloseResponsesResult> {
    const { quizId, slideId } = input;
    const unavailable = (message: string): PulseCloseResponsesResult => ({
      ok: false,
      status: "failed",
      error: makePulseRealtimeError("PULSE_REALTIME_UNAVAILABLE", message),
    });

    let closed: "CLOSED" | "ALREADY" | "STALE";
    try {
      closed = await store.close({
        quizId,
        slideId,
        generation: input.generation,
        reason: input.reason,
        closedAt: now(),
      });
    } catch {
      return unavailable("Could not close responses. Try again.");
    }
    if (closed === "STALE") return { ok: false, status: "stale" };

    try {
      const record = await store.readClose(quizId, slideId);
      if (!record) return unavailable("Close record is missing.");
      const summary = (respondents: number): PulseCloseResponsesResult => ({
        ok: true,
        status: "finalized",
        alreadyClosed: closed === "ALREADY",
        reason: record.reason,
        closedAt: new Date(record.closedAt).toISOString(),
        respondents,
      });
      if (record.status === "finalized")
        return summary(record.respondents ?? 0);

      const lockedAt = new Date(record.closedAt);
      const responses = (await store.readAll(quizId, slideId)).map((entry) =>
        toFinalResponse(quizId, entry, lockedAt),
      );
      try {
        await repository.saveFinalResponses(responses);
      } catch (error) {
        logger.warn("Pulse final responses could not be saved", {
          operation: "pulse_responses_save",
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        return unavailable("Could not save final answers. Try again.");
      }

      const token = randomBytes(16).toString("hex");
      const claim = await store.claimHandoff({
        quizId,
        slideId,
        token,
        now: now(),
        leaseMs: handoffLeaseMs,
      });
      if (claim === "BUSY")
        return { ok: true, status: "in_progress", alreadyClosed: true };
      if (claim === "DONE") {
        const latest = await store.readClose(quizId, slideId);
        return summary(latest?.respondents ?? responses.length);
      }
      if (claim === "MISSING") return unavailable("Close record is missing.");

      try {
        await options.scorer?.scoreFinalResponses({
          handoffId: `${quizId}:${slideId}:${record.generation}`,
          quizId,
          slideId,
          responses,
        });
      } catch (error) {
        await store
          .releaseHandoff({ quizId, slideId, token })
          .catch(() => false);
        logger.warn("Pulse final responses could not be scored", {
          operation: "pulse_responses_score",
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        return unavailable("Could not score final answers. Try again.");
      }
      await store.finishHandoff({
        quizId,
        slideId,
        token,
        respondents: responses.length,
        now: now(),
      });
      return summary(responses.length);
    } catch {
      return unavailable("Could not finalize responses. Try again.");
    }
  }

  /** The participant's own stored answer for a slide, for reconnects. Private to them. */
  async function getParticipantResponse(input: {
    quizId: string;
    slideId: string;
    participantId: string;
  }): Promise<PulsePrivateResponse | null> {
    const [entry, record] = await Promise.all([
      store.readEntry(input.quizId, input.slideId, input.participantId),
      store.readClose(input.quizId, input.slideId),
    ]);
    if (!entry) return null;
    return {
      slideId: entry.slideId,
      selectedOptions: [...entry.selectedOptions],
      revision: entry.revision,
      locked: entry.locked || record !== null,
      receivedAt: new Date(entry.receivedAt).toISOString(),
    };
  }

  return {
    command: PULSE_SUBMIT_ANSWER_COMMAND,
    handleSubmit,
    closeResponses,
    getParticipantResponse,
  };
}
