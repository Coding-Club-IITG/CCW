import { randomUUID } from "node:crypto";
import { dbConnect } from "@/lib/mongodb";
import type { PulseQuizStatus } from "@/lib/pulse/constants";
import PulseQuiz from "@/models/PulseQuiz";
import { createPulseLiveState } from "./liveState";
import type { PulseViewer } from "./permissions";
import { createPresenterCheckpoint } from "./presenterCheckpoint";
import { isPresenterHost } from "./presenterService";
import { makePulseRealtimeError, type PulseVerifiedActor } from "./protocol";

export async function loadPresenterDeck(quizId: string) {
  await dbConnect();
  return PulseQuiz.findById(quizId)
    .select("status slides delivery settings registration checkpoint")
    .lean();
}

export async function reauthorizePresenter(viewer: PulseViewer) {
  if (!isPresenterHost(viewer)) return false;
  await dbConnect();
  return !!(await PulseQuiz.exists({
    _id: viewer.quizId,
    $or: [{ ownerId: viewer.actor.id }, { coHostIds: viewer.actor.id }],
  }));
}

// Next's route bundles and the custom Node server can load separate copies
// of this module. Share the socket server's ordered publisher across both.
const globalForPulse = globalThis as typeof globalThis & {
  __pulsePresenterLiveState?: ReturnType<typeof createPulseLiveState>;
};
export function setPresenterBackendLiveState(
  liveState?: ReturnType<typeof createPulseLiveState>,
) {
  globalForPulse.__pulsePresenterLiveState = liveState;
}

const httpLiveState = createPulseLiveState({
  durable: createPresenterCheckpoint(),
  deliverEvent: () => {},
  requireSnapshot: () => {},
});

export async function committedQuizStatus(quiz: {
  _id: { toString(): string };
  status: PulseQuizStatus;
  checkpoint?: { liveVersion?: number | null } | null;
}): Promise<PulseQuizStatus> {
  if (quiz.status === "archived" || quiz.checkpoint?.liveVersion == null)
    return quiz.status;
  const live = await (
    globalForPulse.__pulsePresenterLiveState ?? httpLiveState
  ).loadQuizState(quiz._id.toString());
  if (
    !live ||
    live.version < quiz.checkpoint.liveVersion ||
    live.status === "lobby"
  ) {
    throw new Error("Committed quiz state unavailable");
  }
  return live.status;
}

export async function removeLiveCoHost(
  input: {
    quiz: Parameters<typeof committedQuizStatus>[0];
    actor: PulseVerifiedActor;
    target: { id: string; email: string };
  },
  liveState = globalForPulse.__pulsePresenterLiveState ?? httpLiveState,
) {
  const quizId = input.quiz._id.toString();
  if (input.quiz.checkpoint?.liveVersion == null) {
    await liveState.initialize(quizId, {
      status: input.quiz.status,
      activePresenterId: null,
    });
  }
  return await liveState.commit(
    {
      quizId,
      actor: input.actor,
      command: "host.remove_live",
      requestId: randomUUID(),
      idempotencyKey: randomUUID(),
      payload: input.target,
    },
    (state) => {
      if (state.status === "completed" || state.status === "archived") {
        return makePulseRealtimeError(
          "PULSE_VERSION_CONFLICT",
          "Quiz control has ended.",
        );
      }
      const lease = state.presenterLease ?? null;
      const next = lease?.hostId === input.target.id ? null : lease;
      return {
        patch: { activePresenterId: next?.hostId ?? null },
        event: {
          type: "presenter.changed",
          audience: "hosts",
          payload: { activePresenterId: next?.hostId ?? null },
        },
        durable: { fence: { lease }, lease: next, revokeHost: input.target },
      };
    },
  );
}
