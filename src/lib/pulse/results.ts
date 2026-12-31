import { dbConnect } from "@/lib/mongodb";
import PulseParticipant from "@/models/PulseParticipant";

import type { PulseSettings, PulseSlide } from "./deckSchemas";
import { createPulseLeaderboard } from "./leaderboard";
import type { createPulseLiveState, PulseChange } from "./realtime/liveState";
import { getViewerPermissions, type PulseViewer } from "./realtime/permissions";
import {
  pulsePresenterResultSchema,
  type PulsePresenterResults,
} from "./realtime/protocol";

type ResultRequest = {
  quizId: string;
  slideId: string | null;
  version: number;
  kind: "answer" | "results" | "ranking";
};

type VisibleParticipant = {
  participantId: string;
  actorId: string;
  visibleName: string;
  blocked: boolean;
  removed: boolean;
};

async function loadVisibleParticipants(
  quizId: string,
  actorId?: string,
): Promise<VisibleParticipant[]> {
  if (PulseParticipant.db.readyState !== 1) await dbConnect();
  const rows = await PulseParticipant.find({
    quizId,
    ...(actorId ? { "identity.iitgUserId": actorId } : {}),
  })
    .select(
      "_id identity.visibleName identity.iitgUserId state.removed state.blocked",
    )
    .lean();
  return rows.map((p) => ({
    participantId: String(p._id),
    actorId: p.identity.iitgUserId,
    visibleName: p.identity.visibleName,
    blocked: p.state.blocked,
    removed: p.state.removed,
  }));
}

/** Server-side result provider for the presenter. Only committed reveals are public. */
export function createPulseResults(
  live: ReturnType<typeof createPulseLiveState>,
  loadDeck: (quizId: string) => {
    slides: readonly PulseSlide[];
    settings: PulseSettings;
  },
  loadParticipants: (
    quizId: string,
    actorId?: string,
  ) => Promise<readonly VisibleParticipant[]> = loadVisibleParticipants,
) {
  const leaderboard = createPulseLeaderboard(live);
  async function read({
    quizId,
    slideId,
    version,
    kind,
  }: ResultRequest): Promise<PulsePresenterResults> {
    const state = await live.loadQuizState(quizId);
    if (
      !state ||
      state.version !== version ||
      (state.activeSlideId ?? null) !== slideId
    )
      throw new Error("Stale Pulse results request");
    const { settings, slides } = loadDeck(quizId);
    const slide = slides.find((s) => s.slideId === slideId);
    if (kind === "answer") return {};
    if (slideId !== null && !slide) throw new Error("Missing Pulse slide");
    if (slide?.type === "mcq" && !(await live.finalized(quizId, slide.slideId)))
      throw new Error("Pulse results are not finalized");
    let results: PulsePresenterResults;
    if (kind === "results") {
      if (slide?.type !== "mcq") throw new Error("Missing Pulse question");
      const chart = await live.readChart(quizId, slide.slideId);
      if (!chart) throw new Error("Missing Pulse chart");
      results = { optionCounts: chart.optionCounts };
    } else {
      const { enabled, showManually, showAtEnd, showAfterQuestions } =
        settings.leaderboard;
      const atEnd =
        state.status === "completed" || state.status === "interaction_locked";
      if (
        !enabled ||
        !(
          showManually ||
          (atEnd && showAtEnd) ||
          (slideId && showAfterQuestions.includes(slideId))
        )
      )
        return {};
      const [rows, participants] = await Promise.all([
        leaderboard.top(quizId),
        loadParticipants(quizId),
      ]);
      const names = new Map(
        participants
          .filter((p) => !p.blocked && !p.removed)
          .map((p) => [p.participantId, p.visibleName]),
      );
      results = {
        rankings: rows.flatMap(({ participantId, rank, score }) => {
          const displayName = names.get(participantId);
          return displayName ? [{ displayName, rank, score }] : [];
        }),
      };
    }
    // A concurrent edit or navigation must invalidate a pending reveal.
    if ((await live.loadQuizState(quizId))?.version !== version)
      throw new Error("Stale Pulse results request");
    return pulsePresenterResultSchema.parse(results);
  }

  async function personalScore(viewer: PulseViewer) {
    const { quizId, actor } = viewer;
    if (
      !getViewerPermissions(viewer).canSeeSelfState ||
      actor.kind !== "participant" ||
      !loadDeck(quizId).settings.reveal.showParticipantScore
    )
      return null;
    const participant = (await loadParticipants(quizId, actor.id)).find(
      (p) => p.actorId === actor.id,
    );
    if (!participant || participant.removed || participant.blocked) return null;
    const standing = await leaderboard.standing(
      quizId,
      participant.participantId,
    );
    return standing ? { score: standing.score } : null;
  }
  async function prepareReveal(
    request: ResultRequest,
  ): Promise<PulseChange | null> {
    const results = await read(request);
    if (!results.optionCounts && !results.rankings) return null;
    return {
      expectedVersion: request.version,
      patch: { presenterResults: results },
      event: {
        type: "quiz.results.updated",
        audience: "base",
        payload: { slideId: request.slideId, results },
      },
    };
  }
  return { read, personalScore, prepareReveal };
}
