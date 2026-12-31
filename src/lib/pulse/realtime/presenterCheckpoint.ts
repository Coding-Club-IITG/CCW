import mongoose from "mongoose";
import { dbConnect } from "@/lib/mongodb";
import { recordAudit } from "@/lib/pulse/audit";
import type { PulseAuditEventType } from "@/lib/pulse/constants";
import PulseQuiz from "@/models/PulseQuiz";
import {
  PulseDurableRejected,
  type PulseDurableIntent,
  type PulseDurableStore,
} from "./liveState";
import { makePulseRealtimeError } from "./protocol";

const auditTypes: Record<string, PulseAuditEventType> = {
  "presenter.claim": "presenter.claimed",
  "presenter.release": "presenter.released",
  "presenter.expire": "presenter.released",
  "presenter.handoff": "presenter.transferred",
  "quiz.pause": "quiz.paused",
  "quiz.resume": "quiz.resumed",
  "quiz.start": "quiz.started",
  "presenter.navigate": "quiz.navigated",
  "quiz.close_responses": "quiz.responses_closed",
  "quiz.reveal": "quiz.revealed",
  "quiz.reveal_answer": "quiz.revealed",
  "quiz.end": "quiz.completed",
  "host.remove_live": "host.removed",
};

export function createPresenterCheckpoint(
  options: {
    audit?: typeof recordAudit;
  } = {},
): PulseDurableStore {
  const audit = options.audit ?? recordAudit;
  const connect = async () => {
    if (mongoose.connection.readyState !== 1) await dbConnect();
  };

  async function decision(quizId: string) {
    await connect();
    return await PulseQuiz.findById(quizId)
      .select("checkpoint.liveDecisionId checkpoint.liveDecision")
      .readConcern("majority")
      .lean();
  }

  function compare(intent: PulseDurableIntent) {
    return {
      _id: intent.event.quizId,
      "checkpoint.liveDecisionId": intent.previousDecisionId,
    };
  }

  return {
    async revision(quizId) {
      return (await decision(quizId))?.checkpoint?.liveDecisionId ?? null;
    },
    async commit(intent) {
      await connect();
      let transactionBodyFailed = false;
      try {
        await mongoose.connection.transaction(
          async (session) => {
            transactionBodyFailed = false;
            try {
              const quiz = await PulseQuiz.findById(intent.event.quizId)
                .session(session)
                .lean();
              const forbidden = () =>
                new PulseDurableRejected(
                  makePulseRealtimeError(
                    "PULSE_NOT_HOST",
                    "A current quiz host assignment is required.",
                  ),
                );
              if (!quiz)
                throw new PulseDurableRejected(
                  makePulseRealtimeError(
                    "PULSE_QUIZ_NOT_FOUND",
                    "Quiz not found.",
                  ),
                );
              if (
                quiz.checkpoint?.liveDecisionId === intent.id &&
                quiz.checkpoint.liveDecision === "committed"
              )
                return;
              const hostRole = (id: string) =>
                quiz.ownerId?.toString() === id
                  ? "owner"
                  : quiz.coHostIds.some((host) => host.toString() === id)
                    ? "cohost"
                    : null;
              const system = intent.command === "presenter.expire";
              const removal = intent.revokeHost;
              const adminRemoval = removal && intent.actor.role === "admin";
              const role = system
                ? "system"
                : adminRemoval
                  ? "admin"
                  : hostRole(intent.actor.id);
              if (
                !role ||
                (intent.targetActorId && !hostRole(intent.targetActorId))
              )
                throw forbidden();
              if (removal && role !== "owner" && role !== "admin")
                throw forbidden();
              if (
                removal &&
                !quiz.hostAssignments.some(
                  ({ userId, email, role }) =>
                    role === "cohost" &&
                    userId?.toString() === removal.id &&
                    email === removal.email,
                )
              ) {
                throw new PulseDurableRejected(
                  makePulseRealtimeError(
                    "PULSE_VERSION_CONFLICT",
                    "The co-host assignment changed.",
                  ),
                );
              }

              const at = new Date(intent.event.serverTime);
              const next = intent.next;
              const completedIndex = next.presenterLifecycle?.order?.reduce(
                (last, id, index) =>
                  next.presenterLifecycle?.closed?.includes(id) ? index : last,
                -1,
              );
              const updated = await PulseQuiz.findOneAndUpdate(
                { ...compare(intent), status: quiz.status },
                {
                  $set: {
                    ...(quiz.status !== next.status
                      ? { status: next.status }
                      : {}),
                    "presenter.activePresenterId": intent.lease?.hostId ?? null,
                    ...(intent.previousLease?.ownershipId !==
                    intent.lease?.ownershipId
                      ? { "presenter.claimedAt": intent.lease ? at : null }
                      : {}),
                    ...(next.activeSlideId !== undefined
                      ? { "presenter.selectedSlideId": next.activeSlideId }
                      : {}),
                    "checkpoint.liveDecision": "committed",
                    "checkpoint.liveDecisionId": intent.id,
                    "checkpoint.liveVersion": intent.event.version,
                    "checkpoint.ownershipId": intent.lease?.ownershipId ?? null,
                    "checkpoint.lastCheckpointAt": at,
                    ...(completedIndex !== undefined
                      ? { "checkpoint.lastCompletedSlideIndex": completedIndex }
                      : {}),
                    ...(intent.command === "quiz.start"
                      ? { "timestamps.startedAt": at }
                      : {}),
                    ...(intent.command === "quiz.end"
                      ? { "timestamps.completedAt": at }
                      : {}),
                  },
                  ...(removal
                    ? {
                        $pull: {
                          coHostIds: removal.id,
                          hostAssignments: {
                            userId: removal.id,
                            email: removal.email,
                            role: "cohost",
                          },
                        },
                      }
                    : {}),
                },
                { session },
              );
              if (!updated)
                throw new PulseDurableRejected(
                  makePulseRealtimeError(
                    "PULSE_VERSION_CONFLICT",
                    "The durable quiz state changed.",
                  ),
                );
              await audit(
                {
                  quizId: quiz._id,
                  type: auditTypes[intent.command],
                  actor: { userId: intent.actor.id, role },
                  ...(removal
                    ? { target: { type: "host", id: removal.email } }
                    : {}),
                  metadata: {
                    version: intent.event.version,
                    operationId: intent.id,
                    activePresenterId: intent.lease?.hostId ?? null,
                    slideId: next.activeSlideId ?? null,
                  },
                  createdAt: at,
                },
                { session },
              );
            } catch (error) {
              transactionBodyFailed = true;
              throw error;
            }
          },
          { writeConcern: { w: "majority" } },
        );
      } catch (error) {
        if (transactionBodyFailed && !(error instanceof PulseDurableRejected)) {
          throw new PulseDurableRejected(
            makePulseRealtimeError(
              "PULSE_REALTIME_UNAVAILABLE",
              "Could not persist the quiz transition.",
            ),
          );
        }
        throw error;
      }
    },
    async resolve(intent, allowAbort) {
      const read = async () =>
        (await decision(intent.event.quizId))?.checkpoint;
      let current = await read();
      if (current?.liveDecisionId === intent.id)
        return current.liveDecision === "committed" ? "committed" : "aborted";
      if (!allowAbort) return "pending";
      // Compete with the original transaction on the same document and decision revision.
      const aborted = await PulseQuiz.updateOne(
        compare(intent),
        {
          $set: {
            "checkpoint.liveDecision": "aborted",
            "checkpoint.liveDecisionId": intent.id,
          },
        },
        { writeConcern: { w: "majority" } },
      );
      if (aborted.matchedCount) return "aborted";
      current = await read();
      if (current?.liveDecisionId === intent.id)
        return current.liveDecision === "committed" ? "committed" : "aborted";
      return "pending";
    },
  };
}
