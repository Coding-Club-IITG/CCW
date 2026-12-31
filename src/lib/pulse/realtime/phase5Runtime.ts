import { createPulseScoring } from "../aggregates";
import { readStoredConfig, readStoredSlides } from "../deckSchemas";
import { createPulseAnswerService } from "../responses/answerService";
import { createPulseResults } from "../results";
import { createPulseTimerScheduler } from "../timers/scheduler";
import {
  createLiveStateTimerAdapter,
  createPulseTimerService,
} from "../timers/timerService";
import type { createPulseLiveState } from "./liveState";
import type { PulseViewer } from "./permissions";
import { loadPresenterDeck } from "./presenterBackend";
import type { PresenterResults } from "./presenterService";
import type { PulseSourceQuizState } from "./projector";
import PulseParticipant from "@/models/PulseParticipant";
import { dbConnect } from "@/lib/mongodb";

export function createPhase5Runtime(
  live: ReturnType<typeof createPulseLiveState>,
  now: () => number,
) {
  async function providers(quizId: string) {
    const [raw, state] = await Promise.all([
      loadPresenterDeck(quizId),
      live.loadQuizState(quizId),
    ]);
    if (!raw || !state) throw new Error("Pulse deck unavailable");
    // Response indices refer to the order displayed in this live session.
    const slides = readStoredSlides(raw.slides).map((slide) => {
      const order = state.presenterLifecycle?.optionOrder?.[slide.slideId];
      if (!order || slide.type !== "mcq") return slide;
      const content = slide.content;
      return {
        ...slide,
        content: {
          ...content,
          options: order.map((i) => content.options[i]),
          correctOptions: content.correctOptions.map((i) => order.indexOf(i)),
        },
      };
    });
    const deck = { ...readStoredConfig(raw), slides };
    const load = () => deck;
    return {
      scoring: createPulseScoring(live, load),
      results: createPulseResults(live, load),
    };
  }
  const answers = createPulseAnswerService({
    now,
    scorer: {
      async scoreFinalResponses(input) {
        await (
          await providers(input.quizId)
        ).scoring.scoreFinalResponses(input);
      },
    },
    async onResponseChanged(input) {
      await (await providers(input.quizId)).scoring.onResponseChanged(input);
    },
  });
  const results: PresenterResults = {
    async read(input) {
      return (await providers(input.quizId)).results.read(input);
    },
  };
  const scheduler = createPulseTimerScheduler({ now });
  const armed = new Set<string>();
  const timers = createPulseTimerService({
    now,
    scheduler,
    state: createLiveStateTimerAdapter(live),
    // Presenter pause/resume use the lease-fenced durable path, never this adapter.
    canControl: async () => false,
    async onExpired({ quizId, slideId, generation }) {
      if (!slideId) return;
      const state = await live.loadQuizState(quizId);
      if (
        state?.answerWindow?.slideId !== slideId ||
        state.answerWindow.generation !== generation
      )
        return;
      const done = await answers.closeResponses({
        quizId,
        slideId,
        generation,
        reason: "timer_expired",
      });
      if (!done.ok || done.status !== "finalized")
        throw new Error("Pulse expiry finalization incomplete");
    },
  });
  async function sync(quizId: string) {
    await timers.sync(quizId);
    if (scheduler.pending(quizId).length) armed.add(quizId);
    else armed.delete(quizId);
  }
  async function enrich(s: PulseSourceQuizState, viewer: PulseViewer) {
    const { quizId } = s;
    if (s.timer && !armed.has(quizId)) await sync(quizId);
    const actor = viewer.actor;
    if (actor.kind === "guest" || viewer.isPresenterView) return;
    await dbConnect();
    const rows = await PulseParticipant.find({
      quizId,
      "state.registration": "registered",
      ...(actor.kind === "participant"
        ? {
            "identity.iitgUserId": actor.id,
            "state.blocked": false,
            "state.removed": false,
          }
        : {}),
    })
      .select(
        "_id identity.visibleName identity.iitgUserId identity.email registrationResponses state.blocked state.removed",
      )
      .lean();
    s.participants = rows.map((p) => ({
      participantId: String(p._id),
      actorId: p.identity.iitgUserId,
      displayName: p.identity.visibleName,
      email: p.identity.email,
      registrationResponses: p.registrationResponses ?? {},
      blocked: p.state.blocked,
      removed: p.state.removed,
    }));
    if (actor.kind === "host" && !s.aggregates)
      s.aggregates = {
        participantCount: s.participants.filter((p) => !p.removed && !p.blocked)
          .length,
      };
    const mine = s.participants[0];
    if (actor.kind !== "participant" || !mine) return;
    if (s.showParticipantScore) {
      const score = await (
        await providers(quizId)
      ).results.personalScore(viewer);
      if (score) mine.score = score.score;
    }
    if (s.answerWindow) {
      const response = await answers.getParticipantResponse({
        quizId,
        participantId: mine.participantId,
        slideId: s.answerWindow.slideId,
      });
      if (response)
        mine.response = {
          ...response,
          editable:
            s.answerWindow.allowAnswerEditing &&
            !response.locked &&
            s.answerWindow.responsesOpen,
        };
    }
  }
  return {
    answers,
    results,
    sync,
    enrich,
    shutdown() {
      for (const id of armed) scheduler.cancel(id);
      armed.clear();
    },
  };
}
